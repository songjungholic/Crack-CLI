import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

import { loadPlanState, markUnitStatus, writePlanState } from "./plan-state";
import type { CommitUnitState } from "./plan-state";
import type { MarkdownState } from "./state";

export type UnitLifecycleResult = {
  action: "retry" | "skip" | "mark_done" | "rollback";
  planPath: string;
  unitNumber: number;
  message: string;
};

export class UnitLifecycleRunner {
  constructor(private readonly state: MarkdownState) {}

  async retryUnit(options: { planPath: string; unitNumber: number; receivedAt?: string }): Promise<UnitLifecycleResult> {
    const loaded = await this.load(options.planPath);
    const unit = requireUnit(loaded.plan.state.units, options.unitNumber);
    const nextState = markUnitStatus(loaded.plan.state, options.unitNumber, "pending", {
      reason: `Retry requested from ${unit.status}.`,
      now: options.receivedAt,
    });
    await writePlanState(loaded.paths.plan, nextState, loaded.plan.body);
    await this.state.appendPlanLog(
      loaded.paths,
      [`Retry requested for commit unit ${options.unitNumber}.`],
      options.receivedAt,
    );

    return {
      action: "retry",
      planPath: loaded.paths.plan,
      unitNumber: options.unitNumber,
      message: `retry unit ${options.unitNumber}`,
    };
  }

  async skipUnit(options: {
    planPath: string;
    unitNumber: number;
    reason: string;
    receivedAt?: string;
  }): Promise<UnitLifecycleResult> {
    const loaded = await this.load(options.planPath);
    requireUnit(loaded.plan.state.units, options.unitNumber);
    const nextState = markUnitStatus(loaded.plan.state, options.unitNumber, "skipped", {
      reason: options.reason,
      now: options.receivedAt,
    });
    await writePlanState(loaded.paths.plan, nextState, loaded.plan.body);
    await this.state.appendPlanLog(
      loaded.paths,
      [`Skipped commit unit ${options.unitNumber}: ${options.reason}`, `Completed commit unit ${options.unitNumber}.`],
      options.receivedAt,
    );

    return {
      action: "skip",
      planPath: loaded.paths.plan,
      unitNumber: options.unitNumber,
      message: `skipped unit ${options.unitNumber}: ${options.reason}`,
    };
  }

  async markUnitDone(options: {
    planPath: string;
    unitNumber: number;
    commit: string;
    receivedAt?: string;
  }): Promise<UnitLifecycleResult> {
    const loaded = await this.load(options.planPath);
    requireUnit(loaded.plan.state.units, options.unitNumber);
    const nextState = markUnitStatus(loaded.plan.state, options.unitNumber, "done", {
      commit: options.commit,
      now: options.receivedAt,
    });
    await writePlanState(loaded.paths.plan, nextState, loaded.plan.body);
    await this.state.appendPlanLog(
      loaded.paths,
      [`Manually marked commit unit ${options.unitNumber} done at ${options.commit}.`, `Completed commit unit ${options.unitNumber}.`],
      options.receivedAt,
    );

    return {
      action: "mark_done",
      planPath: loaded.paths.plan,
      unitNumber: options.unitNumber,
      message: `marked unit ${options.unitNumber} done: ${options.commit}`,
    };
  }

  async rollbackUnit(options: { planPath: string; unitNumber: number; receivedAt?: string }): Promise<UnitLifecycleResult> {
    const loaded = await this.load(options.planPath);
    const unit = requireUnit(loaded.plan.state.units, options.unitNumber);
    const reason = unit.commit
      ? `Rollback requested for ${unit.commit}; no git revert was run automatically.`
      : "Rollback requested; no commit hash is recorded for this unit.";
    const nextState = markUnitStatus(loaded.plan.state, options.unitNumber, "rolled_back", {
      reason,
      now: options.receivedAt,
    });
    await writePlanState(loaded.paths.plan, nextState, loaded.plan.body);
    await this.state.appendPlanLog(loaded.paths, [`Rollback requested for commit unit ${options.unitNumber}: ${reason}`], options.receivedAt);

    return {
      action: "rollback",
      planPath: loaded.paths.plan,
      unitNumber: options.unitNumber,
      message: reason,
    };
  }

  private async load(planPath: string) {
    const paths = this.state.existingPlanPaths(planPath);
    if (!existsSync(paths.plan)) {
      throw new Error(`Plan does not exist: ${paths.plan}`);
    }

    const [planContent, logContent] = await Promise.all([
      readFile(paths.plan, "utf8"),
      existsSync(paths.log) ? readFile(paths.log, "utf8") : "",
    ]);

    return {
      paths,
      plan: loadPlanState(planContent, logContent),
    };
  }
}

function requireUnit(units: CommitUnitState[], unitNumber: number): CommitUnitState {
  const unit = units.find((candidate) => candidate.id === unitNumber);
  if (!unit) {
    throw new Error(`Commit unit ${unitNumber} does not exist`);
  }

  return unit;
}
