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
    handoff: null,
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

test("commit_unit_ready JSON parses handoff fields including pin and followups", () => {
  const review = validateCommitUnitReview({
    type: "commit_unit_ready",
    title: "Add reader",
    summary: "added a reader",
    handoff: {
      summary: "Added reader with parseFoo",
      api_notes: "parseFoo(input: string)",
      test_notes: "covered by tests/reader.test.ts",
      risk_notes: "watch null inputs",
      followups: ["wire CLI", "document API"],
      pin: true,
    },
  });
  assert.ok(review);
  if (review && review.type === "commit_unit_ready") {
    assert.equal(review.handoff?.summary, "Added reader with parseFoo");
    assert.equal(review.handoff?.apiNotes, "parseFoo(input: string)");
    assert.equal(review.handoff?.testNotes, "covered by tests/reader.test.ts");
    assert.equal(review.handoff?.riskNotes, "watch null inputs");
    assert.deepEqual(review.handoff?.followups, ["wire CLI", "document API"]);
    assert.equal(review.handoff?.pin, true);
  }
});

test("commit_unit_ready without handoff falls back to summary", () => {
  const review = validateCommitUnitReview({
    type: "commit_unit_ready",
    title: "Add reader",
    summary: "added a reader",
  });
  assert.ok(review);
  if (review && review.type === "commit_unit_ready") {
    assert.equal(review.handoff?.summary, "added a reader");
    assert.deepEqual(review.handoff?.changedFiles, []);
  }
});

test("commit_unit_ready with malformed handoff still parses with summary fallback", () => {
  const review = validateCommitUnitReview({
    type: "commit_unit_ready",
    title: "Add reader",
    summary: "added a reader",
    handoff: "not an object",
  });
  assert.ok(review);
  if (review && review.type === "commit_unit_ready") {
    assert.equal(review.handoff?.summary, "added a reader");
  }
});

test("commit_unit_needs_work parses handoff when supplied", () => {
  const review = validateCommitUnitReview({
    type: "commit_unit_needs_work",
    reason: "tests fail",
    handoff: {
      risk_notes: "regression in foo",
      followups: ["fix bar"],
    },
  });
  assert.ok(review);
  if (review && review.type === "commit_unit_needs_work") {
    assert.equal(review.handoff?.riskNotes, "regression in foo");
    assert.deepEqual(review.handoff?.followups, ["fix bar"]);
  }
});

test("commit_unit_needs_work without handoff leaves handoff null", () => {
  const review = validateCommitUnitReview({
    type: "commit_unit_needs_work",
    reason: "tests fail",
  });
  assert.ok(review);
  if (review && review.type === "commit_unit_needs_work") {
    assert.equal(review.handoff, null);
  }
});
