export type RouterDecision =
  | {
      type: "router_existing_plan";
      planPath: string;
      reason: string;
      confidence?: number;
      warnings?: string[];
    }
  | {
      type: "router_new_plan";
      branchName?: string;
      planTitle?: string;
      reason: string;
      confidence?: number;
      warnings?: string[];
    }
  | {
      type: "router_pause_for_pr_review";
      reason: string;
      confidence?: number;
      warnings?: string[];
    };

export type PlannerResult = {
  type: "plan_written";
  path: string;
  summary?: string;
  warnings?: string[];
  confidence?: number;
};

import { normalizeHandoff } from "./plan-state";
import type { HandoffState } from "./plan-state";

export type CommitUnitReview =
  | {
      type: "commit_unit_ready";
      title: string;
      summary: string;
      filesChanged?: string[];
      handoff: HandoffState | null;
      warnings?: string[];
      confidence?: number;
    }
  | {
      type: "commit_unit_needs_work";
      reason: string;
      handoff: HandoffState | null;
      suggestedNextStep?: string;
      warnings?: string[];
      confidence?: number;
    };

export type MergeAgentResult =
  | {
      type: "merge_ready";
      summary: string;
      warnings?: string[];
      confidence?: number;
    }
  | {
      type: "merge_needs_work";
      reason: string;
      warnings?: string[];
      confidence?: number;
    };

export type AgentDecision = RouterDecision | PlannerResult | CommitUnitReview | MergeAgentResult;

export function parseJsonAgentObject(text: string): Record<string, unknown> | undefined {
  for (const candidate of jsonCandidates(text)) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try the next candidate.
    }
  }

  return undefined;
}

export function validateRouterDecision(value: Record<string, unknown>): RouterDecision | undefined {
  const type = stringValue(value.type);
  const reason = stringValue(value.reason) ?? "Router selected this route.";
  if (type === "router_existing_plan" || type === "existing_plan") {
    const planPath = stringValue(value.planPath) ?? stringValue(value.plan_path);
    return planPath ? { type: "router_existing_plan", planPath, reason, ...metadata(value) } : undefined;
  }
  if (type === "router_new_plan" || type === "new_plan") {
    return {
      type: "router_new_plan",
      branchName: stringValue(value.branchName) ?? stringValue(value.branch_name),
      planTitle: stringValue(value.planTitle) ?? stringValue(value.plan_title),
      reason,
      ...metadata(value),
    };
  }
  if (type === "router_pause_for_pr_review" || type === "pause_for_pr_review") {
    return { type: "router_pause_for_pr_review", reason, ...metadata(value) };
  }

  return undefined;
}

export function validatePlannerResult(value: Record<string, unknown>): PlannerResult | undefined {
  const type = stringValue(value.type);
  if (type !== "plan_written") {
    return undefined;
  }

  const resultPath = stringValue(value.path);
  return resultPath
    ? { type, path: resultPath, summary: stringValue(value.summary), ...metadata(value) }
    : undefined;
}

export function validateCommitUnitReview(value: Record<string, unknown>): CommitUnitReview | undefined {
  const type = stringValue(value.type);
  if (type === "commit_unit_ready") {
    const summary = stringValue(value.summary) ?? "Ready to commit.";
    const handoff = extractHandoff(value, { fallbackSummary: summary });
    return {
      type,
      title: stringValue(value.title) ?? "Commit unit ready",
      summary,
      filesChanged: stringArrayValue(value.filesChanged) ?? stringArrayValue(value.files_changed),
      handoff,
      ...metadata(value),
    };
  }
  if (type === "commit_unit_needs_work") {
    const handoff = extractHandoff(value, {});
    return {
      type,
      reason: stringValue(value.reason) ?? "Implementer requested more work.",
      handoff,
      suggestedNextStep: stringValue(value.suggestedNextStep) ?? stringValue(value.suggested_next_step),
      ...metadata(value),
    };
  }

  return undefined;
}

function extractHandoff(
  value: Record<string, unknown>,
  options: { fallbackSummary?: string },
): HandoffState | null {
  const raw = value.handoff;
  if (raw !== undefined && raw !== null) {
    const parsed = normalizeHandoff(raw);
    if (parsed) {
      return parsed;
    }
  }

  if (options.fallbackSummary) {
    const fallback = normalizeHandoff({ summary: options.fallbackSummary });
    if (fallback) {
      return fallback;
    }
  }

  return null;
}

export function validateMergeAgentResult(value: Record<string, unknown>): MergeAgentResult | undefined {
  const type = stringValue(value.type);
  if (type === "merge_ready") {
    return {
      type,
      summary: stringValue(value.summary) ?? "Merge conflicts resolved.",
      ...metadata(value),
    };
  }
  if (type === "merge_needs_work") {
    return {
      type,
      reason: stringValue(value.reason) ?? "Merge agent requested more work.",
      ...metadata(value),
    };
  }

  return undefined;
}

export function buildAgentRepairPrompt(options: {
  expectedType: string;
  invalidOutput: string;
  error: string;
}): string {
  return [
    "Your previous final answer did not match the required Crack CLI agent protocol.",
    `Expected result: ${options.expectedType}.`,
    `Validation error: ${options.error}`,
    "",
    "Return only one valid JSON object. Do not include Markdown or explanation.",
    "",
    "Previous output:",
    "```text",
    options.invalidOutput.trim(),
    "```",
  ].join("\n");
}

function jsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    candidates.push(match[1].trim());
  }

  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    candidates.push(trimmed);
  }

  const lastObject = extractLastJsonObject(trimmed);
  if (lastObject) {
    candidates.push(lastObject);
  }

  return [...new Set(candidates)];
}

function extractLastJsonObject(text: string): string | undefined {
  let depth = 0;
  let end = -1;
  let inString = false;
  let escaped = false;

  for (let index = text.length - 1; index >= 0; index -= 1) {
    const character = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === "\"") {
        inString = false;
      }
      continue;
    }

    if (character === "\"") {
      inString = true;
      continue;
    }
    if (character === "}") {
      if (end < 0) {
        end = index;
      }
      depth += 1;
      continue;
    }
    if (character === "{") {
      depth -= 1;
      if (depth === 0 && end >= 0) {
        return text.slice(index, end + 1);
      }
    }
  }

  return undefined;
}

function metadata(value: Record<string, unknown>): {
  warnings?: string[];
  confidence?: number;
} {
  return {
    warnings: stringArrayValue(value.warnings),
    confidence: numberValue(value.confidence),
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringArrayValue(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.map((entry) => String(entry).trim()).filter(Boolean) : undefined;
}
