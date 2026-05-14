import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildAgentRepairPrompt, parseJsonAgentObject, validateCommitUnitReview } from "./agent-protocol";
import { withCodexCliDefaults } from "./codex-cli";
import {
  DEFAULT_MEMORY_MAX_PROMPT_CHARS,
  renderCompletedHandoffs,
  renderPreviousAttemptRisks,
} from "./memory-prompt";
import type {
  CompletedUnitMemory,
  MemoryEvictionMode,
  MemoryRenderResult,
} from "./memory-prompt";
import type { HandoffState } from "./plan-state";
import { normalizeHandoff } from "./plan-state";
import { runProcess } from "./process";

export type ImplementerAgentMemory = {
  completedHandoffs: CompletedUnitMemory[];
  previousAttemptHandoff: HandoffState | null;
  previousAttemptCount: number;
  maxChars?: number;
  eviction?: MemoryEvictionMode;
};

export type ImplementerAgentInput = {
  repoRoot: string;
  planPath: string;
  planContent: string;
  unitNumber: number;
  unitTitle: string;
  unitContent: string;
  previousCommit: string | null;
  gitStatus: string;
  memory?: ImplementerAgentMemory;
  priorFailure?: {
    commands: string[];
    failedCommand: string;
    outputTail: string;
    sessionId: string;
  };
};

export type CommitUnitReview =
  | {
      status: "ready";
      title: string;
      summary: string;
      handoff: HandoffState | null;
    }
  | {
      status: "needs_work";
      reason: string;
      handoff: HandoffState | null;
    };

export type ImplementerAgentResult = {
  sessionId: string;
  implementationMessage: string;
  reviewMessage: string;
  review: CommitUnitReview;
};

export interface ImplementerAgent {
  implement(input: ImplementerAgentInput): Promise<ImplementerAgentResult>;
}

export type CodexImplementerAgentOptions = {
  command?: string;
  extraArgs?: string[];
};

export class CodexImplementerAgent implements ImplementerAgent {
  private readonly command: string;
  private readonly extraArgs: string[];

  constructor(options: CodexImplementerAgentOptions = {}) {
    this.command = options.command ?? "codex";
    this.extraArgs = options.extraArgs ?? [];
  }

  async implement(input: ImplementerAgentInput): Promise<ImplementerAgentResult> {
    let implementation: { stdout: string; finalMessage: string };
    let sessionId: string;

    if (input.priorFailure) {
      implementation = await this.runCodex(
        ["exec", "resume", "--json", "--output-last-message"],
        buildRetryPrompt(input),
        input.repoRoot,
        input.priorFailure.sessionId,
      );
      sessionId = input.priorFailure.sessionId;
    } else {
      implementation = await this.runCodex(
        [
          "exec",
          "--json",
          "--cd",
          input.repoRoot,
          "--sandbox",
          "workspace-write",
          "--output-last-message",
        ],
        buildImplementationPrompt(input),
        input.repoRoot,
      );
      const parsed = parseSessionId(implementation.stdout);
      if (!parsed) {
        throw new Error("Codex implementer did not report a session id");
      }
      sessionId = parsed;
    }

    const review = await this.runCodex(
      [
        "exec",
        "resume",
        "--json",
        "--output-last-message",
      ],
      buildReviewPrompt(input),
      input.repoRoot,
      sessionId,
    );

    const reviewDecision = await this.parseReviewWithRepair(input, review.finalMessage, sessionId);

    return {
      sessionId,
      implementationMessage: implementation.finalMessage,
      reviewMessage: review.finalMessage,
      review: reviewDecision,
    };
  }

  private async parseReviewWithRepair(
    input: ImplementerAgentInput,
    finalMessage: string,
    sessionId: string,
  ): Promise<CommitUnitReview> {
    try {
      return parseCommitUnitReview(finalMessage);
    } catch (error) {
      const repaired = await this.runCodex(
        [
          "exec",
          "resume",
          "--json",
          "--output-last-message",
        ],
        buildAgentRepairPrompt({
          expectedType: "CommitUnitReview",
          invalidOutput: finalMessage,
          error: error instanceof Error ? error.message : String(error),
        }),
        input.repoRoot,
        sessionId,
      );
      return parseCommitUnitReview(repaired.finalMessage);
    }
  }

  private async runCodex(
    argsBeforeOutputPath: string[],
    prompt: string,
    repoRoot: string,
    sessionId?: string,
  ): Promise<{ stdout: string; finalMessage: string }> {
    const tempDir = await mkdtemp(path.join(tmpdir(), "crack-implementer-"));
    const outputPath = path.join(tempDir, "last-message.txt");

    try {
      const args = [
        ...argsBeforeOutputPath,
        outputPath,
        ...withCodexCliDefaults(this.extraArgs),
        ...(sessionId ? [sessionId] : []),
        "-",
      ];
      const result = await runProcess(this.command, args, { cwd: repoRoot, input: prompt });

      if (result.status !== 0) {
        const details = result.stderr.trim() || result.stdout.trim();
        const suffix = details ? `: ${details}` : "";
        throw new Error(`Codex implementer failed with exit code ${result.status}${suffix}`);
      }

      const finalMessage = await readFile(outputPath, "utf8").catch(() => "");
      return {
        stdout: result.stdout,
        finalMessage: finalMessage.trim() || result.stdout.trim(),
      };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}

export function buildImplementationPrompt(input: ImplementerAgentInput): string {
  const planPath = relativePath(input.repoRoot, input.planPath);

  const sections: string[] = [
    `docs/workflow-design.md와 ${planPath}를 읽고 ${input.unitNumber}번째 커밋 단위까지만 구현해줘.`,
    "",
    "You are Agent 2: Implementer for the Codex workflow orchestrator.",
    "Implement only the selected commit unit. Do not create a git commit.",
    "",
    "Selected commit unit:",
    fence(input.unitContent),
    "",
    "Previous commit:",
    input.previousCommit ?? "None",
    "",
    "Git status before this unit:",
    input.gitStatus.trim() ? fence(input.gitStatus) : "Clean",
  ];

  const memorySection = buildCompletedHandoffsSection(input.memory);
  if (memorySection) {
    sections.push("", memorySection);
  }

  const previousAttemptSection = buildPreviousAttemptSection(input.memory);
  if (previousAttemptSection) {
    sections.push("", previousAttemptSection);
  }

  sections.push("", "Full plan.md:", fence(input.planContent));

  return sections.join("\n");
}

export function buildCompletedHandoffsSection(memory: ImplementerAgentMemory | undefined): string {
  if (!memory || memory.completedHandoffs.length === 0) {
    return "";
  }

  const rendered = renderCompletedMemory(memory);
  if (!rendered.text.trim()) {
    return "";
  }

  const evictionNote = rendered.evictions.length > 0
    ? ` (evicted ${rendered.evictions.length} field${rendered.evictions.length === 1 ? "" : "s"} to fit budget)`
    : "";

  return [
    `# Completed unit handoffs${evictionNote}`,
    "Use these as read-only context for the unit you are about to implement. Do not modify completed units.",
    "",
    rendered.text,
  ].join("\n");
}

export function buildPreviousAttemptSection(memory: ImplementerAgentMemory | undefined): string {
  if (!memory || !memory.previousAttemptHandoff) {
    return "";
  }

  const body = renderPreviousAttemptRisks(memory.previousAttemptHandoff);
  if (!body) {
    return "";
  }

  return [
    `# Previous attempt risks (this unit, attempt ${memory.previousAttemptCount})`,
    "Risks and follow-ups recorded during a previous attempt at this unit.",
    "",
    body,
  ].join("\n");
}

function renderCompletedMemory(memory: ImplementerAgentMemory): MemoryRenderResult {
  return renderCompletedHandoffs(memory.completedHandoffs, {
    maxChars: memory.maxChars ?? DEFAULT_MEMORY_MAX_PROMPT_CHARS,
    eviction: memory.eviction,
  });
}

export function buildReviewPrompt(input: ImplementerAgentInput): string {
  return [
    "검토 후 커밋",
    "",
    "Review the implementation for the current commit unit and make focused fixes if needed.",
    "Do not create a git commit; the orchestrator will commit after your review.",
    "",
    "Prefer returning one JSON object matching one of these shapes:",
    `{ "type": "commit_unit_ready", "title": "${input.unitTitle}", "summary": "...", "filesChanged": [] }`,
    '{ "type": "commit_unit_needs_work", "reason": "...", "suggestedNextStep": "..." }',
    "",
    "Legacy one-line responses are still accepted:",
    `COMMIT_UNIT_READY title="${input.unitTitle}" summary="..."`,
    'COMMIT_UNIT_NEEDS_WORK reason="..."',
  ].join("\n");
}

export function buildRetryPrompt(input: ImplementerAgentInput): string {
  const { priorFailure } = input;
  if (!priorFailure) {
    return buildImplementationPrompt(input);
  }

  const planPath = relativePath(input.repoRoot, input.planPath);

  return [
    `Re-implementing commit unit ${input.unitNumber} (${input.unitTitle}) for plan ${planPath}.`,
    "Previous verify failed; here is the tail.",
    "",
    `Failed command: ${priorFailure.failedCommand}`,
    "",
    "Output tail:",
    fence(priorFailure.outputTail),
    "",
    "Please fix the issues so the verify command passes.",
  ].join("\n");
}

export function parseCommitUnitReview(text: string): CommitUnitReview {
  const json = parseJsonAgentObject(text);
  const result = json ? validateCommitUnitReview(json) : undefined;
  if (result) {
    if (result.type === "commit_unit_ready") {
      return {
        status: "ready",
        title: result.title,
        summary: result.summary,
        handoff: result.handoff,
      };
    }

    return {
      status: "needs_work",
      reason: result.reason,
      handoff: result.handoff,
    };
  }

  const line = text
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => value.startsWith("COMMIT_UNIT_"));

  if (!line) {
    throw new Error(`Implementer response did not contain a commit unit decision: ${text.trim()}`);
  }

  if (line.startsWith("COMMIT_UNIT_READY ")) {
    const values = parseKeyValues(line.slice("COMMIT_UNIT_READY ".length));
    const summary = values.get("summary") ?? "Ready to commit.";
    return {
      status: "ready",
      title: values.get("title") ?? "Commit unit ready",
      summary,
      handoff: normalizeHandoff({ summary }),
    };
  }

  if (line.startsWith("COMMIT_UNIT_NEEDS_WORK ")) {
    const values = parseKeyValues(line.slice("COMMIT_UNIT_NEEDS_WORK ".length));
    return {
      status: "needs_work",
      reason: values.get("reason") ?? "Implementer requested more work.",
      handoff: null,
    };
  }

  throw new Error(`Unknown implementer decision: ${line}`);
}

export function parseSessionId(jsonl: string): string | undefined {
  for (const line of jsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    const parsed = parseJsonObject(trimmed);
    const sessionId = parsed ? findSessionId(parsed) : undefined;
    if (sessionId) {
      return sessionId;
    }
  }

  return jsonl.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0];
}

function findSessionId(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  for (const key of ["session_id", "sessionId", "thread_id", "threadId", "conversation_id", "conversationId"]) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  for (const child of Object.values(record)) {
    if (typeof child === "string") {
      const match = child.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      if (match) {
        return match[0];
      }
      continue;
    }

    const nested = findSessionId(child);
    if (nested) {
      return nested;
    }
  }

  return undefined;
}

function parseJsonObject(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function parseKeyValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  const pattern = /([A-Za-z][A-Za-z0-9]*)=(?:"([^"]*)"|'([^']*)'|(\S+))/g;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    values.set(match[1], match[2] ?? match[3] ?? match[4] ?? "");
  }

  return values;
}

function fence(value: string): string {
  return ["```text", value.trim(), "```"].join("\n");
}

function relativePath(repoRoot: string, filePath: string): string {
  return path.relative(repoRoot, filePath).split(path.sep).join("/");
}
