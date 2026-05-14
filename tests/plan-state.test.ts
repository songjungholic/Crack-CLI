import { test } from "node:test";
import assert from "node:assert/strict";

import { parseFrontmatter, writeFrontmatter } from "../src/frontmatter";
import {
  CURRENT_PLAN_SCHEMA_VERSION,
  createPlanState,
  loadPlanState,
  markUnitStatus,
  normalizeHandoff,
  writePlanStateContent,
} from "../src/plan-state";
import type { HandoffState } from "../src/plan-state";

test("frontmatter parser reads YAML subset and preserves body", () => {
  const parsed = parseFrontmatter(
    [
      "---",
      "schema_version: 1",
      "id: demo",
      "units:",
      "  - id: 1",
      "    title: Build",
      "    status: pending",
      "---",
      "# Plan: Demo",
      "",
    ].join("\n"),
  );

  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.data.id, "demo");
  assert.match(parsed.body, /^# Plan: Demo/);
});

test("loadPlanState falls back to legacy headings and log completion", () => {
  const loaded = loadPlanState(
    [
      "# Plan: Legacy",
      "",
      "Branch: codex/legacy",
      "",
      "### Commit 1: First",
      "### Commit 2: Second",
    ].join("\n"),
    "- Completed commit unit 1.\n",
  );

  assert.equal(loaded.source, "legacy");
  assert.equal(loaded.state.branch, "codex/legacy");
  assert.deepEqual(loaded.state.units.map((unit) => [unit.id, unit.status]), [[1, "done"], [2, "pending"]]);
});

test("markUnitStatus updates deterministic plan frontmatter", () => {
  const loaded = loadPlanState([
    "# Plan: Demo",
    "",
    "Branch: codex/demo",
    "",
    "### Commit 1: Build",
  ].join("\n"));
  const next = markUnitStatus(loaded.state, 1, "done", {
    commit: "abc123",
    now: "2026-05-13 12:00",
  });
  const content = writePlanStateContent(next, loaded.body);
  const reparsed = loadPlanState(content);

  assert.equal(reparsed.state.units[0].status, "done");
  assert.equal(reparsed.state.units[0].commit, "abc123");
  assert.equal(writeFrontmatter({ id: "demo" }, "# Body\n"), "---\nid: demo\n---\n# Body\n");
});

test("createPlanState uses schema version 2 and default handoff null", () => {
  const state = createPlanState({
    id: "demo",
    title: "Demo",
    branch: "codex/demo",
    createdAt: "2026-05-13T12:00:00Z",
    units: [{
      id: 1,
      title: "Build",
      status: "pending",
      commit: null,
      startedAt: null,
      completedAt: null,
      reason: null,
      attempt: 0,
      handoff: null,
    }],
  });

  assert.equal(state.schemaVersion, CURRENT_PLAN_SCHEMA_VERSION);
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.units[0].attempt, 0);
  assert.equal(state.units[0].handoff, null);
});

test("handoff roundtrip survives JSON-string YAML serialization", () => {
  const handoff: HandoffState = {
    summary: "Added X API",
    changedFiles: ["src/x.ts", "src/y.ts"],
    apiNotes: "exports parseX(input: string)",
    testNotes: "covered by tests/x.test.ts",
    riskNotes: 'handle "quotes" and \\backslashes carefully',
    followups: ["wire CLI", "document API"],
    pin: true,
  };
  const loaded = loadPlanState([
    "# Plan: Demo",
    "",
    "Branch: codex/demo",
    "",
    "### Commit 1: Build",
  ].join("\n"));
  const next = markUnitStatus(loaded.state, 1, "done", {
    commit: "abc1234",
    handoff,
    now: "2026-05-13T12:00:00Z",
  });
  const content = writePlanStateContent(next, loaded.body);
  const reparsed = loadPlanState(content);

  assert.deepEqual(reparsed.state.units[0].handoff, handoff);
});

test("legacy v1 plans default attempt=0 handoff=null", () => {
  const loaded = loadPlanState([
    "---",
    "schema_version: 1",
    "id: legacy",
    "title: Legacy",
    "branch: codex/legacy",
    "status: pending",
    "created_at: \"2026-01-01T00:00:00.000Z\"",
    "updated_at: \"2026-01-01T00:00:00.000Z\"",
    "units:",
    "  - id: 1",
    "    title: Build",
    "    status: pending",
    "    commit: null",
    "    started_at: null",
    "    completed_at: null",
    "    reason: null",
    "---",
    "# Plan: Legacy",
    "",
    "Branch: codex/legacy",
    "",
    "### Commit 1: Build",
  ].join("\n"));

  assert.equal(loaded.state.schemaVersion, 1);
  assert.equal(loaded.state.units[0].attempt, 0);
  assert.equal(loaded.state.units[0].handoff, null);
});

test("markUnitStatus done with handoff stores changed_files and other fields", () => {
  const loaded = loadPlanState([
    "# Plan: Demo",
    "",
    "Branch: codex/demo",
    "",
    "### Commit 1: Build",
  ].join("\n"));
  const handoff: HandoffState = {
    summary: "wired the reader",
    changedFiles: ["src/reader.ts"],
    apiNotes: "added parseFoo",
    testNotes: "no new tests",
    riskNotes: "",
    followups: ["wire CLI later"],
    pin: false,
  };
  const next = markUnitStatus(loaded.state, 1, "done", {
    commit: "abc1234",
    handoff,
    now: "2026-05-13T12:00:00Z",
  });
  assert.equal(next.units[0].status, "done");
  assert.deepEqual(next.units[0].handoff, handoff);
});

test("markUnitStatus needs_work preserves only risk_notes and followups and increments attempt", () => {
  const loaded = loadPlanState([
    "# Plan: Demo",
    "",
    "Branch: codex/demo",
    "",
    "### Commit 1: Build",
  ].join("\n"));
  const handoff: HandoffState = {
    summary: "did stuff",
    changedFiles: ["src/x.ts"],
    apiNotes: "important note",
    testNotes: "tests added",
    riskNotes: "could regress baz",
    followups: ["follow up A"],
    pin: true,
  };
  const next = markUnitStatus(loaded.state, 1, "needs_work", {
    reason: "Tests fail",
    handoff,
  });

  assert.equal(next.units[0].status, "needs_work");
  assert.equal(next.units[0].attempt, 1);
  const persisted = next.units[0].handoff;
  assert.ok(persisted);
  if (persisted) {
    assert.equal(persisted.summary, "");
    assert.deepEqual(persisted.changedFiles, []);
    assert.equal(persisted.apiNotes, "");
    assert.equal(persisted.testNotes, "");
    assert.equal(persisted.riskNotes, "could regress baz");
    assert.deepEqual(persisted.followups, ["follow up A"]);
    assert.equal(persisted.pin, true);
  }
});

test("markUnitStatus done resets attempt after previous needs_work", () => {
  const loaded = loadPlanState([
    "# Plan: Demo",
    "",
    "Branch: codex/demo",
    "",
    "### Commit 1: Build",
  ].join("\n"));
  const needsWork = markUnitStatus(loaded.state, 1, "needs_work", {
    reason: "Tests fail",
    handoff: {
      summary: "",
      changedFiles: [],
      apiNotes: "",
      testNotes: "",
      riskNotes: "edge case failed",
      followups: [],
      pin: false,
    },
  });
  const done = markUnitStatus(needsWork, 1, "done", {
    commit: "abc1234",
    handoff: {
      summary: "fixed edge case",
      changedFiles: ["src/x.ts"],
      apiNotes: "",
      testNotes: "",
      riskNotes: "",
      followups: [],
      pin: false,
    },
  });

  assert.equal(done.units[0].status, "done");
  assert.equal(done.units[0].attempt, 0);
});

test("markUnitStatus skipped stores summary handoff derived from reason when no handoff provided", () => {
  const loaded = loadPlanState([
    "# Plan: Demo",
    "",
    "Branch: codex/demo",
    "",
    "### Commit 1: Build",
  ].join("\n"));
  const next = markUnitStatus(loaded.state, 1, "skipped", {
    reason: "Already implemented elsewhere",
    now: "2026-05-13T12:00:00Z",
  });

  assert.equal(next.units[0].status, "skipped");
  assert.equal(next.units[0].handoff?.summary, "Already implemented elsewhere");
  assert.deepEqual(next.units[0].handoff?.followups, []);
});

test("markUnitStatus rolled_back appends rolled-back reason to risk_notes", () => {
  const loaded = loadPlanState([
    "# Plan: Demo",
    "",
    "Branch: codex/demo",
    "",
    "### Commit 1: Build",
  ].join("\n"));
  const previousHandoff: HandoffState = {
    summary: "done",
    changedFiles: ["src/x.ts"],
    apiNotes: "",
    testNotes: "",
    riskNotes: "watch this area",
    followups: [],
    pin: false,
  };
  const withDone = markUnitStatus(loaded.state, 1, "done", {
    commit: "abc1234",
    handoff: previousHandoff,
  });
  const rolledBack = markUnitStatus(withDone, 1, "rolled_back", {
    reason: "regression in module Z",
  });

  assert.equal(rolledBack.units[0].status, "rolled_back");
  assert.match(rolledBack.units[0].handoff?.riskNotes ?? "", /watch this area/);
  assert.match(rolledBack.units[0].handoff?.riskNotes ?? "", /Rolled back: regression in module Z/);
});

test("markUnitStatus retry from needs_work back to pending preserves handoff", () => {
  const loaded = loadPlanState([
    "# Plan: Demo",
    "",
    "Branch: codex/demo",
    "",
    "### Commit 1: Build",
  ].join("\n"));
  const failure: HandoffState = {
    summary: "",
    changedFiles: [],
    apiNotes: "",
    testNotes: "",
    riskNotes: "be careful with edge cases",
    followups: [],
    pin: false,
  };
  const needsWork = markUnitStatus(loaded.state, 1, "needs_work", {
    reason: "tests fail",
    handoff: failure,
  });
  const retried = markUnitStatus(needsWork, 1, "pending", {
    reason: "Retry requested from needs_work.",
  });

  assert.equal(retried.units[0].status, "pending");
  assert.equal(retried.units[0].attempt, 1);
  assert.equal(retried.units[0].handoff?.riskNotes, "be careful with edge cases");
});

test("normalizeHandoff coerces snake_case, missing fields, and rejects empty", () => {
  assert.equal(normalizeHandoff(null), null);
  assert.equal(normalizeHandoff({}), null);
  assert.equal(normalizeHandoff({ summary: "" }), null);
  assert.deepEqual(normalizeHandoff({ summary: "ok", changed_files: ["src/a.ts"] }), {
    summary: "ok",
    changedFiles: ["src/a.ts"],
    apiNotes: "",
    testNotes: "",
    riskNotes: "",
    followups: [],
    pin: false,
  });
  assert.deepEqual(normalizeHandoff({ api_notes: "note", followups: "single" }), {
    summary: "",
    changedFiles: [],
    apiNotes: "note",
    testNotes: "",
    riskNotes: "",
    followups: ["single"],
    pin: false,
  });
});

test("malformed handoff in frontmatter does not crash load", () => {
  const content = [
    "---",
    "schema_version: 2",
    "id: demo",
    "title: Demo",
    "branch: codex/demo",
    "status: pending",
    "created_at: \"\"",
    "updated_at: \"\"",
    "units:",
    "  - id: 1",
    "    title: Build",
    "    status: pending",
    "    commit: null",
    "    started_at: null",
    "    completed_at: null",
    "    reason: null",
    "    attempt: 0",
    "    handoff: \"not valid json\"",
    "---",
    "# Plan: Demo",
    "",
    "Branch: codex/demo",
    "",
    "### Commit 1: Build",
  ].join("\n");

  const loaded = loadPlanState(content);
  assert.equal(loaded.state.units[0].handoff, null);
});
