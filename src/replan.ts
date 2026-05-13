import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { changedPathsSince, GitCliCommitter } from "./git";
import type { Committer } from "./git";
import { completedCommitUnitNumbers, parseCommitUnits } from "./implementer";
import { loadPlanState } from "./plan-state";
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

  async replan(options: { planPath: string; receivedAt?: string }): Promise<ReplanResult> {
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

    const completed = completedCommitUnitNumbers(logContent);
    const beforeSnapshot = completedUnitSnapshot(planContent, logContent, completed);
    const beforeUnitCount = parseCommitUnits(planContent).length;

    const beforeStatus = await this.committer.status();
    const result = await this.agent.replan({
      repoRoot: this.state.repoRoot,
      planPath: paths.plan,
      queuePath: paths.queue,
      logPath: paths.log,
      planContent,
      queueContent,
      completedUnitNumbers: [...completed].sort((left, right) => left - right),
    });
    const afterStatus = await this.committer.status();

    const changedPaths = changedPathsSince(beforeStatus, afterStatus);
    const relativePlanPath = path.relative(this.state.repoRoot, paths.plan).split(path.sep).join("/");

    try {
      assertWriteGuard({ role: "replan", changedPaths, allowedPaths: [relativePlanPath] });

      const nextPlanContent = await readFile(paths.plan, "utf8");
      assertCompletedUnitsUnchanged(beforeSnapshot, beforeUnitCount, nextPlanContent);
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

type CompletedUnitRecord = {
  title: string;
  commit: string | null;
};

function completedUnitSnapshot(
  planContent: string,
  logContent: string,
  completedIds: Set<number>,
): Map<number, CompletedUnitRecord> {
  const loaded = loadPlanState(planContent, logContent);
  const stateById = new Map(loaded.state.units.map((u) => [u.id, u]));
  const titleById = new Map(parseCommitUnits(planContent).map((u) => [u.number, u.title]));

  const result = new Map<number, CompletedUnitRecord>();
  for (const id of completedIds) {
    const stateUnit = stateById.get(id);
    result.set(id, {
      title: stateUnit?.title ?? titleById.get(id) ?? `Commit unit ${id}`,
      commit: stateUnit?.commit ?? null,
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
  const afterStateById = new Map(loadPlanState(nextPlanContent).state.units.map((u) => [u.id, u]));

  for (const [unitNumber, record] of before) {
    const afterTitle = afterTitleById.get(unitNumber);
    if (afterTitle !== record.title) {
      throw new Error(`Replan changed completed commit unit ${unitNumber}; queue was not cleared.`);
    }

    if (record.commit !== null) {
      const afterCommit = afterStateById.get(unitNumber)?.commit ?? null;
      if (afterCommit !== record.commit) {
        throw new Error(`Replan changed commit hash of completed unit ${unitNumber}; queue was not cleared.`);
      }
    }
  }
}
