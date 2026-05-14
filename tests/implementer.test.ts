import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import type { BranchManager, Committer, GitStatusSnapshot } from "../src/git";
import { dirtyPaths, parseGitStatus, stagedPaths } from "../src/git";
import { ImplementerRunner, parseCommitUnits, selectNextCommitUnit } from "../src/implementer";
import type { ImplementerAgent, ImplementerAgentInput, ImplementerAgentResult } from "../src/implementer-agent";
import { buildRetryPrompt, parseCommitUnitReview, parseSessionId } from "../src/implementer-agent";
import {
  loadPlanState,
  markUnitStatus,
  writePlanStateContent,
} from "../src/plan-state";
import { MarkdownState } from "../src/state";

test("parseCommitUnits reads commit headings and content", () => {
  const units = parseCommitUnits([
    "# Plan",
    "",
    "## Commit Units",
    "",
    "### Commit 1: Add core model",
    "",
    "Create files.",
    "",
    "### Commit 2: Wire command",
    "",
    "Add CLI command.",
  ].join("\n"));

  assert.equal(units.length, 2);
  assert.equal(units[0].number, 1);
  assert.equal(units[0].title, "Add core model");
  assert.match(units[0].content, /Create files\./);
  assert.equal(units[1].number, 2);
});

test("selectNextCommitUnit skips completed units from log", () => {
  const plan = [
    "### Commit 1: First",
    "",
    "### Commit 2: Second",
  ].join("\n");
  const log = "- Completed commit unit 1.\n";

  assert.equal(selectNextCommitUnit(plan, log)?.number, 2);
});

test("parseCommitUnitReview reads ready and needs-work decisions", () => {
  const ready = parseCommitUnitReview(
    'notes\nCOMMIT_UNIT_READY title="Add command" summary="Implemented and checked."',
  );
  assert.equal(ready.status, "ready");
  if (ready.status === "ready") {
    assert.equal(ready.title, "Add command");
    assert.equal(ready.summary, "Implemented and checked.");
    assert.equal(ready.handoff?.summary, "Implemented and checked.");
  }

  const needsWork = parseCommitUnitReview('COMMIT_UNIT_NEEDS_WORK reason="Tests fail."');
  assert.equal(needsWork.status, "needs_work");
  if (needsWork.status === "needs_work") {
    assert.equal(needsWork.reason, "Tests fail.");
    assert.equal(needsWork.handoff, null);
  }
});

test("parseSessionId reads session id from JSONL", () => {
  assert.equal(
    parseSessionId('{"type":"session_configured","session_id":"11111111-2222-3333-4444-555555555555"}\n'),
    "11111111-2222-3333-4444-555555555555",
  );
  assert.equal(
    parseSessionId('{"type":"thread.started","thread_id":"22222222-3333-4444-5555-666666666666"}\n'),
    "22222222-3333-4444-5555-666666666666",
  );
});

test("stagedPaths ignores unstaged and untracked entries", () => {
  assert.deepEqual(
    stagedPaths(parseGitStatus("M  src/staged.ts\n M src/unstaged.ts\n?? src/new.ts\n")),
    ["src/staged.ts"],
  );
});

test("dirtyPaths includes staged, unstaged, and untracked entries", () => {
  assert.deepEqual(
    dirtyPaths(parseGitStatus("M  src/staged.ts\n M src/unstaged.ts\n?? src/new.ts\n")),
    ["src/staged.ts", "src/unstaged.ts", "src/new.ts"],
  );
});

test("runNext implements the next unit and commits only paths changed after its baseline", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await state.createPlan({
      branchName: "codex/current",
      planTitle: "Current",
      prompt: "Initial request",
      reason: "test setup",
      receivedAt: "2026-05-09 12:00",
    });
    await writePlan(plan.plan);
    await writeFile(plan.log, "# Log\n\n- Completed commit unit 1.\n", "utf8");

    const agent = new StubImplementerAgent({
      sessionId: "session-1",
      implementationMessage: "implemented",
      reviewMessage: 'COMMIT_UNIT_READY title="Wire command" summary="Looks good."',
      review: {
        status: "ready",
        title: "Wire command",
        summary: "Looks good.",
        handoff: null,
      },
    });
    const committer = new StubCommitter([
      parseGitStatus(""),
      parseGitStatus(" M .crack/plans/current/log.md\n"),
      parseGitStatus(" M .crack/plans/current/log.md\n M src/cli.ts\n?? src/implementer.ts\n"),
    ]);
    const branches = new StubBranchManager();

    const result = await new ImplementerRunner(state, agent, committer, branches).runNext({
      planPath: plan.plan,
      receivedAt: "2026-05-09 13:00",
    });

    assert.equal(result.action, "committed");
    assert.deepEqual(branches.preparedBranches, ["codex/current"]);
    assert.equal(agent.inputs.length, 1);
    assert.equal(agent.inputs[0].unitNumber, 2);
    assert.equal(agent.inputs[0].unitTitle, "Wire command");
    assert.deepEqual(committer.commits, [
      {
        paths: ["src/cli.ts", "src/implementer.ts"],
        message: "Wire command",
      },
    ]);

    const log = await readFile(plan.log, "utf8");
    assert.match(log, /Started commit unit 2: Wire command\./);
    assert.match(log, /Completed commit unit 2\./);
  });
});

test("runNext rejects pre-existing unstaged and untracked changes", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await state.createPlan({
      branchName: "codex/current",
      planTitle: "Current",
      prompt: "Initial request",
      reason: "test setup",
      receivedAt: "2026-05-09 12:00",
    });
    await writePlan(plan.plan);
    await writeFile(plan.log, "# Log\n\n- Completed commit unit 1.\n", "utf8");

    const agent = new StubImplementerAgent({
      sessionId: "session-1",
      implementationMessage: "implemented",
      reviewMessage: 'COMMIT_UNIT_READY title="Wire command" summary="Looks good."',
      review: {
        status: "ready",
        title: "Wire command",
        summary: "Looks good.",
        handoff: null,
      },
    });
    const committer = new StubCommitter([
      parseGitStatus(" M src/cli.ts\n?? notes.txt\n"),
    ]);
    const branches = new StubBranchManager();

    await assert.rejects(
      new ImplementerRunner(state, agent, committer, branches).runNext({
        planPath: plan.plan,
        receivedAt: "2026-05-09 13:00",
      }),
      /Working tree must be clean before run-next: src\/cli\.ts, notes\.txt/,
    );

    assert.deepEqual(branches.preparedBranches, []);
    assert.equal(agent.inputs.length, 0);
    assert.equal(committer.commits.length, 0);

    const log = await readFile(plan.log, "utf8");
    assert.doesNotMatch(log, /Started commit unit 2/);
  });
});

test("runNext does not commit when review needs more work", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await state.createPlan({
      branchName: "codex/current",
      planTitle: "Current",
      prompt: "Initial request",
      reason: "test setup",
    });
    await writePlan(plan.plan);

    const agent = new StubImplementerAgent({
      sessionId: "session-1",
      implementationMessage: "implemented",
      reviewMessage: 'COMMIT_UNIT_NEEDS_WORK reason="Tests fail."',
      review: {
        status: "needs_work",
        reason: "Tests fail.",
        handoff: null,
      },
    });
    const committer = new StubCommitter([
      parseGitStatus(""),
      parseGitStatus(" M .crack/plans/current/log.md\n"),
      parseGitStatus(" M .crack/plans/current/log.md\n M src/cli.ts\n"),
    ]);
    const branches = new StubBranchManager();

    const result = await new ImplementerRunner(state, agent, committer, branches).runNext({
      planPath: plan.plan,
    });

    assert.equal(result.action, "needs_work");
    assert.equal(committer.commits.length, 0);
  });
});

test("runNext skips a ready unit when no git changes are produced", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await state.createPlan({
      branchName: "codex/current",
      planTitle: "Current",
      prompt: "Initial request",
      reason: "test setup",
    });
    await writePlan(plan.plan);

    const agent = new StubImplementerAgent({
      sessionId: "session-1",
      implementationMessage: "implemented",
      reviewMessage: 'COMMIT_UNIT_READY title="Add model" summary="Already implemented."',
      review: {
        status: "ready",
        title: "Add model",
        summary: "Already implemented.",
        handoff: null,
      },
    });
    const committer = new StubCommitter([
      parseGitStatus(""),
      parseGitStatus(" M .crack/plans/current/log.md\n"),
      parseGitStatus(" M .crack/plans/current/log.md\n"),
    ]);
    const branches = new StubBranchManager();

    const result = await new ImplementerRunner(state, agent, committer, branches).runNext({
      planPath: plan.plan,
    });

    assert.equal(result.action, "skipped");
    assert.equal(committer.commits.length, 0);

    const log = await readFile(plan.log, "utf8");
    assert.match(log, /Skipped commit unit 1: No new git changes were produced\./);
    assert.match(log, /Completed commit unit 1\./);
  });
});

test("buildRetryPrompt anchors itself to the unit and plan and carries the failure tail", () => {
  const prompt = buildRetryPrompt({
    repoRoot: "/repo",
    planPath: "/repo/.crack/plans/demo/plan.md",
    planContent: "# Plan",
    unitNumber: 3,
    unitTitle: "Wire CLI",
    unitContent: "### Commit 3: Wire CLI",
    previousCommit: null,
    gitStatus: "",
    priorFailure: {
      commands: ["npm test"],
      failedCommand: "npm test",
      outputTail: "FAIL src/foo.test.ts (timeout)",
      sessionId: "11111111-2222-3333-4444-555555555555",
    },
  });

  assert.match(
    prompt,
    /Re-implementing commit unit 3 \(Wire CLI\) for plan \.crack\/plans\/demo\/plan\.md\./,
  );
  assert.match(prompt, /Previous verify failed; here is the tail\./);
  assert.match(prompt, /Failed command: npm test/);
  assert.match(prompt, /Output tail:/);
  assert.match(prompt, /FAIL src\/foo\.test\.ts \(timeout\)/);
  assert.match(prompt, /Please fix the issues so the verify command passes\./);
});

test("buildRetryPrompt without priorFailure falls back to the fresh implementation prompt", () => {
  const prompt = buildRetryPrompt({
    repoRoot: "/repo",
    planPath: "/repo/.crack/plans/demo/plan.md",
    planContent: "# Plan: Demo\n\nBranch: codex/demo\n",
    unitNumber: 1,
    unitTitle: "Add model",
    unitContent: "### Commit 1: Add model",
    previousCommit: null,
    gitStatus: "",
  });

  assert.match(prompt, /Agent 2: Implementer/);
  assert.doesNotMatch(prompt, /Re-implementing commit unit/);
});

test("runNext persists handoff with changed_files derived from git diff after commit", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await state.createPlan({
      branchName: "codex/current",
      planTitle: "Current",
      prompt: "Initial request",
      reason: "test setup",
    });
    await writePlan(plan.plan);

    const agent = new StubImplementerAgent({
      sessionId: "session-1",
      implementationMessage: "implemented",
      reviewMessage: 'COMMIT_UNIT_READY title="Add model" summary="Looks good."',
      review: {
        status: "ready",
        title: "Add model",
        summary: "Looks good.",
        handoff: {
          summary: "Added model with parseModel",
          changedFiles: ["agent-self-reported.ts"],
          apiNotes: "parseModel(input: string)",
          testNotes: "tests added",
          riskNotes: "watch null inputs",
          followups: ["wire CLI"],
          pin: false,
        },
      },
    });
    const committer = new StubCommitter([
      parseGitStatus(""),
      parseGitStatus(" M .crack/plans/current/log.md\n"),
      parseGitStatus(" M .crack/plans/current/log.md\n M src/model.ts\n?? src/model.test.ts\n"),
    ]);
    const branches = new StubBranchManager();

    const result = await new ImplementerRunner(state, agent, committer, branches).runNext({
      planPath: plan.plan,
    });

    assert.equal(result.action, "committed");
    const loaded = loadPlanState(await readFile(plan.plan, "utf8"));
    const unit = loaded.state.units[0];
    assert.equal(unit.status, "done");
    assert.deepEqual(unit.handoff?.changedFiles, ["src/model.ts", "src/model.test.ts"]);
    assert.equal(unit.handoff?.apiNotes, "parseModel(input: string)");
    assert.equal(unit.handoff?.summary, "Added model with parseModel");
  });
});

test("runNext stores needs_work handoff with only risk_notes and followups", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await state.createPlan({
      branchName: "codex/current",
      planTitle: "Current",
      prompt: "Initial request",
      reason: "test setup",
    });
    await writePlan(plan.plan);

    const agent = new StubImplementerAgent({
      sessionId: "session-1",
      implementationMessage: "implemented",
      reviewMessage: 'COMMIT_UNIT_NEEDS_WORK reason="tests"',
      review: {
        status: "needs_work",
        reason: "tests fail in module x",
        handoff: {
          summary: "partial work",
          changedFiles: ["src/x.ts"],
          apiNotes: "tried parseX",
          testNotes: "no tests yet",
          riskNotes: "x.ts may regress y",
          followups: ["fix tests"],
          pin: false,
        },
      },
    });
    const committer = new StubCommitter([parseGitStatus("")]);
    const branches = new StubBranchManager();

    const result = await new ImplementerRunner(state, agent, committer, branches).runNext({
      planPath: plan.plan,
    });

    assert.equal(result.action, "needs_work");
    const loaded = loadPlanState(await readFile(plan.plan, "utf8"));
    const unit = loaded.state.units[0];
    assert.equal(unit.status, "needs_work");
    assert.equal(unit.attempt, 1);
    assert.equal(unit.handoff?.summary, "");
    assert.deepEqual(unit.handoff?.changedFiles, []);
    assert.equal(unit.handoff?.apiNotes, "");
    assert.equal(unit.handoff?.testNotes, "");
    assert.equal(unit.handoff?.riskNotes, "x.ts may regress y");
    assert.deepEqual(unit.handoff?.followups, ["fix tests"]);
  });
});

test("runNext injects completed unit handoffs into agent memory by default", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await state.createPlan({
      branchName: "codex/current",
      planTitle: "Current",
      prompt: "Initial request",
      reason: "test setup",
    });
    await writePlan(plan.plan);

    const loaded = loadPlanState(await readFile(plan.plan, "utf8"));
    const stateWithDone = markUnitStatus(loaded.state, 1, "done", {
      commit: "feedbee",
      handoff: {
        summary: "Implemented model with parseModel helper.",
        changedFiles: ["src/model.ts"],
        apiNotes: "parseModel(input: string) -> Model",
        testNotes: "added unit tests",
        riskNotes: "watch null inputs",
        followups: ["wire CLI"],
        pin: false,
      },
    });
    await writeFile(plan.plan, writePlanStateContent(stateWithDone, loaded.body), "utf8");

    const agent = new StubImplementerAgent({
      sessionId: "session-2",
      implementationMessage: "implemented",
      reviewMessage: 'COMMIT_UNIT_READY title="Wire command" summary="Looks good."',
      review: {
        status: "ready",
        title: "Wire command",
        summary: "Looks good.",
        handoff: null,
      },
    });
    const committer = new StubCommitter([
      parseGitStatus(""),
      parseGitStatus(" M .crack/plans/current/log.md\n"),
      parseGitStatus(" M .crack/plans/current/log.md\n M src/cli.ts\n"),
    ]);
    const branches = new StubBranchManager();

    const result = await new ImplementerRunner(state, agent, committer, branches).runNext({
      planPath: plan.plan,
    });

    assert.equal(result.action, "committed");
    assert.equal(agent.inputs.length, 1);
    const memory = agent.inputs[0].memory;
    assert.ok(memory, "memory must be passed when prior unit is done");
    assert.equal(memory.completedHandoffs.length, 1);
    assert.equal(memory.completedHandoffs[0].unitId, 1);
    assert.equal(
      memory.completedHandoffs[0].handoff.summary,
      "Implemented model with parseModel helper.",
    );
    assert.deepEqual(memory.completedHandoffs[0].handoff.followups, ["wire CLI"]);
  });
});

test("runNext omits memory when --no-memory is requested", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await state.createPlan({
      branchName: "codex/current",
      planTitle: "Current",
      prompt: "Initial request",
      reason: "test setup",
    });
    await writePlan(plan.plan);

    const loaded = loadPlanState(await readFile(plan.plan, "utf8"));
    const stateWithDone = markUnitStatus(loaded.state, 1, "done", {
      commit: "feedbee",
      handoff: {
        summary: "Implemented model.",
        changedFiles: ["src/model.ts"],
        apiNotes: "",
        testNotes: "",
        riskNotes: "",
        followups: [],
        pin: false,
      },
    });
    await writeFile(plan.plan, writePlanStateContent(stateWithDone, loaded.body), "utf8");

    const agent = new StubImplementerAgent({
      sessionId: "session-3",
      implementationMessage: "implemented",
      reviewMessage: 'COMMIT_UNIT_READY title="Wire command" summary="Looks good."',
      review: {
        status: "ready",
        title: "Wire command",
        summary: "Looks good.",
        handoff: null,
      },
    });
    const committer = new StubCommitter([
      parseGitStatus(""),
      parseGitStatus(" M .crack/plans/current/log.md\n"),
      parseGitStatus(" M .crack/plans/current/log.md\n M src/cli.ts\n"),
    ]);
    const branches = new StubBranchManager();

    const result = await new ImplementerRunner(state, agent, committer, branches).runNext({
      planPath: plan.plan,
      memoryEnabled: false,
    });

    assert.equal(result.action, "committed");
    assert.equal(agent.inputs.length, 1);
    assert.equal(agent.inputs[0].memory, undefined);
  });
});

test("runNext passes prior verify failure to agent on retry", async () => {
  await withRepo(async (root) => {
    const state = new MarkdownState(root);
    const plan = await state.createPlan({
      branchName: "codex/current",
      planTitle: "Current",
      prompt: "Initial request",
      reason: "test setup",
    });
    await writePlan(plan.plan);

    const agent = new StubImplementerAgent({
      sessionId: "session-1",
      implementationMessage: "implemented",
      reviewMessage: 'COMMIT_UNIT_READY title="Add model" summary="Looks good."',
      review: {
        status: "ready",
        title: "Add model",
        summary: "Looks good.",
        handoff: null,
      },
    });
    const committer = new StubCommitter([
      parseGitStatus(""),
      parseGitStatus(" M .crack/plans/current/log.md\n"),
    ]);
    const branches = new StubBranchManager();

    // "false" exits with code 1 on any POSIX system → always fails
    const result = await new ImplementerRunner(state, agent, committer, branches).runNext({
      planPath: plan.plan,
      verify: true,
      verifyCommands: ["false"],
      maxFixAttempts: 1,
    });

    // verify fails twice (once before retry, once after) → needs_work
    assert.equal(result.action, "needs_work");

    // agent.implement was called twice: initial + one retry
    assert.equal(agent.inputs.length, 2);

    // first call has no priorFailure
    assert.equal(agent.inputs[0].priorFailure, undefined);

    // second call carries the failure context
    const retryInput = agent.inputs[1];
    assert.ok(retryInput.priorFailure, "retry call must include priorFailure");
    assert.equal(retryInput.priorFailure.sessionId, "session-1");
    assert.deepEqual(retryInput.priorFailure.commands, ["false"]);
    assert.equal(retryInput.priorFailure.failedCommand, "false");
    assert.ok(typeof retryInput.priorFailure.outputTail === "string");
  });
});

async function withRepo(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "crack-"));

  try {
    await mkdir(path.join(root, ".git"));
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writePlan(planPath: string): Promise<void> {
  await writeFile(
    planPath,
    [
      "# Plan: Current",
      "",
      "Branch: codex/current",
      "",
      "## Commit Units",
      "",
      "### Commit 1: Add model",
      "",
      "Create the model.",
      "",
      "### Commit 2: Wire command",
      "",
      "Add the command.",
      "",
    ].join("\n"),
    "utf8",
  );
}

class StubBranchManager implements BranchManager {
  readonly preparedBranches: string[] = [];

  async prepareBranch(branchName: string): Promise<void> {
    this.preparedBranches.push(branchName);
  }
}

class StubImplementerAgent implements ImplementerAgent {
  readonly inputs: ImplementerAgentInput[] = [];

  constructor(private readonly result: ImplementerAgentResult) {}

  async implement(input: ImplementerAgentInput): Promise<ImplementerAgentResult> {
    this.inputs.push(input);
    return this.result;
  }
}

class StubCommitter implements Committer {
  readonly commits: Array<{ paths: string[]; message: string }> = [];
  private lastStatus: GitStatusSnapshot;

  constructor(private readonly statuses: GitStatusSnapshot[]) {
    this.lastStatus = statuses[statuses.length - 1] ?? parseGitStatus("");
  }

  async status(): Promise<GitStatusSnapshot> {
    const next = this.statuses.shift();
    if (next) {
      this.lastStatus = next;
    }

    return this.lastStatus;
  }

  async headSummary(): Promise<string | null> {
    return "abc123 Previous commit";
  }

  async commit(paths: string[], message: string): Promise<string> {
    this.commits.push({ paths, message });
    return "def456";
  }
}
