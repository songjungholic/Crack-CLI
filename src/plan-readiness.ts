import { completedCommitUnitNumbers, parseCommitUnits } from "./implementer";
import { loadPlanState } from "./plan-state";

export type PlanReadiness =
  | { ready: true }
  | { ready: false; reason: string };

export function checkPlanReady(planContent: string, logContent: string): PlanReadiness {
  const units = parseCommitUnits(planContent);
  if (units.length === 0) {
    return { ready: false, reason: "Plan has no commit units." };
  }

  const loaded = loadPlanState(planContent, logContent);
  if (loaded.hasFrontmatter) {
    const stateById = new Map(loaded.state.units.map((unit) => [unit.id, unit]));
    const remaining = units.filter((unit) => {
      const status = stateById.get(unit.number)?.status;
      return status !== "done" && status !== "skipped";
    });
    if (remaining.length > 0) {
      return {
        ready: false,
        reason: `Commit units not complete: ${remaining.map((unit) => unit.number).join(", ")}.`,
      };
    }

    return { ready: true };
  }

  const completed = completedCommitUnitNumbers(logContent);
  const remaining = units.filter((unit) => !completed.has(unit.number));
  if (remaining.length > 0) {
    return {
      ready: false,
      reason: `Commit units not complete: ${remaining.map((unit) => unit.number).join(", ")}.`,
    };
  }

  return { ready: true };
}

export function branchNameFromPlan(content: string): string | undefined {
  const match = content.match(/^Branch:\s*(.+)\s*$/m);
  return match?.[1]?.trim() || undefined;
}
