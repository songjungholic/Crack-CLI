import { test } from "node:test";
import assert from "node:assert/strict";

import { parseFrontmatter, writeFrontmatter } from "../src/frontmatter";
import { loadPlanState, markUnitStatus, writePlanStateContent } from "../src/plan-state";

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
