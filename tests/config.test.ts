import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig, parseSimpleYaml } from "../src/config";

test("loadConfig returns conservative defaults when no config exists", async () => {
  await withTempDir(async (root) => {
    const config = await loadConfig(root);

    assert.equal(config.branchMode, "local");
    assert.equal(config.branchPrefix, "codex/");
    assert.equal(config.verify.enabled, false);
    assert.equal(config.concurrency.mode, "single-worktree");
    assert.equal(config.locks.mode, "conservative");
    assert.equal(config.memory.enabled, true);
    assert.equal(config.memory.eviction, "priority");
    assert.equal(typeof config.memory.maxPromptChars, "number");
    assert.equal(typeof config.planning.maxUnitBodyChars, "number");
    assert.equal(typeof config.planning.maxUnits, "number");
    assert.equal(config.planning.warnOnly, true);
    assert.equal(config.state.schemaVersion, 2);
    assert.equal(typeof config.state.handoffSizeWarnChars, "number");
  });
});

test("loadConfig reads memory and planning sections", async () => {
  await withTempDir(async (root) => {
    await mkdir(path.join(root, ".crack"), { recursive: true });
    await writeFile(
      path.join(root, ".crack", "config.yaml"),
      [
        "memory:",
        "  enabled: false",
        "  max_prompt_chars: 12345",
        "  eviction: fifo",
        "planning:",
        "  max_unit_body_chars: 1234",
        "  max_units: 12",
        "  warn_only: false",
        "state:",
        "  handoff_size_warn_chars: 4321",
      ].join("\n"),
      "utf8",
    );

    const config = await loadConfig(root);

    assert.equal(config.memory.enabled, false);
    assert.equal(config.memory.maxPromptChars, 12345);
    assert.equal(config.memory.eviction, "fifo");
    assert.equal(config.planning.maxUnitBodyChars, 1234);
    assert.equal(config.planning.maxUnits, 12);
    assert.equal(config.planning.warnOnly, false);
    assert.equal(config.state.handoffSizeWarnChars, 4321);
  });
});

test("loadConfig reads .crack/config.yaml before .crackrc.yaml", async () => {
  await withTempDir(async (root) => {
    await mkdir(path.join(root, ".crack"), { recursive: true });
    await writeFile(path.join(root, ".crackrc.yaml"), "branch_prefix: ignored/\n", "utf8");
    await writeFile(
      path.join(root, ".crack", "config.yaml"),
      [
        "default_branch: trunk",
        "branch_prefix: ai/",
        "branch_mode: remote",
        "agent:",
        "  command: codex-dev",
        "  extra_args:",
        "    - --fast",
        "verify:",
        "  enabled: true",
        "  commands:",
        "    - npm test",
        "  max_fix_attempts: 2",
        "concurrency:",
        "  mode: worktree",
        "  max_parallel_plans: 3",
        "locks:",
        "  mode: per-plan",
        "  max_open_prs: 2",
      ].join("\n"),
      "utf8",
    );

    const config = await loadConfig(root);

    assert.equal(config.defaultBranch, "trunk");
    assert.equal(config.branchPrefix, "ai/");
    assert.equal(config.branchMode, "remote");
    assert.equal(config.agent.command, "codex-dev");
    assert.deepEqual(config.agent.extraArgs, ["--fast"]);
    assert.deepEqual(config.verify.commands, ["npm test"]);
    assert.equal(config.verify.maxFixAttempts, 2);
    assert.equal(config.concurrency.mode, "worktree");
    assert.equal(config.concurrency.maxParallelPlans, 3);
    assert.equal(config.locks.mode, "per-plan");
    assert.equal(config.locks.maxOpenPrs, 2);
  });
});

test("parseSimpleYaml parses inline arrays and comments", () => {
  assert.deepEqual(parseSimpleYaml("agent:\n  extra_args: [--one, --two] # comment\n"), {
    agent: {
      extra_args: ["--one", "--two"],
    },
  });
});

async function withTempDir(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "crack-config-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
