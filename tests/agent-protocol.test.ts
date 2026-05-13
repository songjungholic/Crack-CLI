import { test } from "node:test";
import assert from "node:assert/strict";

import { parseJsonAgentObject, validateCommitUnitReview, validateRouterDecision } from "../src/agent-protocol";
import { parseCommitUnitReview } from "../src/implementer-agent";
import { parseMergeAgentResult } from "../src/merge-agent";
import { parseRouteDecision } from "../src/router-agent";

test("agent protocol extracts fenced and trailing JSON objects", () => {
  assert.deepEqual(parseJsonAgentObject('```json\n{"type":"commit_unit_ready","summary":"ok"}\n```'), {
    type: "commit_unit_ready",
    summary: "ok",
  });
  assert.deepEqual(parseJsonAgentObject('notes\n{"type":"router_pause_for_pr_review","reason":"lock"}'), {
    type: "router_pause_for_pr_review",
    reason: "lock",
  });
});

test("agent parsers prefer JSON and keep line fallback", () => {
  assert.deepEqual(parseRouteDecision('{"type":"router_new_plan","branchName":"codex/demo","reason":"new"}'), {
    action: "new_plan",
    branchName: "codex/demo",
    planTitle: undefined,
    reason: "new",
  });
  assert.deepEqual(parseCommitUnitReview('{"type":"commit_unit_needs_work","reason":"tests"}'), {
    status: "needs_work",
    reason: "tests",
  });
  assert.deepEqual(parseMergeAgentResult('{"type":"merge_ready","summary":"resolved"}'), {
    status: "ready",
    summary: "resolved",
  });
});

test("agent validators reject malformed JSON decisions", () => {
  assert.equal(validateRouterDecision({ type: "router_existing_plan" }), undefined);
  assert.equal(validateCommitUnitReview({ type: "unknown" }), undefined);
});
