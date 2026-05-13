import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import assert from "node:assert/strict";

import { WorktreeManager } from "../src/worktree";
import { MarkdownState } from "../src/state";

const execFileAsync = promisify(execFile);

test("WorktreeManager ensures, lists, and cleans up a plan worktree", async () => {
  await withGitRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await state.createPlan({
      branchName: "codex/demo",
      planTitle: "Demo",
      prompt: "Demo",
      reason: "test",
    });
    const manager = new WorktreeManager(state);

    const worktreePath = await manager.ensureForPlan(plan.plan);
    assert.match(worktreePath, /\.crack\/worktrees\/codex-demo$/);
    assert.deepEqual((await manager.list()).map((info) => info.planId), ["codex-demo"]);
    const removed = await manager.cleanupForPlan(plan.plan);
    assert.equal(removed.exists, true);
  });
});

async function withGitRepo(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "crack-worktree-"));
  try {
    await execFileAsync("git", ["init"], { cwd: root });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: root });
    await writeFile(path.join(root, "README.md"), "# Test\n", "utf8");
    await mkdir(path.join(root, ".crack"), { recursive: true });
    await execFileAsync("git", ["add", "README.md"], { cwd: root });
    await execFileAsync("git", ["commit", "-m", "Initial"], { cwd: root });
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
