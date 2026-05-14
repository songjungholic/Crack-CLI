import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

import { changedPathsSince, dirtyPaths, GitCliBranchManager, GitCliCommitter } from "./git";
import type { BranchManager, Committer } from "./git";
import { CodexImplementerAgent } from "./implementer-agent";
import type { ImplementerAgent, ImplementerAgentMemory } from "./implementer-agent";
import type { CompletedUnitMemory, MemoryEvictionMode } from "./memory-prompt";
import {
  emptyHandoff,
  loadPlanState,
  markUnitStatus,
  nextPendingUnit,
  writePlanState,
} from "./plan-state";
import type { CommitUnitState, HandoffState, PlanState } from "./plan-state";
import { MarkdownState } from "./state";
import type { PlanPaths } from "./state";
import { runVerifyCommands, verifyOutputTail } from "./verify";
import type { VerifyResult } from "./verify";
import { assertWriteGuard } from "./write-guards";

export type CommitUnit = {
  number: number;
  title: string;
  content: string;
};

export type RunNextOptions = {
  planPath?: string;
  receivedAt?: string;
  verify?: boolean;
  verifyCommands?: string[];
  maxFixAttempts?: number;
  memoryEnabled?: boolean;
  memoryMaxChars?: number;
  memoryEviction?: MemoryEvictionMode;
};

export type RunNextResult =
  | {
      action: "complete";
      planPath: string;
      message: string;
    }
  | {
      action: "needs_work";
      planPath: string;
      unitNumber: number;
      reason: string;
    }
  | {
      action: "skipped";
      planPath: string;
      unitNumber: number;
      message: string;
    }
  | {
      action: "committed";
      planPath: string;
      unitNumber: number;
      commitHash: string;
      message: string;
    };

type SelectedPlan = {
  paths: PlanPaths;
  planContent: string;
  logContent: string;
};

export class ImplementerRunner {
  private readonly state: MarkdownState;
  private readonly agent: ImplementerAgent;
  private readonly committer: Committer;
  private readonly branchManager: BranchManager;
  private readonly executionRoot: string;

  constructor(
    state: MarkdownState,
    agent: ImplementerAgent = new CodexImplementerAgent(),
    committer?: Committer,
    branchManager?: BranchManager,
    executionRoot = state.repoRoot,
  ) {
    this.state = state;
    this.agent = agent;
    this.executionRoot = executionRoot;
    this.committer = committer ?? new GitCliCommitter(executionRoot);
    this.branchManager = branchManager ?? new GitCliBranchManager(executionRoot);
  }

  async runNext(options: RunNextOptions = {}): Promise<RunNextResult> {
    const selectedPlan = await this.selectPlan(options.planPath);
    const loadedPlanState = loadPlanState(selectedPlan.planContent, selectedPlan.logContent);
    let currentPlanState = loadedPlanState.state;
    const unit = selectNextCommitUnitFromState(selectedPlan.planContent, selectedPlan.logContent);

    if (!unit) {
      return {
        action: "complete",
        planPath: selectedPlan.paths.plan,
        message: "No remaining commit units.",
      };
    }

    const branchName = branchNameFromPlan(selectedPlan.planContent);
    if (!branchName) {
      throw new Error("Plan is missing a Branch line.");
    }

    const initialStatus = await this.committer.status();
    const preExistingPaths = dirtyPaths(initialStatus);
    if (preExistingPaths.length > 0) {
      throw new Error(`Working tree must be clean before run-next: ${preExistingPaths.join(", ")}`);
    }

    await this.branchManager.prepareBranch(branchName);

    currentPlanState = markUnitStatus(currentPlanState, unit.number, "running", {
      now: options.receivedAt,
    });
    await writePlanState(selectedPlan.paths.plan, currentPlanState, loadedPlanState.body);
    await this.state.appendPlanLog(
      selectedPlan.paths,
      [`Started commit unit ${unit.number}: ${unit.title}.`],
      options.receivedAt,
    );

    const beforeStatus = await this.committer.status();
    const previousCommit = await this.committer.headSummary();
    const memory = buildImplementerMemory(currentPlanState, unit.number, options);
    let implementation = await this.agent.implement({
      repoRoot: this.executionRoot,
      planPath: selectedPlan.paths.plan,
      planContent: selectedPlan.planContent,
      unitNumber: unit.number,
      unitTitle: unit.title,
      unitContent: unit.content,
      previousCommit,
      gitStatus: beforeStatus.raw,
      memory,
    });

    if (implementation.review.status === "needs_work") {
      currentPlanState = markUnitStatus(currentPlanState, unit.number, "needs_work", {
        reason: implementation.review.reason,
        handoff: implementation.review.handoff,
        now: options.receivedAt,
      });
      await writePlanState(selectedPlan.paths.plan, currentPlanState, loadedPlanState.body);
      await this.state.appendPlanLog(
        selectedPlan.paths,
        [
          `Codex session: ${implementation.sessionId}.`,
          `Commit unit ${unit.number} needs more work: ${implementation.review.reason}`,
        ],
        options.receivedAt,
      );

      return {
        action: "needs_work",
        planPath: selectedPlan.paths.plan,
        unitNumber: unit.number,
        reason: implementation.review.reason,
      };
    }

    const verifyCommands = options.verifyCommands ?? [];
    if (options.verify || verifyCommands.length > 0) {
      let fixAttempts = 0;
      const maxFixAttempts = options.maxFixAttempts ?? 0;

      while (true) {
        const verifyResult = await this.verify(selectedPlan.paths, verifyCommands, options.receivedAt);
        if (verifyResult.status === "passed") {
          break;
        }

        if (fixAttempts >= maxFixAttempts) {
          currentPlanState = markUnitStatus(currentPlanState, unit.number, "needs_work", {
            reason: verifyResult.summary,
            handoff: implementation.review.handoff,
            now: options.receivedAt,
          });
          await writePlanState(selectedPlan.paths.plan, currentPlanState, loadedPlanState.body);
          return {
            action: "needs_work",
            planPath: selectedPlan.paths.plan,
            unitNumber: unit.number,
            reason: verifyResult.summary,
          };
        }

        fixAttempts += 1;
        await this.state.appendPlanLog(
          selectedPlan.paths,
          [`Retrying commit unit ${unit.number} after verify failure (${fixAttempts}/${maxFixAttempts}).`],
          options.receivedAt,
        );
        implementation = await this.agent.implement({
          repoRoot: this.executionRoot,
          planPath: selectedPlan.paths.plan,
          planContent: selectedPlan.planContent,
          unitNumber: unit.number,
          unitTitle: unit.title,
          unitContent: unit.content,
          previousCommit,
          gitStatus: beforeStatus.raw,
          memory,
          priorFailure: {
            commands: verifyCommands,
            failedCommand: verifyResult.failedCommand.command,
            outputTail: verifyOutputTail(verifyResult.failedCommand),
            sessionId: implementation.sessionId,
          },
        });

        if (implementation.review.status === "needs_work") {
          currentPlanState = markUnitStatus(currentPlanState, unit.number, "needs_work", {
            reason: implementation.review.reason,
            handoff: implementation.review.handoff,
            now: options.receivedAt,
          });
          await writePlanState(selectedPlan.paths.plan, currentPlanState, loadedPlanState.body);
          await this.state.appendPlanLog(
            selectedPlan.paths,
            [
              `Codex session: ${implementation.sessionId}.`,
              `Commit unit ${unit.number} needs more work: ${implementation.review.reason}`,
            ],
            options.receivedAt,
          );

          return {
            action: "needs_work",
            planPath: selectedPlan.paths.plan,
            unitNumber: unit.number,
            reason: implementation.review.reason,
          };
        }
      }
    }

    const afterStatus = await this.committer.status();
    const pathsToCommit = changedPathsSince(beforeStatus, afterStatus);
    assertWriteGuard({ role: "implementer", changedPaths: pathsToCommit });

    if (pathsToCommit.length === 0) {
      const message = "No new git changes were produced.";
      await this.state.appendPlanLog(
        selectedPlan.paths,
        [
          `Codex session: ${implementation.sessionId}.`,
          `Review summary: ${implementation.review.summary}`,
          `Skipped commit unit ${unit.number}: ${message}`,
          `Completed commit unit ${unit.number}.`,
        ],
        options.receivedAt,
      );
      currentPlanState = markUnitStatus(currentPlanState, unit.number, "skipped", {
        reason: message,
        handoff: implementation.review.handoff,
        now: options.receivedAt,
      });
      await writePlanState(selectedPlan.paths.plan, currentPlanState, loadedPlanState.body);

      return {
        action: "skipped",
        planPath: selectedPlan.paths.plan,
        unitNumber: unit.number,
        message,
      };
    }

    const commitMessage = normalizeCommitMessage(implementation.review.title || unit.title, unit.number);
    const commitHash = await this.committer.commit(pathsToCommit, commitMessage);

    await this.state.appendPlanLog(
      selectedPlan.paths,
      [
        `Codex session: ${implementation.sessionId}.`,
        `Review summary: ${implementation.review.summary}`,
        `Committed ${commitHash} with message "${commitMessage}".`,
        `Completed commit unit ${unit.number}.`,
      ],
      options.receivedAt,
    );
    currentPlanState = markUnitStatus(currentPlanState, unit.number, "done", {
      commit: commitHash,
      handoff: handoffWithChangedFiles(implementation.review.handoff, pathsToCommit),
      now: options.receivedAt,
    });
    await writePlanState(selectedPlan.paths.plan, currentPlanState, loadedPlanState.body);

    return {
      action: "committed",
      planPath: selectedPlan.paths.plan,
      unitNumber: unit.number,
      commitHash,
      message: commitMessage,
    };
  }

  private async selectPlan(planPath?: string): Promise<SelectedPlan> {
    await this.state.initialize();

    if (planPath) {
      const paths = this.state.existingPlanPaths(planPath);
      return readSelectedPlan(paths);
    }

    const activePlans = await this.state.listActivePlans();
    if (activePlans.length === 0) {
      throw new Error("No active plans found");
    }

    if (activePlans.length > 1) {
      throw new Error("Multiple active plans found; pass --plan <path>");
    }

    return readSelectedPlan(activePlans[0]);
  }

  private async verify(paths: PlanPaths, commands: string[], receivedAt?: string): Promise<VerifyResult> {
    if (commands.length === 0) {
      await this.state.appendPlanLog(paths, ["Verify enabled but no commands configured; treated as passed."], receivedAt);
      return { status: "passed", commands: [] };
    }

    const result = await runVerifyCommands({
      cwd: this.executionRoot,
      commands,
      logDir: paths.directory,
    });
    if (result.status === "passed") {
      await this.state.appendPlanLog(
        paths,
        [`Verify passed: ${commands.join(" && ")}.`],
        receivedAt,
      );
      return result;
    }

    const entries = [
      result.summary,
      result.outputPath ? `Verify output: ${result.outputPath}` : "",
      verifyOutputTail(result.failedCommand) ? `Verify output tail:\n${verifyOutputTail(result.failedCommand)}` : "",
    ].filter(Boolean);
    await this.state.appendPlanLog(paths, entries, receivedAt);

    return result;
  }
}

export function parseCommitUnits(planContent: string): CommitUnit[] {
  const lines = planContent.split(/\r?\n/);
  const starts: Array<{ index: number; number: number; title: string }> = [];

  lines.forEach((line, index) => {
    const match = line.match(/^###\s+Commit\s+(\d+)\s*:?\s*(.*?)\s*$/i);
    if (!match) {
      return;
    }

    starts.push({
      index,
      number: Number.parseInt(match[1], 10),
      title: match[2]?.trim() || `Commit unit ${match[1]}`,
    });
  });

  return starts.map((start, index) => {
    const nextStart = starts[index + 1]?.index ?? lines.length;
    return {
      number: start.number,
      title: start.title,
      content: lines.slice(start.index, nextStart).join("\n").trim(),
    };
  });
}

export function completedCommitUnitNumbers(logContent: string): Set<number> {
  const completed = new Set<number>();

  for (const match of logContent.matchAll(/Completed commit unit\s+(\d+)\b/gi)) {
    completed.add(Number.parseInt(match[1], 10));
  }

  return completed;
}

export function selectNextCommitUnit(planContent: string, logContent: string): CommitUnit | undefined {
  const completed = completedCommitUnitNumbers(logContent);
  return parseCommitUnits(planContent).find((unit) => !completed.has(unit.number));
}

function selectNextCommitUnitFromState(planContent: string, logContent: string): CommitUnit | undefined {
  const loaded = loadPlanState(planContent, logContent);
  const stateUnit = loaded.hasFrontmatter ? nextPendingUnit(loaded.state) : undefined;
  if (!stateUnit) {
    return selectNextCommitUnit(planContent, logContent);
  }

  const legacyUnit = parseCommitUnits(loaded.body).find((unit) => unit.number === stateUnit.id);
  return legacyUnit ?? {
    number: stateUnit.id,
    title: stateUnit.title,
    content: `### Commit ${stateUnit.id}: ${stateUnit.title}`,
  };
}

function branchNameFromPlan(content: string): string | undefined {
  return content.match(/^Branch:\s*(.+)\s*$/m)?.[1]?.trim() || undefined;
}

async function readSelectedPlan(paths: PlanPaths): Promise<SelectedPlan> {
  if (!existsSync(paths.plan)) {
    throw new Error(`Plan does not exist: ${paths.plan}`);
  }

  const planContent = await readFile(paths.plan, "utf8");
  const logContent = existsSync(paths.log) ? await readFile(paths.log, "utf8") : "";

  return { paths, planContent, logContent };
}

function normalizeCommitMessage(title: string, unitNumber: number): string {
  const firstLine = title.trim().split(/\r?\n/)[0]?.trim();
  return (firstLine || `Commit unit ${unitNumber}`).slice(0, 120);
}

function handoffWithChangedFiles(
  source: HandoffState | null | undefined,
  changedFiles: string[],
): HandoffState {
  const normalized: HandoffState = source ? { ...source } : emptyHandoff();
  normalized.changedFiles = changedFiles.slice();
  return normalized;
}

export function collectCompletedHandoffs(state: PlanState): CompletedUnitMemory[] {
  return state.units
    .filter((unit) =>
      (unit.status === "done" || unit.status === "skipped") && unit.handoff !== null,
    )
    .map((unit) => ({
      unitId: unit.id,
      unitTitle: unit.title,
      commit: unit.commit ?? null,
      handoff: unit.handoff as HandoffState,
    }));
}

export function findPreviousAttempt(state: PlanState, unitId: number): {
  handoff: HandoffState | null;
  attempt: number;
} {
  const unit = state.units.find((entry: CommitUnitState) => entry.id === unitId);
  if (!unit) {
    return { handoff: null, attempt: 0 };
  }

  return {
    handoff: unit.handoff ?? null,
    attempt: unit.attempt ?? 0,
  };
}

function buildImplementerMemory(
  state: PlanState,
  unitId: number,
  options: RunNextOptions,
): ImplementerAgentMemory | undefined {
  if (options.memoryEnabled === false) {
    return undefined;
  }

  const completed = collectCompletedHandoffs(state);
  const previous = findPreviousAttempt(state, unitId);
  if (completed.length === 0 && !previous.handoff) {
    return undefined;
  }

  return {
    completedHandoffs: completed,
    previousAttemptHandoff: previous.handoff,
    previousAttemptCount: previous.attempt,
    maxChars: options.memoryMaxChars,
    eviction: options.memoryEviction,
  };
}
