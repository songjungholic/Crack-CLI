import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { UnitLifecycleRunner } from "../src/lifecycle";
import { loadPlanState } from "../src/plan-state";
import { MarkdownState } from "../src/state";

test("UnitLifecycleRunner skips, retries, and marks units done", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await writePlan(state);
    const runner = new UnitLifecycleRunner(state);

    await runner.skipUnit({
      planPath: plan.plan,
      unitNumber: 1,
      reason: "Not needed",
      receivedAt: "2026-05-13 12:00",
    });
    await runner.retryUnit({
      planPath: plan.plan,
      unitNumber: 1,
      receivedAt: "2026-05-13 12:01",
    });
    await runner.markUnitDone({
      planPath: plan.plan,
      unitNumber: 2,
      commit: "abc123",
      receivedAt: "2026-05-13 12:02",
    });

    const loaded = loadPlanState(await readFile(plan.plan, "utf8"));
    assert.equal(loaded.state.units[0].status, "pending");
    assert.equal(loaded.state.units[1].status, "done");
    assert.equal(loaded.state.units[1].commit, "abc123");
    assert.match(await readFile(plan.log, "utf8"), /Manually marked commit unit 2 done/);
  });
});

test("rollback-unit records non-destructive rollback intent", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await writePlan(state);
    const runner = new UnitLifecycleRunner(state);

    const result = await runner.rollbackUnit({ planPath: plan.plan, unitNumber: 1 });

    assert.equal(result.action, "rollback");
    assert.match(result.message, /no commit hash/);
    assert.equal(loadPlanState(await readFile(plan.plan, "utf8")).state.units[0].status, "rolled_back");
  });
});

async function writePlan(state: MarkdownState) {
  const plan = await state.createPlan({
    branchName: "codex/demo",
    planTitle: "Demo",
    prompt: "Demo",
    reason: "test",
  });
  await writeFile(
    plan.plan,
    [
      "# Plan: Demo",
      "",
      "Branch: codex/demo",
      "",
      "### Commit 1: First",
      "### Commit 2: Second",
      "",
    ].join("\n"),
    "utf8",
  );
  return plan;
}

async function withRepo(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "crack-life-"));
  try {
    await mkdir(path.join(root, ".git"));
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
