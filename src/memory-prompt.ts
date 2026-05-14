import type { HandoffState } from "./plan-state";
import { isHandoffEmpty } from "./plan-state";

export type MemoryEvictionMode = "priority" | "fifo";

export const DEFAULT_MEMORY_MAX_PROMPT_CHARS = 32000;

export type CompletedUnitMemory = {
  unitId: number;
  unitTitle: string;
  commit: string | null;
  handoff: HandoffState;
};

export type MemoryRenderOptions = {
  maxChars?: number;
  eviction?: MemoryEvictionMode;
};

export type MemoryEviction = {
  unitId: number;
  field: HandoffField | "unit";
  reason: "budget" | "fifo";
};

export type MemoryRenderResult = {
  text: string;
  totalChars: number;
  includedUnitIds: number[];
  evictions: MemoryEviction[];
};

export type HandoffField =
  | "summary"
  | "changedFiles"
  | "apiNotes"
  | "testNotes"
  | "riskNotes"
  | "followups";

const EVICTION_ORDER: HandoffField[] = [
  "testNotes",
  "summary",
  "followups",
  "changedFiles",
  "riskNotes",
  "apiNotes",
];

const FIELD_LABEL: Record<HandoffField, string> = {
  summary: "summary",
  changedFiles: "changed_files",
  apiNotes: "api_notes",
  testNotes: "test_notes",
  riskNotes: "risk_notes",
  followups: "followups",
};

type WorkingHandoff = {
  unitId: number;
  unitTitle: string;
  commit: string | null;
  pin: boolean;
  fields: Partial<Record<HandoffField, string | string[]>>;
};

export function renderCompletedHandoffs(
  units: CompletedUnitMemory[],
  options: MemoryRenderOptions = {},
): MemoryRenderResult {
  const maxChars = Math.max(0, Math.floor(options.maxChars ?? DEFAULT_MEMORY_MAX_PROMPT_CHARS));
  const eviction = options.eviction ?? "priority";

  const filtered = units.filter((unit) => !isHandoffEmpty(unit.handoff));
  const working: WorkingHandoff[] = filtered.map((entry) => ({
    unitId: entry.unitId,
    unitTitle: entry.unitTitle,
    commit: entry.commit,
    pin: entry.handoff.pin,
    fields: collectFields(entry.handoff),
  }));

  const evictions: MemoryEviction[] = [];
  let currentText = renderText(working);

  if (currentText.length <= maxChars) {
    return finalize(currentText, working, evictions);
  }

  if (eviction === "fifo") {
    while (working.length > 0 && currentText.length > maxChars) {
      const removed = working.shift();
      if (!removed) {
        break;
      }
      evictions.push({ unitId: removed.unitId, field: "unit", reason: "fifo" });
      currentText = renderText(working);
    }

    if (currentText.length > maxChars) {
      currentText = currentText.slice(0, maxChars);
    }

    return finalize(currentText, working, evictions);
  }

  for (const field of EVICTION_ORDER) {
    if (currentText.length <= maxChars) {
      break;
    }
    for (const entry of working) {
      if (entry.pin) {
        continue;
      }
      if (entry.fields[field] !== undefined) {
        delete entry.fields[field];
        evictions.push({ unitId: entry.unitId, field, reason: "budget" });
      }
    }
    currentText = renderText(working);
  }

  for (let cursor = working.length - 1; cursor >= 0; cursor -= 1) {
    const entry = working[cursor];
    if (!entry.pin && Object.keys(entry.fields).length === 0) {
      working.splice(cursor, 1);
      evictions.push({ unitId: entry.unitId, field: "unit", reason: "budget" });
    }
  }
  currentText = renderText(working);

  if (currentText.length > maxChars) {
    let cursor = working.length - 1;
    while (cursor >= 0 && currentText.length > maxChars) {
      const entry = working[cursor];
      if (!entry.pin) {
        working.splice(cursor, 1);
        evictions.push({ unitId: entry.unitId, field: "unit", reason: "budget" });
      }
      cursor -= 1;
    }
    currentText = renderText(working);
  }

  for (const field of EVICTION_ORDER) {
    if (currentText.length <= maxChars) {
      break;
    }
    for (const entry of working) {
      if (entry.fields[field] !== undefined) {
        delete entry.fields[field];
        evictions.push({ unitId: entry.unitId, field, reason: "budget" });
      }
    }
    currentText = renderText(working);
  }

  if (currentText.length > maxChars) {
    currentText = currentText.slice(0, maxChars);
  }

  return finalize(currentText, working, evictions);
}

export function renderPreviousAttemptRisks(handoff: HandoffState | null | undefined): string {
  if (!handoff) {
    return "";
  }
  const lines: string[] = [];
  if (handoff.riskNotes) {
    lines.push(`- risk_notes: ${handoff.riskNotes}`);
  }
  if (handoff.followups.length > 0) {
    lines.push("- followups:");
    for (const followup of handoff.followups) {
      lines.push(`  - ${followup}`);
    }
  }

  return lines.join("\n");
}

function collectFields(handoff: HandoffState): Partial<Record<HandoffField, string | string[]>> {
  const fields: Partial<Record<HandoffField, string | string[]>> = {};
  if (handoff.summary) fields.summary = handoff.summary;
  if (handoff.changedFiles.length > 0) fields.changedFiles = handoff.changedFiles.slice();
  if (handoff.apiNotes) fields.apiNotes = handoff.apiNotes;
  if (handoff.testNotes) fields.testNotes = handoff.testNotes;
  if (handoff.riskNotes) fields.riskNotes = handoff.riskNotes;
  if (handoff.followups.length > 0) fields.followups = handoff.followups.slice();

  return fields;
}

function renderText(entries: WorkingHandoff[]): string {
  if (entries.length === 0) {
    return "";
  }

  const blocks: string[] = [];
  for (const entry of entries) {
    const rendered = renderEntry(entry);
    if (rendered) {
      blocks.push(rendered);
    }
  }

  return blocks.join("\n\n");
}

function renderEntry(entry: WorkingHandoff): string {
  if (Object.keys(entry.fields).length === 0 && !entry.pin) {
    return "";
  }
  const header = entry.commit
    ? `## Unit ${entry.unitId}: ${entry.unitTitle} (commit ${entry.commit}${entry.pin ? ", pinned" : ""})`
    : `## Unit ${entry.unitId}: ${entry.unitTitle}${entry.pin ? " (pinned)" : ""}`;
  const lines: string[] = [header];
  for (const field of ["summary", "apiNotes", "riskNotes", "testNotes", "changedFiles", "followups"] as HandoffField[]) {
    const value = entry.fields[field];
    if (value === undefined) continue;
    if (typeof value === "string") {
      lines.push(`- ${FIELD_LABEL[field]}: ${value}`);
    } else if (Array.isArray(value) && value.length > 0) {
      lines.push(`- ${FIELD_LABEL[field]}:`);
      for (const item of value) {
        lines.push(`  - ${item}`);
      }
    }
  }
  return lines.join("\n");
}

function finalize(
  text: string,
  working: WorkingHandoff[],
  evictions: MemoryEviction[],
): MemoryRenderResult {
  return {
    text,
    totalChars: text.length,
    includedUnitIds: working.map((entry) => entry.unitId),
    evictions,
  };
}
