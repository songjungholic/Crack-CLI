import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import type { Committer, GitStatusSnapshot } from "../src/git";
import { parseGitStatus } from "../src/git";
import { ReplanRunner } from "../src/replan";
import type { ReplanAgent, ReplanAgentInput, ReplanAgentResult } from "../src/replan-agent";
import { MarkdownState } from "../src/state";

test("ReplanRunner clears queue only after successful guarded replan", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await writeQueuedPlan(state);
    const agent = new StubReplanAgent(async (input) => {
      await writeFile(
        input.planPath,
        [
          "# Plan: Demo",
          "",
          "Branch: codex/demo",
          "",
          "### Commit 1: Complete",
          "",
          "### Commit 2: Updated pending work",
          "",
        ].join("\n"),
        "utf8",
      );
      return { path: input.planPath, finalMessage: `PLAN_WRITTEN path="${input.planPath}"` };
    });
    const committer = new StubCommitter([parseGitStatus(""), parseGitStatus("")]);

    const result = await new ReplanRunner(state, agent, committer).replan({ planPath: plan.plan });

    assert.equal(result.action, "replanned");
    assert.equal(agent.inputs.length, 1);
    assert.equal(await readFile(plan.queue, "utf8"), "# Queue\n\n");
    assert.match(await readFile(plan.log, "utf8"), /Replanned 1 queued request/);
  });
});

test("ReplanRunner preserves queue and restores plan.md when completed unit changes", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await writeQueuedPlan(state);
    const originalPlan = await readFile(plan.plan, "utf8");
    const agent = new StubReplanAgent(async (input) => {
      await writeFile(
        input.planPath,
        [
          "# Plan: Demo",
          "",
          "Branch: codex/demo",
          "",
          "### Commit 1: Changed completed",
          "",
          "### Commit 2: Pending",
          "",
        ].join("\n"),
        "utf8",
      );
      return { path: input.planPath, finalMessage: `PLAN_WRITTEN path="${input.planPath}"` };
    });
    const committer = new StubCommitter([parseGitStatus(""), parseGitStatus("")]);

    await assert.rejects(
      new ReplanRunner(state, agent, committer).replan({ planPath: plan.plan }),
      /completed commit unit 1/,
    );
    assert.match(await readFile(plan.queue, "utf8"), /Follow up/);
    assert.equal(await readFile(plan.plan, "utf8"), originalPlan);
  });
});

test("ReplanRunner preserves queue when agent writes outside plan.md", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await writeQueuedPlan(state);
    const originalPlan = await readFile(plan.plan, "utf8");
    const agent = new StubReplanAgent(async (input) => {
      const outsidePath = path.join(root, "src", "index.ts");
      await mkdir(path.dirname(outsidePath), { recursive: true });
      await writeFile(outsidePath, "// written by rogue agent\n", "utf8");
      return { path: input.planPath, finalMessage: `PLAN_WRITTEN path="${input.planPath}"` };
    });
    const committer = new StubCommitter([
      parseGitStatus(""),
      parseGitStatus("?? src/index.ts\n"),
    ]);

    await assert.rejects(
      new ReplanRunner(state, agent, committer).replan({ planPath: plan.plan }),
      /write guard violation/i,
    );
    assert.match(await readFile(plan.queue, "utf8"), /Follow up/);
    assert.equal(await readFile(plan.plan, "utf8"), originalPlan);
  });
});

test("ReplanRunner restores plan.md when agent rewrites it and also writes outside the allowlist", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await writeQueuedPlan(state);
    const originalPlan = await readFile(plan.plan, "utf8");
    const agent = new StubReplanAgent(async (input) => {
      await writeFile(
        input.planPath,
        [
          "# Plan: Demo",
          "",
          "Branch: codex/demo",
          "",
          "### Commit 1: Complete",
          "",
          "### Commit 2: Rewritten pending",
          "",
        ].join("\n"),
        "utf8",
      );
      const outsidePath = path.join(root, "src", "rogue.ts");
      await mkdir(path.dirname(outsidePath), { recursive: true });
      await writeFile(outsidePath, "// rogue write\n", "utf8");
      return { path: input.planPath, finalMessage: `PLAN_WRITTEN path="${input.planPath}"` };
    });
    const committer = new StubCommitter([
      parseGitStatus(""),
      parseGitStatus("?? src/rogue.ts\n M .crack/plans/demo/plan.md\n"),
    ]);

    await assert.rejects(
      new ReplanRunner(state, agent, committer).replan({ planPath: plan.plan }),
      /write guard violation/i,
    );
    assert.match(await readFile(plan.queue, "utf8"), /Follow up/);
    assert.equal(await readFile(plan.plan, "utf8"), originalPlan);
  });
});

async function writeQueuedPlan(state: MarkdownState) {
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
      "### Commit 1: Complete",
      "",
      "### Commit 2: Pending",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(plan.log, "# Log\n\n- Completed commit unit 1.\n", "utf8");
  await state.appendQueue(plan.plan, "Follow up", "Needs replan", "2026-05-13 12:00");
  return plan;
}

class StubReplanAgent implements ReplanAgent {
  readonly inputs: ReplanAgentInput[] = [];

  constructor(private readonly run: (input: ReplanAgentInput) => Promise<ReplanAgentResult>) {}

  async replan(input: ReplanAgentInput): Promise<ReplanAgentResult> {
    this.inputs.push(input);
    return this.run(input);
  }
}

class StubCommitter implements Committer {
  private callIndex = 0;

  constructor(private readonly statuses: GitStatusSnapshot[]) {}

  async status(): Promise<GitStatusSnapshot> {
    const snapshot = this.statuses[Math.min(this.callIndex, this.statuses.length - 1)];
    this.callIndex++;
    return snapshot ?? parseGitStatus("");
  }

  async headSummary(): Promise<string | null> {
    return null;
  }

  async commit(_paths: string[], _message: string): Promise<string> {
    return "";
  }
}

async function withRepo(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "crack-replan-"));
  try {
    await mkdir(path.join(root, ".git"));
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
