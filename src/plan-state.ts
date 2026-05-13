import { readFile, writeFile } from "node:fs/promises";

import { parseFrontmatter, writeFrontmatter } from "./frontmatter";

export type PlanStatus =
  | "pending"
  | "running"
  | "needs_work"
  | "ready_for_pr"
  | "reviewing"
  | "merged"
  | "closed";

export type CommitUnitStatus =
  | "pending"
  | "running"
  | "needs_work"
  | "done"
  | "skipped"
  | "rolled_back";

export type CommitUnitState = {
  id: number;
  title: string;
  status: CommitUnitStatus;
  commit?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  reason?: string | null;
};

export type PlanState = {
  schemaVersion: number;
  id: string;
  title: string;
  branch: string;
  status: PlanStatus;
  createdAt: string;
  updatedAt: string;
  units: CommitUnitState[];
};

export type LoadedPlanState = {
  state: PlanState;
  body: string;
  hasFrontmatter: boolean;
  source: "frontmatter" | "legacy";
  warning?: string;
};

export function createPlanState(options: {
  id: string;
  title: string;
  branch: string;
  createdAt: string;
  units?: CommitUnitState[];
}): PlanState {
  return {
    schemaVersion: 1,
    id: options.id,
    title: options.title,
    branch: options.branch,
    status: "pending",
    createdAt: options.createdAt,
    updatedAt: options.createdAt,
    units: options.units ?? [],
  };
}

export async function readPlanState(planPath: string, logContent = ""): Promise<LoadedPlanState> {
  return loadPlanState(await readFile(planPath, "utf8"), logContent);
}

export function loadPlanState(content: string, logContent = ""): LoadedPlanState {
  try {
    const document = parseFrontmatter(content);
    if (document.hasFrontmatter) {
      return {
        state: normalizePlanState(document.data, document.body, logContent),
        body: document.body,
        hasFrontmatter: true,
        source: "frontmatter",
      };
    }
  } catch (error) {
    return {
      state: legacyPlanState(content, logContent),
      body: content,
      hasFrontmatter: false,
      source: "legacy",
      warning: error instanceof Error ? error.message : String(error),
    };
  }

  return {
    state: legacyPlanState(content, logContent),
    body: content,
    hasFrontmatter: false,
    source: "legacy",
  };
}

export async function writePlanState(planPath: string, state: PlanState, body: string): Promise<void> {
  await writeFile(planPath, writePlanStateContent(state, body), "utf8");
}

export function writePlanStateContent(state: PlanState, body: string): string {
  return writeFrontmatter(planStateToFrontmatter(state), body);
}

export function markUnitStatus(
  state: PlanState,
  unitId: number,
  status: CommitUnitStatus,
  options: {
    commit?: string | null;
    reason?: string | null;
    now?: string;
  } = {},
): PlanState {
  const now = options.now ?? new Date().toISOString();
  const clearsCompletion = status === "pending" || status === "running" || status === "needs_work";
  const units = state.units.map((unit) => {
    if (unit.id !== unitId) {
      return unit;
    }

    return {
      ...unit,
      status,
      commit: options.commit !== undefined ? options.commit : clearsCompletion ? null : unit.commit ?? null,
      reason: options.reason !== undefined ? options.reason : unit.reason ?? null,
      startedAt: status === "running" ? now : status === "pending" ? null : unit.startedAt ?? null,
      completedAt: ["done", "skipped", "rolled_back"].includes(status)
        ? now
        : clearsCompletion ? null : unit.completedAt ?? null,
    };
  });

  return {
    ...state,
    status: planStatusForUnits(units),
    updatedAt: now,
    units,
  };
}

export function nextPendingUnit(state: PlanState): CommitUnitState | undefined {
  return state.units.find((unit) => unit.status === "pending" || unit.status === "needs_work");
}

export function legacyPlanState(content: string, logContent = ""): PlanState {
  const title = content.match(/^#\s+Plan:\s*(.+)\s*$/m)?.[1]?.trim() ?? "Untitled Plan";
  const branch = content.match(/^Branch:\s*(.+)\s*$/m)?.[1]?.trim() ?? "";
  const completed = completedCommitUnitNumbers(logContent);
  const units = parseLegacyCommitUnits(content).map((unit) => ({
    id: unit.id,
    title: unit.title,
    status: completed.has(unit.id) ? "done" as const : "pending" as const,
    commit: null,
    startedAt: null,
    completedAt: null,
    reason: null,
  }));

  return {
    schemaVersion: 1,
    id: planIdFromBranch(branch || title),
    title,
    branch,
    status: planStatusForUnits(units),
    createdAt: "",
    updatedAt: "",
    units,
  };
}

export function planStateToFrontmatter(state: PlanState): Record<string, unknown> {
  return {
    schema_version: state.schemaVersion,
    id: state.id,
    title: state.title,
    branch: state.branch,
    status: state.status,
    created_at: state.createdAt,
    updated_at: state.updatedAt,
    units: state.units.map((unit) => ({
      id: unit.id,
      title: unit.title,
      status: unit.status,
      commit: unit.commit ?? null,
      started_at: unit.startedAt ?? null,
      completed_at: unit.completedAt ?? null,
      reason: unit.reason ?? null,
    })),
  };
}

function normalizePlanState(data: Record<string, unknown>, body: string, logContent: string): PlanState {
  const legacy = legacyPlanState(body, logContent);
  const units = arrayValue(data.units)
    .map(normalizeUnit)
    .filter((unit): unit is CommitUnitState => unit !== null);
  const normalizedUnits = units.length > 0 ? units : legacy.units;

  return {
    schemaVersion: numberValue(data.schema_version) ?? numberValue(data.schemaVersion) ?? 1,
    id: stringValue(data.id) ?? legacy.id,
    title: stringValue(data.title) ?? legacy.title,
    branch: stringValue(data.branch) ?? legacy.branch,
    status: parsePlanStatus(stringValue(data.status)) ?? planStatusForUnits(normalizedUnits),
    createdAt: stringValue(data.created_at) ?? stringValue(data.createdAt) ?? "",
    updatedAt: stringValue(data.updated_at) ?? stringValue(data.updatedAt) ?? "",
    units: normalizedUnits,
  };
}

function normalizeUnit(value: unknown): CommitUnitState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const record = value as Record<string, unknown>;
  const id = numberValue(record.id);
  if (id === undefined) {
    return null;
  }

  return {
    id,
    title: stringValue(record.title) ?? `Commit unit ${id}`,
    status: parseCommitUnitStatus(stringValue(record.status)) ?? "pending",
    commit: stringValue(record.commit) ?? null,
    startedAt: stringValue(record.started_at) ?? stringValue(record.startedAt) ?? null,
    completedAt: stringValue(record.completed_at) ?? stringValue(record.completedAt) ?? null,
    reason: stringValue(record.reason) ?? null,
  };
}

function parseLegacyCommitUnits(content: string): Array<{ id: number; title: string }> {
  const units: Array<{ id: number; title: string }> = [];
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^###\s+Commit\s+(\d+)\s*:?\s*(.*?)\s*$/i);
    if (match) {
      const id = Number.parseInt(match[1], 10);
      units.push({ id, title: match[2]?.trim() || `Commit unit ${id}` });
    }
  }

  return units;
}

function completedCommitUnitNumbers(logContent: string): Set<number> {
  const completed = new Set<number>();
  for (const match of logContent.matchAll(/Completed commit unit\s+(\d+)\b/gi)) {
    completed.add(Number.parseInt(match[1], 10));
  }

  return completed;
}

function planStatusForUnits(units: CommitUnitState[]): PlanStatus {
  if (units.some((unit) => unit.status === "needs_work")) {
    return "needs_work";
  }
  if (units.length > 0 && units.every((unit) => unit.status === "done" || unit.status === "skipped")) {
    return "ready_for_pr";
  }
  if (units.some((unit) => unit.status === "running" || unit.status === "done" || unit.status === "skipped")) {
    return "running";
  }

  return "pending";
}

function planIdFromBranch(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .toLowerCase();

  return cleaned || "plan";
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && value !== "null" ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parsePlanStatus(value: string | undefined): PlanStatus | undefined {
  return parseStatus(value, ["pending", "running", "needs_work", "ready_for_pr", "reviewing", "merged", "closed"]);
}

function parseCommitUnitStatus(value: string | undefined): CommitUnitStatus | undefined {
  return parseStatus(value, ["pending", "running", "needs_work", "done", "skipped", "rolled_back"]);
}

function parseStatus<T extends string>(value: string | undefined, allowed: readonly T[]): T | undefined {
  return value && allowed.includes(value as T) ? value as T : undefined;
}
