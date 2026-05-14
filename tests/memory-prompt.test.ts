import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_MEMORY_MAX_PROMPT_CHARS,
  renderCompletedHandoffs,
  renderPreviousAttemptRisks,
} from "../src/memory-prompt";
import type { CompletedUnitMemory } from "../src/memory-prompt";
import { emptyHandoff } from "../src/plan-state";
import type { HandoffState } from "../src/plan-state";

function makeUnit(
  unitId: number,
  unitTitle: string,
  commit: string | null,
  handoff: Partial<HandoffState>,
): CompletedUnitMemory {
  return {
    unitId,
    unitTitle,
    commit,
    handoff: { ...emptyHandoff(), ...handoff },
  };
}

test("DEFAULT_MEMORY_MAX_PROMPT_CHARS is set conservatively at 32000", () => {
  assert.equal(DEFAULT_MEMORY_MAX_PROMPT_CHARS, 32000);
});

test("renderCompletedHandoffs renders all fields under budget", () => {
  const units: CompletedUnitMemory[] = [
    makeUnit(1, "Add reader", "abc1234", {
      summary: "Added reader",
      changedFiles: ["src/reader.ts"],
      apiNotes: "parseFoo(input)",
      testNotes: "covered by tests/reader.test.ts",
      riskNotes: "watch null inputs",
      followups: ["wire CLI"],
    }),
  ];

  const result = renderCompletedHandoffs(units);
  assert.match(result.text, /Unit 1: Add reader/);
  assert.match(result.text, /summary: Added reader/);
  assert.match(result.text, /api_notes: parseFoo/);
  assert.match(result.text, /risk_notes: watch null inputs/);
  assert.match(result.text, /test_notes: covered by tests\/reader.test.ts/);
  assert.match(result.text, /changed_files:/);
  assert.match(result.text, /followups:/);
  assert.equal(result.evictions.length, 0);
});

test("renderCompletedHandoffs filters out empty handoffs", () => {
  const units: CompletedUnitMemory[] = [
    makeUnit(1, "Empty", null, {}),
    makeUnit(2, "Has summary", "abc", { summary: "kept" }),
  ];
  const result = renderCompletedHandoffs(units);
  assert.match(result.text, /Unit 2: Has summary/);
  assert.doesNotMatch(result.text, /Unit 1: Empty/);
});

test("renderCompletedHandoffs priority eviction drops test_notes first", () => {
  const units: CompletedUnitMemory[] = [
    makeUnit(1, "First", "aaa", {
      summary: "S".repeat(40),
      apiNotes: "A".repeat(40),
      riskNotes: "R".repeat(40),
      testNotes: "T".repeat(60),
      followups: ["F".repeat(20)],
    }),
  ];

  const result = renderCompletedHandoffs(units, { maxChars: 200 });
  assert.doesNotMatch(result.text, /test_notes/);
  assert.match(result.text, /api_notes/);
  assert.match(result.text, /risk_notes/);
  assert.ok(
    result.evictions.some((e) => e.unitId === 1 && e.field === "testNotes"),
    "test_notes should be evicted",
  );
});

test("renderCompletedHandoffs priority eviction preserves api_notes longest", () => {
  const units: CompletedUnitMemory[] = [
    makeUnit(1, "First", "aaa", {
      summary: "S".repeat(60),
      apiNotes: "API",
      riskNotes: "RISK",
      testNotes: "TEST",
      followups: ["F1", "F2"],
      changedFiles: ["src/a.ts", "src/b.ts"],
    }),
  ];

  const result = renderCompletedHandoffs(units, { maxChars: 100 });
  assert.match(result.text, /api_notes: API/);
  assert.doesNotMatch(result.text, /test_notes/);
});

test("renderCompletedHandoffs preserves pinned units when dropping unpinned ones", () => {
  const units: CompletedUnitMemory[] = [
    makeUnit(1, "Unpinned A", "aaa", {
      summary: "S".repeat(50),
      apiNotes: "A".repeat(50),
      riskNotes: "R".repeat(50),
      pin: false,
    }),
    makeUnit(2, "Pinned B", "bbb", {
      summary: "PIN_SUMMARY",
      apiNotes: "PIN_API",
      pin: true,
    }),
  ];

  const result = renderCompletedHandoffs(units, { maxChars: 220 });
  assert.match(result.text, /Unit 2: Pinned B/);
  assert.match(result.text, /api_notes: PIN_API/);
});

test("renderCompletedHandoffs drops unpinned units when budget cannot be met by field eviction", () => {
  const units: CompletedUnitMemory[] = [
    makeUnit(1, "Unpinned A", "aaa", { apiNotes: "A".repeat(500) }),
    makeUnit(2, "Pinned B", "bbb", { apiNotes: "B", pin: true }),
  ];

  const result = renderCompletedHandoffs(units, { maxChars: 200 });
  assert.match(result.text, /Unit 2: Pinned B/);
  assert.doesNotMatch(result.text, /Unit 1: Unpinned A/);
  assert.ok(result.evictions.some((e) => e.unitId === 1 && e.field === "unit"));
});

test("renderCompletedHandoffs fifo evicts oldest units first", () => {
  const units: CompletedUnitMemory[] = [
    makeUnit(1, "Oldest", "aaa", { summary: "first" }),
    makeUnit(2, "Newer", "bbb", { summary: "second" }),
    makeUnit(3, "Newest", "ccc", { summary: "third" }),
  ];
  const result = renderCompletedHandoffs(units, { maxChars: 80, eviction: "fifo" });
  assert.doesNotMatch(result.text, /Unit 1: Oldest/);
  assert.match(result.text, /Unit 3: Newest/);
});

test("renderPreviousAttemptRisks renders empty for null handoff", () => {
  assert.equal(renderPreviousAttemptRisks(null), "");
  assert.equal(renderPreviousAttemptRisks(undefined), "");
});

test("renderPreviousAttemptRisks renders risk_notes and followups", () => {
  const text = renderPreviousAttemptRisks({
    summary: "ignored",
    changedFiles: ["ignored.ts"],
    apiNotes: "ignored",
    testNotes: "ignored",
    riskNotes: "tests fail in module x",
    followups: ["check edge cases", "fix null pointer"],
    pin: false,
  });
  assert.match(text, /risk_notes: tests fail in module x/);
  assert.match(text, /- check edge cases/);
  assert.match(text, /- fix null pointer/);
});
