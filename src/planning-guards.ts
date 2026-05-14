import { parseCommitUnits } from "./implementer";

export type PlanningPolicy = {
  maxUnitBodyChars: number;
  maxUnits: number;
  warnOnly: boolean;
};

export type PlanningIssueCode = "too_many_units" | "oversized_unit";

export type PlanningIssue = {
  code: PlanningIssueCode;
  unitNumber: number | null;
  unitTitle: string | null;
  message: string;
  suggestedAction: string;
};

export function collectPlanningIssues(planContent: string, policy: PlanningPolicy): PlanningIssue[] {
  const units = parseCommitUnits(planContent);
  const issues: PlanningIssue[] = [];

  if (policy.maxUnits > 0 && units.length > policy.maxUnits) {
    issues.push({
      code: "too_many_units",
      unitNumber: null,
      unitTitle: null,
      message: `Plan has ${units.length} commit units (max ${policy.maxUnits}).`,
      suggestedAction: "Replan into fewer, larger units or raise planning.max_units in .crack/config.yaml.",
    });
  }

  if (policy.maxUnitBodyChars > 0) {
    for (const unit of units) {
      if (unit.content.length <= policy.maxUnitBodyChars) {
        continue;
      }
      issues.push({
        code: "oversized_unit",
        unitNumber: unit.number,
        unitTitle: unit.title,
        message: `Commit unit ${unit.number} ("${unit.title}") is ${unit.content.length} chars (max ${policy.maxUnitBodyChars}).`,
        suggestedAction:
          "Split this unit or shorten the unit body so a fresh Codex session can implement it reliably.",
      });
    }
  }

  return issues;
}

export function assertPlanWithinPlanningLimits(planContent: string, policy: PlanningPolicy): void {
  if (policy.warnOnly) {
    return;
  }

  const issues = collectPlanningIssues(planContent, policy);
  if (issues.length === 0) {
    return;
  }

  throw new Error(`Planning guard failed: ${issues.map((issue) => issue.message).join(" ")}`);
}
