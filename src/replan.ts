import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { changedPathsSince, GitCliCommitter } from "./git";
import type { Committer } from "./git";
import { collectCompletedHandoffs, completedCommitUnitNumbers, parseCommitUnits } from "./implementer";
import type { MemoryEvictionMode } from "./memory-prompt";
import { DEFAULT_CRACK_CONFIG } from "./config";
import { assertPlanWithinPlanningLimits } from "./planning-guards";
import type { PlanningPolicy } from "./planning-guards";
import { loadPlanState } from "./plan-state";
import type { HandoffState } from "./plan-state";
import { CodexReplanAgent } from "./replan-agent";
import type { ReplanAgent } from "./replan-agent";
import { parseQueuedRequests } from "./state";
import type { MarkdownState } from "./state";
import { assertWriteGuard } from "./write-guards";

export type ReplanResult =
  | {
      action: "no_op";
      planPath: string;
      message: string;
    }
  | {
      action: "replanned";
      planPath: string;
      queuePath: string;
      queuedRequestCount: number;
      message: string;
    };

export class ReplanRunner {
  private readonly committer: Committer;

  constructor(
    private readonly state: MarkdownState,
    private readonly agent: ReplanAgent = new CodexReplanAgent(),
    committer?: Committer,
  ) {
    this.committer = committer ?? new GitCliCommitter(state.repoRoot);
  }

  async replan(options: {
    planPath: string;
    receivedAt?: string;
    memoryEnabled?: boolean;
    memoryMaxChars?: number;
    memoryEviction?: MemoryEvictionMode;
    planningPolicy?: PlanningPolicy;
  }): Promise<ReplanResult> {
    const paths = this.state.existingPlanPaths(options.planPath);
    if (!existsSync(paths.plan)) {
      throw new Error(`Plan does not exist: ${paths.plan}`);
    }

    const [planContent, queueContent, logContent] = await Promise.all([
      readFile(paths.plan, "utf8"),
      existsSync(paths.queue) ? readFile(paths.queue, "utf8") : "",
      existsSync(paths.log) ? readFile(paths.log, "utf8") : "",
    ]);
    const queuedRequests = parseQueuedRequests(queueContent);

    if (queuedRequests.length === 0) {
      return {
        action: "no_op",
        planPath: paths.plan,
        message: "replan: queue empty",
      };
    }

    const loadedBefore = loadPlanState(planContent, logContent);
    const completed = completedUnitNumbersForReplan(loadedBefore, logContent);
    const beforeSnapshot = completedUnitSnapshot(planContent, logContent, completed);
    const beforeUnitCount = parseCommitUnits(planContent).length;
    const completedHandoffs = options.memoryEnabled === false
      ? undefined
      : collectCompletedHandoffs(loadedBefore.state);

    const beforeStatus = await this.committer.status();
    const result = await this.agent.replan({
      repoRoot: this.state.repoRoot,
      planPath: paths.plan,
      queuePath: paths.queue,
      logPath: paths.log,
      planContent,
      queueContent,
      completedUnitNumbers: [...completed].sort((left, right) => left - right),
      completedHandoffs,
      memoryMaxChars: options.memoryMaxChars,
      memoryEviction: options.memoryEviction,
      planning: options.planningPolicy,
    });
    const afterStatus = await this.committer.status();

    const changedPaths = changedPathsSince(beforeStatus, afterStatus);
    const relativePlanPath = path.relative(this.state.repoRoot, paths.plan).split(path.sep).join("/");

    try {
      assertWriteGuard({ role: "replan", changedPaths, allowedPaths: [relativePlanPath] });

      const nextPlanContent = await readFile(paths.plan, "utf8");
      assertCompletedUnitsUnchanged(beforeSnapshot, beforeUnitCount, nextPlanContent);
      assertPlanWithinPlanningLimits(nextPlanContent, options.planningPolicy ?? DEFAULT_CRACK_CONFIG.planning);
    } catch (error) {
      await writeFile(paths.plan, planContent, "utf8");
      throw error;
    }

    await writeFile(paths.queue, "# Queue\n\n", "utf8");
    await this.state.appendPlanLog(
      paths,
      [
        `Replanned ${queuedRequests.length} queued request(s).`,
        `Replan agent wrote ${result.path}.`,
      ],
      options.receivedAt,
    );

    return {
      action: "replanned",
      planPath: paths.plan,
      queuePath: paths.queue,
      queuedRequestCount: queuedRequests.length,
      message: `replanned ${queuedRequests.length} queued request(s)`,
    };
  }
}

function completedUnitNumbersForReplan(
  loaded: ReturnType<typeof loadPlanState>,
  logContent: string,
): Set<number> {
  if (loaded.hasFrontmatter) {
    return new Set(
      loaded.state.units
        .filter((unit) => unit.status === "done" || unit.status === "skipped")
        .map((unit) => unit.id),
    );
  }

  return completedCommitUnitNumbers(logContent);
}

type CompletedUnitRecord = {
  title: string;
  content: string;
  commit: string | null;
  handoff: HandoffState | null;
  attempt: number;
};

function completedUnitSnapshot(
  planContent: string,
  logContent: string,
  completedIds: Set<number>,
): Map<number, CompletedUnitRecord> {
  const loaded = loadPlanState(planContent, logContent);
  const stateById = new Map(loaded.state.units.map((u) => [u.id, u]));
  const unitById = new Map(parseCommitUnits(planContent).map((u) => [u.number, u]));

  const result = new Map<number, CompletedUnitRecord>();
  for (const id of completedIds) {
    const stateUnit = stateById.get(id);
    const parsedUnit = unitById.get(id);
    result.set(id, {
      title: stateUnit?.title ?? parsedUnit?.title ?? `Commit unit ${id}`,
      content: parsedUnit?.content ?? "",
      commit: stateUnit?.commit ?? null,
      handoff: stateUnit?.handoff ?? null,
      attempt: stateUnit?.attempt ?? 0,
    });
  }

  return result;
}

function assertCompletedUnitsUnchanged(
  before: Map<number, CompletedUnitRecord>,
  beforeUnitCount: number,
  nextPlanContent: string,
): void {
  const afterUnits = parseCommitUnits(nextPlanContent);

  if (afterUnits.length < beforeUnitCount) {
    throw new Error(
      `Replan reduced commit unit count from ${beforeUnitCount} to ${afterUnits.length}; queue was not cleared.`,
    );
  }

  const afterTitleById = new Map(afterUnits.map((u) => [u.number, u.title]));
  const afterContentById = new Map(afterUnits.map((u) => [u.number, u.content]));
  const afterStateById = new Map(loadPlanState(nextPlanContent).state.units.map((u) => [u.id, u]));

  for (const [unitNumber, record] of before) {
    const afterTitle = afterTitleById.get(unitNumber);
    if (afterTitle !== record.title) {
      throw new Error(`Replan changed completed commit unit ${unitNumber}; queue was not cleared.`);
    }

    if ((afterContentById.get(unitNumber) ?? "") !== record.content) {
      throw new Error(`Replan changed body of completed commit unit ${unitNumber}; queue was not cleared.`);
    }

    if (record.commit !== null) {
      const afterCommit = afterStateById.get(unitNumber)?.commit ?? null;
      if (afterCommit !== record.commit) {
        throw new Error(`Replan changed commit hash of completed unit ${unitNumber}; queue was not cleared.`);
      }
    }

    const afterUnit = afterStateById.get(unitNumber);
    if (!sameHandoff(record.handoff, afterUnit?.handoff ?? null)) {
      throw new Error(`Replan changed handoff of completed unit ${unitNumber}; queue was not cleared.`);
    }

    if (record.attempt !== (afterUnit?.attempt ?? 0)) {
      throw new Error(`Replan changed attempt counter of completed unit ${unitNumber}; queue was not cleared.`);
    }
  }
}

function sameHandoff(left: HandoffState | null, right: HandoffState | null): boolean {
  if (left === null && right === null) {
    return true;
  }
  if (left === null || right === null) {
    return false;
  }

  return (
    left.summary === right.summary
    && arraysEqual(left.changedFiles, right.changedFiles)
    && left.apiNotes === right.apiNotes
    && left.testNotes === right.testNotes
    && left.riskNotes === right.riskNotes
    && arraysEqual(left.followups, right.followups)
    && left.pin === right.pin
  );
}

function arraysEqual(left: string[], right: string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}
