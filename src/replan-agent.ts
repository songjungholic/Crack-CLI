import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseJsonAgentObject, validatePlannerResult } from "./agent-protocol";
import { withCodexCliDefaults } from "./codex-cli";
import { runProcess } from "./process";

export type ReplanAgentInput = {
  repoRoot: string;
  planPath: string;
  queuePath: string;
  logPath: string;
  planContent: string;
  queueContent: string;
  completedUnitNumbers: number[];
};

export type ReplanAgentResult = {
  path: string;
  finalMessage: string;
};

export interface ReplanAgent {
  replan(input: ReplanAgentInput): Promise<ReplanAgentResult>;
}

export type CodexReplanAgentOptions = {
  command?: string;
  extraArgs?: string[];
};

export class CodexReplanAgent implements ReplanAgent {
  private readonly command: string;
  private readonly extraArgs: string[];

  constructor(options: CodexReplanAgentOptions = {}) {
    this.command = options.command ?? "codex";
    this.extraArgs = options.extraArgs ?? [];
  }

  async replan(input: ReplanAgentInput): Promise<ReplanAgentResult> {
    const prompt = buildReplanPrompt(input);
    const finalMessage = await this.runCodex(prompt, input.repoRoot);
    const resultPath = parseReplanWritten(finalMessage);

    return { path: resultPath, finalMessage };
  }

  private async runCodex(prompt: string, repoRoot: string): Promise<string> {
    const tempDir = await mkdtemp(path.join(tmpdir(), "crack-replan-"));
    const outputPath = path.join(tempDir, "last-message.txt");

    try {
      const result = await runProcess(
        this.command,
        [
          "exec",
          "--json",
          "--cd",
          repoRoot,
          "--sandbox",
          "workspace-write",
          "--output-last-message",
          outputPath,
          ...withCodexCliDefaults(this.extraArgs),
          "-",
        ],
        { cwd: repoRoot, input: prompt },
      );

      if (result.status !== 0) {
        const details = result.stderr.trim() || result.stdout.trim();
        const suffix = details ? `: ${details}` : "";
        throw new Error(`Codex replan failed with exit code ${result.status}${suffix}`);
      }

      const finalMessage = await readFile(outputPath, "utf8").catch(() => "");
      return finalMessage.trim() || result.stdout.trim();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}

export function buildReplanPrompt(input: ReplanAgentInput): string {
  const planPath = relativePath(input.repoRoot, input.planPath);
  const queuePath = relativePath(input.repoRoot, input.queuePath);

  return [
    "You are the replan agent for Crack CLI.",
    "Update only pending/future commit units in the plan to incorporate queued requests.",
    "Do not edit completed commit units. Do not edit source code.",
    "",
    `Completed unit numbers that must remain unchanged: ${input.completedUnitNumbers.join(", ") || "none"}`,
    `Plan path: ${planPath}`,
    `Queue path: ${queuePath}`,
    "",
    "Prefer returning this JSON object when done:",
    `{ "type": "plan_written", "path": "${planPath}", "summary": "..." }`,
    "",
    "Legacy one-line response is also accepted:",
    `PLAN_WRITTEN path="${planPath}"`,
    "",
    "Current plan.md:",
    fence(input.planContent),
    "",
    "queue.md:",
    fence(input.queueContent),
  ].join("\n");
}

export function parseReplanWritten(text: string): string {
  const json = parseJsonAgentObject(text);
  const result = json ? validatePlannerResult(json) : undefined;
  if (result) {
    return result.path;
  }

  const line = text
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => value.startsWith("PLAN_WRITTEN "));

  if (!line) {
    throw new Error(`Replan response did not contain a PLAN_WRITTEN line: ${text.trim()}`);
  }

  const match = line.match(/^PLAN_WRITTEN\s+path=(?:"([^"]*)"|'([^']*)'|(\S+))$/);
  if (!match) {
    throw new Error(`Invalid replan response: ${line}`);
  }

  return match[1] ?? match[2] ?? match[3];
}

function fence(value: string): string {
  return ["```text", value.trim(), "```"].join("\n");
}

function relativePath(repoRoot: string, filePath: string): string {
  return path.relative(repoRoot, filePath).split(path.sep).join("/");
}
