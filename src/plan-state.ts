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

export type HandoffState = {
  summary: string;
  changedFiles: string[];
  apiNotes: string;
  testNotes: string;
  riskNotes: string;
  followups: string[];
  pin: boolean;
};

export type CommitUnitState = {
  id: number;
  title: string;
  status: CommitUnitStatus;
  commit?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  reason?: string | null;
  attempt: number;
  handoff: HandoffState | null;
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

export const CURRENT_PLAN_SCHEMA_VERSION = 2;

export function emptyHandoff(): HandoffState {
  return {
    summary: "",
    changedFiles: [],
    apiNotes: "",
    testNotes: "",
    riskNotes: "",
    followups: [],
    pin: false,
  };
}

export function isHandoffEmpty(handoff: HandoffState | null | undefined): boolean {
  if (!handoff) {
    return true;
  }

  return (
    !handoff.summary
    && handoff.changedFiles.length === 0
    && !handoff.apiNotes
    && !handoff.testNotes
    && !handoff.riskNotes
    && handoff.followups.length === 0
    && !handoff.pin
  );
}

export function normalizeHandoff(value: unknown): HandoffState | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const record = value as Record<string, unknown>;
  const next: HandoffState = {
    summary: handoffStringValue(record, "summary"),
    changedFiles: handoffStringArrayValue(record, "changed_files", "changedFiles"),
    apiNotes: handoffStringValue(record, "api_notes", "apiNotes"),
    testNotes: handoffStringValue(record, "test_notes", "testNotes"),
    riskNotes: handoffStringValue(record, "risk_notes", "riskNotes"),
    followups: handoffStringArrayValue(record, "followups"),
    pin: handoffBooleanValue(record, "pin"),
  };

  return isHandoffEmpty(next) ? null : next;
}

function handoffStringValue(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") {
      return value.trim();
    }
  }

  return "";
}

function handoffStringArrayValue(record: Record<string, unknown>, ...keys: string[]): string[] {
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      return value
        .map((entry) => (typeof entry === "string" ? entry.trim() : String(entry).trim()))
        .filter((entry) => entry.length > 0);
    }
    if (typeof value === "string" && value.trim()) {
      return [value.trim()];
    }
  }

  return [];
}

function handoffBooleanValue(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  return value === true;
}

export function handoffToJson(handoff: HandoffState): Record<string, unknown> {
  const json: Record<string, unknown> = {};
  if (handoff.summary) json.summary = handoff.summary;
  if (handoff.changedFiles.length > 0) json.changed_files = handoff.changedFiles;
  if (handoff.apiNotes) json.api_notes = handoff.apiNotes;
  if (handoff.testNotes) json.test_notes = handoff.testNotes;
  if (handoff.riskNotes) json.risk_notes = handoff.riskNotes;
  if (handoff.followups.length > 0) json.followups = handoff.followups;
  if (handoff.pin) json.pin = true;

  return json;
}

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
    schemaVersion: CURRENT_PLAN_SCHEMA_VERSION,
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
    handoff?: HandoffState | null;
  } = {},
): PlanState {
  const now = options.now ?? new Date().toISOString();
  const clearsCompletion = status === "pending" || status === "running" || status === "needs_work";
  const units = state.units.map((unit) => {
    if (unit.id !== unitId) {
      return unit;
    }

    const base: CommitUnitState = {
      ...unit,
      status,
      commit: options.commit !== undefined ? options.commit : clearsCompletion ? null : unit.commit ?? null,
      reason: options.reason !== undefined ? options.reason : unit.reason ?? null,
      startedAt: status === "running" ? now : status === "pending" ? null : unit.startedAt ?? null,
      completedAt: ["done", "skipped", "rolled_back"].includes(status)
        ? now
        : clearsCompletion ? null : unit.completedAt ?? null,
      attempt: unit.attempt ?? 0,
      handoff: unit.handoff ?? null,
    };

    return applyHandoffTransition(base, status, options, unit);
  });

  return {
    ...state,
    status: planStatusForUnits(units),
    updatedAt: now,
    units,
  };
}

function applyHandoffTransition(
  baseUnit: CommitUnitState,
  target: CommitUnitStatus,
  options: { handoff?: HandoffState | null; reason?: string | null },
  previous: CommitUnitState,
): CommitUnitState {
  if (target === "done") {
    const handoff = options.handoff !== undefined ? options.handoff : previous.handoff ?? null;
    return { ...baseUnit, attempt: 0, handoff };
  }

  if (target === "skipped") {
    if (options.handoff) {
      const trimmed: HandoffState = {
        ...options.handoff,
        apiNotes: "",
        testNotes: "",
        riskNotes: "",
        followups: [],
      };
      return { ...baseUnit, handoff: isHandoffEmpty(trimmed) ? null : trimmed };
    }
    if (options.reason) {
      return { ...baseUnit, handoff: { ...emptyHandoff(), summary: options.reason } };
    }
    return { ...baseUnit, handoff: previous.handoff ?? null };
  }

  if (target === "needs_work") {
    const source = options.handoff ?? previous.handoff;
    let next: HandoffState | null = null;
    if (source) {
      const preserved: HandoffState = {
        summary: "",
        changedFiles: [],
        apiNotes: "",
        testNotes: "",
        riskNotes: source.riskNotes,
        followups: source.followups,
        pin: source.pin,
      };
      next = isHandoffEmpty(preserved) ? null : preserved;
    }

    return {
      ...baseUnit,
      attempt: (previous.attempt ?? 0) + 1,
      handoff: next,
    };
  }

  if (target === "rolled_back") {
    const note = options.reason ?? "Rollback requested";
    const existing = previous.handoff ?? emptyHandoff();
    const appended = existing.riskNotes
      ? `${existing.riskNotes}\nRolled back: ${note}`
      : `Rolled back: ${note}`;
    return { ...baseUnit, handoff: { ...existing, riskNotes: appended } };
  }

  return {
    ...baseUnit,
    handoff: options.handoff !== undefined ? options.handoff : previous.handoff ?? null,
  };
}

export function nextPendingUnit(state: PlanState): CommitUnitState | undefined {
  return state.units.find((unit) => unit.status === "pending" || unit.status === "needs_work");
}

export function legacyPlanState(content: string, logContent = ""): PlanState {
  const title = content.match(/^#\s+Plan:\s*(.+)\s*$/m)?.[1]?.trim() ?? "Untitled Plan";
  const branch = content.match(/^Branch:\s*(.+)\s*$/m)?.[1]?.trim() ?? "";
  const completed = completedCommitUnitNumbers(logContent);
  const units: CommitUnitState[] = parseLegacyCommitUnits(content).map((unit) => ({
    id: unit.id,
    title: unit.title,
    status: completed.has(unit.id) ? "done" : "pending",
    commit: null,
    startedAt: null,
    completedAt: null,
    reason: null,
    attempt: 0,
    handoff: null,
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
      attempt: unit.attempt ?? 0,
      handoff: unit.handoff ? JSON.stringify(handoffToJson(unit.handoff)) : null,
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
    attempt: numberValue(record.attempt) ?? 0,
    handoff: parseHandoffField(record.handoff),
  };
}

function parseHandoffField(value: unknown): HandoffState | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    if (!value.trim()) {
      return null;
    }
    try {
      return normalizeHandoff(JSON.parse(value));
    } catch {
      return null;
    }
  }
  if (typeof value === "object") {
    return normalizeHandoff(value);
  }
  return null;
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
