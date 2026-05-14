import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import type { Committer, GitStatusSnapshot } from "../src/git";
import { parseGitStatus } from "../src/git";
import {
  loadPlanState,
  markUnitStatus,
  writePlanStateContent,
} from "../src/plan-state";
import type { HandoffState } from "../src/plan-state";
import { ReplanRunner } from "../src/replan";
import { buildReplanCompletedHandoffsSection, buildReplanPrompt } from "../src/replan-agent";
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

test("ReplanRunner preserves queue and restores plan.md when completed unit body changes", async () => {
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
          "Rewritten completed body.",
          "",
          "### Commit 2: Updated pending work",
          "",
        ].join("\n"),
        "utf8",
      );
      return { path: input.planPath, finalMessage: `PLAN_WRITTEN path="${input.planPath}"` };
    });
    const committer = new StubCommitter([parseGitStatus(""), parseGitStatus("")]);

    await assert.rejects(
      new ReplanRunner(state, agent, committer).replan({ planPath: plan.plan }),
      /body of completed commit unit 1/,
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

test("ReplanRunner restores plan.md when agent modifies completed unit handoff", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await writeQueuedPlanWithHandoff(state);
    const originalPlan = await readFile(plan.plan, "utf8");
    const agent = new StubReplanAgent(async (input) => {
      const loaded = loadPlanState(input.planContent);
      const next = markUnitStatus(loaded.state, 1, "done", {
        commit: loaded.state.units[0].commit ?? "abc1234",
        handoff: {
          summary: "rewritten by replan",
          changedFiles: [],
          apiNotes: "",
          testNotes: "",
          riskNotes: "",
          followups: [],
          pin: false,
        },
      });
      await writeFile(input.planPath, writePlanStateContent(next, loaded.body), "utf8");
      return { path: input.planPath, finalMessage: `PLAN_WRITTEN path="${input.planPath}"` };
    });
    const committer = new StubCommitter([parseGitStatus(""), parseGitStatus("")]);

    await assert.rejects(
      new ReplanRunner(state, agent, committer).replan({ planPath: plan.plan }),
      /handoff of completed unit 1/,
    );
    assert.equal(await readFile(plan.plan, "utf8"), originalPlan);
  });
});

test("buildReplanPrompt includes completed handoffs and read-only directive", () => {
  const prompt = buildReplanPrompt({
    repoRoot: "/repo",
    planPath: "/repo/.crack/plans/demo/plan.md",
    queuePath: "/repo/.crack/plans/demo/queue.md",
    logPath: "/repo/.crack/plans/demo/log.md",
    planContent: "# Plan: Demo\n",
    queueContent: "# Queue\n",
    completedUnitNumbers: [1],
    completedHandoffs: [
      {
        unitId: 1,
        unitTitle: "Add reader",
        commit: "abc1234",
        handoff: {
          summary: "added reader",
          changedFiles: ["src/reader.ts"],
          apiNotes: "parseFoo",
          testNotes: "",
          riskNotes: "",
          followups: [],
          pin: false,
        },
      },
    ],
  });
  assert.match(prompt, /Do not modify any completed unit's handoff/);
  assert.match(prompt, /Completed unit handoffs \(read-only\)/);
  assert.match(prompt, /Unit 1: Add reader \(commit abc1234\)/);
  assert.match(prompt, /api_notes: parseFoo/);
});

test("buildReplanCompletedHandoffsSection returns empty when no handoffs", () => {
  const section = buildReplanCompletedHandoffsSection({
    repoRoot: "/repo",
    planPath: "/repo/.crack/plans/demo/plan.md",
    queuePath: "/repo/.crack/plans/demo/queue.md",
    logPath: "/repo/.crack/plans/demo/log.md",
    planContent: "",
    queueContent: "",
    completedUnitNumbers: [],
  });
  assert.equal(section, "");
});

async function writeQueuedPlanWithHandoff(state: MarkdownState) {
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

  const loaded = loadPlanState(await readFile(plan.plan, "utf8"));
  const handoff: HandoffState = {
    summary: "previously committed work",
    changedFiles: ["src/x.ts"],
    apiNotes: "exposeFoo()",
    testNotes: "covered in tests/x.test.ts",
    riskNotes: "",
    followups: [],
    pin: false,
  };
  const withHandoff = markUnitStatus(loaded.state, 1, "done", {
    commit: "abc1234",
    handoff,
  });
  await writeFile(plan.plan, writePlanStateContent(withHandoff, loaded.body), "utf8");

  return plan;
}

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
