import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { LockManager } from "../src/locks";
import { MarkdownState } from "../src/state";

test("LockManager reads legacy and per-plan PR locks", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await state.createPlan({
      branchName: "codex/demo",
      planTitle: "Demo",
      prompt: "Demo",
      reason: "test",
    });
    await state.setPrLock({
      branchName: "codex/legacy",
      prUrl: "https://github.com/example/repo/pull/1",
      reason: "legacy",
    });
    const locks = new LockManager(state);
    const perPlanPath = await locks.setPrLock({
      mode: "per-plan",
      planPath: plan.plan,
      branchName: "codex/demo",
      prUrl: "https://github.com/example/repo/pull/2",
      reason: "per plan",
    });

    const active = await locks.readActiveLocks();
    assert.equal(active.length, 2);
    assert.equal(active.some((lock) => lock.legacy), true);
    assert.equal(active.some((lock) => lock.path === perPlanPath), true);
    assert.equal(await locks.hasBlockingLock("conservative", 10), true);
    assert.equal(await locks.hasBlockingLock("per-plan", 2), true);
  });
});

async function withRepo(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "crack-locks-"));
  try {
    await mkdir(path.join(root, ".git"));
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
