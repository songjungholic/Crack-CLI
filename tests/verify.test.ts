import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { runVerifyCommands } from "../src/verify";

test("runVerifyCommands passes when all commands exit zero", async () => {
  await withTempDir(async (root) => {
    const result = await runVerifyCommands({
      cwd: root,
      commands: ["node -e \"console.log('ok')\""],
    });

    assert.equal(result.status, "passed");
  });
});

test("runVerifyCommands stops on first failure and writes output", async () => {
  await withTempDir(async (root) => {
    const result = await runVerifyCommands({
      cwd: root,
      commands: ["node -e \"console.error('bad'); process.exit(2)\"", "node -e \"process.exit(0)\""],
      logDir: root,
    });

    assert.equal(result.status, "failed");
    if (result.status === "failed") {
      assert.equal(result.commands.length, 1);
      assert.match(result.summary, /bad/);
      assert.ok(result.outputPath);
    }
  });
});

async function withTempDir(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "crack-verify-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
