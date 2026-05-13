import { test } from "node:test";
import assert from "node:assert/strict";

import { validateWriteGuard } from "../src/write-guards";

test("write guards deny sensitive paths", () => {
  const result = validateWriteGuard({
    role: "implementer",
    changedPaths: [".env", "src/app.ts"],
  });

  assert.equal(result.allowed, false);
});

test("write guards constrain planner and merge roles", () => {
  assert.equal(validateWriteGuard({
    role: "planner",
    changedPaths: [".crack/plans/demo/plan.md"],
    allowedPaths: [".crack/plans/demo/plan.md"],
  }).allowed, true);
  assert.equal(validateWriteGuard({
    role: "merge",
    changedPaths: ["src/other.ts"],
    allowedPaths: ["src/conflict.ts"],
  }).allowed, false);
});

test("write guards constrain replan role to the selected plan only", () => {
  assert.equal(validateWriteGuard({
    role: "replan",
    changedPaths: [".crack/plans/demo/plan.md"],
    allowedPaths: [".crack/plans/demo/plan.md"],
  }).allowed, true);

  assert.equal(validateWriteGuard({
    role: "replan",
    changedPaths: ["src/index.ts"],
    allowedPaths: [".crack/plans/demo/plan.md"],
  }).allowed, false);

  assert.equal(validateWriteGuard({
    role: "replan",
    changedPaths: [".crack/plans/demo/queue.md"],
    allowedPaths: [".crack/plans/demo/plan.md"],
  }).allowed, false);
});

test("write guards deny .env paths for replan role", () => {
  const result = validateWriteGuard({
    role: "replan",
    changedPaths: [".env", ".crack/plans/demo/plan.md"],
    allowedPaths: [".crack/plans/demo/plan.md"],
  });
  assert.equal(result.allowed, false);
  assert.ok(!result.allowed && result.violations.some((v) => v.path === ".env"));
});

test("implementer is denied from writing .crack/ paths", () => {
  const result = validateWriteGuard({
    role: "implementer",
    changedPaths: [".crack/plans/foo/plan.md"],
  });
  assert.equal(result.allowed, false);
  assert.ok(!result.allowed && result.violations[0].reason.includes(".crack"));
});

test("implementer is denied from writing .crack root", () => {
  const result = validateWriteGuard({
    role: "implementer",
    changedPaths: [".crack"],
  });
  assert.equal(result.allowed, false);
});

test("planner may write .crack/ when path is in allowedPaths", () => {
  const result = validateWriteGuard({
    role: "planner",
    changedPaths: [".crack/plans/foo/plan.md"],
    allowedPaths: [".crack/plans/foo/plan.md"],
  });
  assert.equal(result.allowed, true);
});
