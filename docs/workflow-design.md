# Crack Workflow Design

Crack is a Git-native CLI orchestrator for coding-agent work. It stores human-readable state in Markdown and lets the CLI, not the agent, control branch preparation, staging, commits, PR locks, and merge flow.

## State

Markdown remains the visible source of truth. New plans include machine-readable YAML frontmatter so tools can reliably read plan id, branch, status, and commit-unit lifecycle. Legacy plans without frontmatter still work through the existing `Branch:` and `### Commit N:` parsing.

### Directory layout

```text
.crack/
  inbox.md               # global inbox for unrouted requests
  pr-lock.md             # global PR lock (legacy)
  plans/
    <plan-id>/
      plan.md            # YAML frontmatter + Markdown body
      queue.md           # backlog of queued requests for this plan
      log.md             # append-only activity log
  worktrees/
    <plan-id>/           # git worktree checkout (when worktree mode is on)
  locks/
    <plan-id>.md         # per-plan PR lock (replaces global pr-lock.md)
```

The `.crack/` directory always lives at the canonical repo root, even when `concurrency.mode: worktree` is enabled. When worktree mode is on, the agent's working directory (`cwd`) moves to `.crack/worktrees/<plan-id>/`, but all state files are still read from and written to the canonical root.

## PlanState lifecycle

`PlanState` (defined in `src/plan-state.ts`) is the primary state object for a plan. It is serialized as YAML frontmatter in `plan.md`.

### PlanStatus

```
pending → running → needs_work
                 ↘ ready_for_pr → reviewing → merged
                                            ↘ closed
```

| Status | Meaning |
|---|---|
| `pending` | Plan exists; no unit has started. |
| `running` | At least one unit is in progress or done, but not all are complete. |
| `needs_work` | One or more units were rejected by the reviewer or failed verify. |
| `ready_for_pr` | All units are `done` or `skipped`. |
| `reviewing` | PR is open and under review. |
| `merged` | PR was merged. |
| `closed` | Plan was closed without merging. |

`PlanStatus` is derived automatically from the unit statuses via `planStatusForUnits`. It is not set directly by the CLI except during PR and merge flows.

### CommitUnitStatus

```
pending → running → done
                 ↘ needs_work → (pending, re-queued for retry)
                 ↘ skipped
                 ↘ rolled_back
```

| Status | Meaning |
|---|---|
| `pending` | Unit has not been attempted yet (or was reset). |
| `running` | `run-next` has started but not committed it. |
| `done` | Unit was committed successfully. Records a `commit` SHA. |
| `needs_work` | Reviewer or verify step rejected the implementation. |
| `skipped` | Unit was deliberately skipped via `skip-unit`. |
| `rolled_back` | Unit commit was reverted via `rollback-unit`. |

### Plan frontmatter schema (v2)

```yaml
---
schema_version: 2
id: my-plan-id
title: "Short plan title"
branch: feature/my-plan
status: pending
created_at: "2026-01-01T00:00:00.000Z"
updated_at: "2026-01-01T00:00:00.000Z"
units:
  - id: 1
    title: "Add feature X"
    status: pending
    commit: null
    started_at: null
    completed_at: null
    reason: null
    attempt: 0
    handoff: null
---
# Plan: Short plan title

Branch: feature/my-plan
...
```

The two new fields in v2 are:

- `attempt` — number of times this unit has failed (e.g., gone to `needs_work` or `rolled_back`). Reset to `0` when the unit is committed.
- `handoff` — JSON-serialized `HandoffState` recorded after the unit completes, or `null` if the unit has not produced a handoff yet.

`HandoffState` is structured context that the implementer agent emits about a finished unit so future units (and the replan agent) can read it without re-deriving:

```jsonc
{
  "summary": "Added parseModel(input) with null guard.",
  "changedFiles": ["src/model.ts", "src/model.test.ts"],
  "apiNotes": "parseModel(input: string) -> Model | null",
  "testNotes": "added two new unit tests in src/model.test.ts",
  "riskNotes": "callers must handle null model on empty input",
  "followups": ["wire parseModel into router"],
  "pin": false
}
```

Set `pin: true` on a handoff to mark it as required context — the memory injector will preserve pinned handoffs and only evict their fields as a last resort, so use this sparingly for genuinely cross-cutting changes (e.g., a new shared API).

Legacy plans (no frontmatter) and v1 plans are still loaded: missing fields default to `attempt: 0` and `handoff: null`, and `schema_version` is normalized at read time. The CLI rewrites them as v2 on the next state mutation.

### Handoff lifecycle by unit transition

| Transition | Effect on `handoff` | Effect on `attempt` |
|---|---|---|
| `pending → running` | unchanged | unchanged |
| `running → done` | replaced with the agent's handoff (or one derived from `summary` + `git diff` if the agent omitted it) | reset to `0` |
| `running → needs_work` | preserves only `riskNotes` and `followups`; other fields are blanked | incremented by 1 |
| `running → skipped` | reduced to just `summary` (or the reason) | unchanged |
| `done → rolled_back` | rollback reason is appended to `riskNotes`; other fields preserved | unchanged |
| `* → pending` (retry-unit) | handoff and attempt are preserved verbatim so the agent can see prior risk notes | unchanged |

The result is that completed units always carry context forward, retries see what went wrong last time, and rolled-back units remember why they were rolled back.

## Memory injection into agent prompts

`run-next` and `replan` both read completed-unit handoffs from `plan.md` and render them into the prompt so the agent does not have to re-discover them.

- **Implementer prompt** includes a `# Completed unit handoffs` section (one block per completed unit) and, on a retry, a `# Previous attempt risks` section sourced from the previous attempt's `riskNotes` and `followups`.
- **Replan prompt** includes a `# Completed unit handoffs (read-only)` section so the agent can fold queued requests into pending units without re-deriving what already shipped. The replan agent is instructed not to modify completed units; the CLI enforces this with an invariant check that aborts if the agent rewrites a completed unit's body, `handoff`, or `attempt`.

Memory is rendered by `src/memory-prompt.ts` with a character budget and an eviction policy:

| Policy | Behavior |
|---|---|
| `priority` (default) | Evicts unpinned fields in the order `testNotes → summary → followups → changedFiles → riskNotes → apiNotes`. Once a unit has no fields left, the whole unit is dropped. Pinned handoffs (`pin: true`) are always kept; their fields are only evicted after all unpinned units are gone. |
| `fifo` | Drops the oldest unit (by `unitId`) first, regardless of pin state. |

If the rendered handoff text exceeds `memory.max_prompt_chars`, the budget is enforced and the dropped fields/units are recorded as eviction events on the render result for debugging and future tooling.

To opt out of memory injection for a single invocation, pass `--no-memory` to `run-next`, `run-all`, or `replan`. To disable it globally, set `memory.enabled: false` in `.crack/config.yaml`.

## Agent roles

| Role | Responsibility |
|---|---|
| Router | Decides whether a request goes to inbox, an existing plan queue, or a new plan. Read-only. |
| Planner | Writes or rewrites `plan.md` only. |
| Implementer | Changes source files for one selected commit unit. Never creates commits or writes `.crack/`. |
| Reviewer | (inline) Validates the implementation; returns ready or needs-work. |
| Replan | Folds `queue.md` into pending/future commit units without changing completed units. |
| Merge | Resolves only active merge conflicts in the files it is told to fix. |

Agents should return structured JSON as their final output. Legacy one-line protocol output remains accepted for compatibility.

## Agent JSON protocol

All structured output shapes are defined in `src/agent-protocol.ts`. The CLI parses JSON from fenced code blocks, bare JSON objects, or the last JSON object found in the agent's output.

### RouterDecision

```json
{
  "type": "router_existing_plan",
  "planPath": ".crack/plans/my-plan/plan.md",
  "reason": "This request extends the existing plan.",
  "confidence": 0.9,
  "warnings": []
}
```

```json
{ "type": "router_new_plan", "branchName": "feature/new-thing", "planTitle": "Add new thing", "reason": "..." }
```

```json
{ "type": "router_pause_for_pr_review", "reason": "A PR is already open for this work." }
```

### PlannerResult

```json
{ "type": "plan_written", "path": ".crack/plans/my-plan/plan.md", "summary": "Wrote 4 commit units." }
```

### CommitUnitReview

```json
{
  "type": "commit_unit_ready",
  "title": "Add feature X",
  "summary": "All tests pass. Files changed: src/x.ts.",
  "filesChanged": ["src/x.ts"],
  "confidence": 0.95,
  "handoff": {
    "summary": "Added parseFeatureX(input) with null guard.",
    "changedFiles": ["src/x.ts", "src/x.test.ts"],
    "apiNotes": "parseFeatureX(input: string) -> FeatureX | null",
    "testNotes": "added two new unit tests in src/x.test.ts",
    "riskNotes": "callers must handle null on empty input",
    "followups": ["wire parseFeatureX into router"],
    "pin": false
  }
}
```

```json
{
  "type": "commit_unit_needs_work",
  "reason": "Tests still fail in src/x.test.ts.",
  "suggestedNextStep": "Fix the null-check in x.ts line 42.",
  "handoff": {
    "summary": "",
    "changedFiles": [],
    "apiNotes": "",
    "testNotes": "",
    "riskNotes": "x.ts may regress y on null input",
    "followups": ["fix null guard before retry"],
    "pin": false
  }
}
```

The `handoff` field is optional for backward compatibility. If the agent omits it on a `commit_unit_ready`, the CLI falls back to deriving a summary-only handoff from `summary`. On `commit_unit_needs_work`, only `riskNotes` and `followups` are preserved across retries; other fields are blanked when the unit returns to pending.

### MergeAgentResult

```json
{ "type": "merge_ready", "summary": "Resolved 2 conflicts in src/x.ts." }
```

```json
{ "type": "merge_needs_work", "reason": "Conflict in src/y.ts requires human judgment." }
```

Alias types (`existing_plan`, `new_plan`, `pause_for_pr_review`) are accepted for backward compatibility.

## Write-guard policy

`src/write-guards.ts` enforces path-level write boundaries for each agent role. The CLI calls `assertWriteGuard` after the agent runs and before committing. Any violation aborts the run.

### Global denylist (all roles)

These paths are denied for every role regardless of `allowedPaths`:

| Denied prefix | Reason |
|---|---|
| `.git` / `.git/` | Never write into the git object store. |
| `.env`, `.env*` | Protect environment and secrets files. |
| `node_modules/` | Package files should not be modified by agents. |
| `dist/` | Build output is always derived; agents should not touch it. |

### Per-role rules

| Role | Allowed writes | Violation message |
|---|---|---|
| `router` | Nothing — router is read-only. | `"router is read-only"` |
| `planner` | Only the single `plan.md` path passed as `allowedPaths`. | `"planner may only write the selected plan"` |
| `implementer` | Any path not on the global denylist *and* not under `.crack/`. | `".crack is off-limits for implementer"` (in addition to the global denylist) |
| `replan` | Only the single `plan.md` path passed as `allowedPaths`. | `"replan agent may only write the selected plan"` |
| `merge` | Only the conflicted file paths passed as `allowedPaths`. | `"merge agent may only write conflicted files"` |

The implementer denial of `.crack/` is what protects `plan.md`, `log.md`, and `queue.md` from being silently rewritten by an implementer agent — the orchestrator owns those files. Replan is the only role that may rewrite a plan body, and it is constrained to the single plan it was invoked for.

## Worktree state-location rule

When `concurrency.mode: worktree` is set in `.crack/config.yaml`, `run-next` and `run-all` create a dedicated git worktree for each plan under `.crack/worktrees/<plan-id>/`. The agent's `cwd` is set to that worktree path.

**The canonical state directory (`.crack/`) never moves.** Regardless of which worktree the agent writes source files into, all reads and writes to `plan.md`, `queue.md`, `log.md`, lock files, and the inbox use the canonical repo root. This means:

- Per-plan locks live at `<repo-root>/.crack/locks/<plan-id>.md`.
- `appendPlanLog` always writes to `<repo-root>/.crack/plans/<plan-id>/log.md`.
- The write-guard diff is computed against the canonical worktree's git index.
- Worktrees are created by `WorktreeManager.ensureForPlan` and removed by `cleanupForPlan`. Both operate through `git worktree add/remove` rooted at `state.repoRoot`.

## Execution

`run-next` executes one commit unit. It prepares the branch, asks the implementer to work (passing completed-unit handoffs and previous-attempt risks as prompt memory), reviews the result, optionally runs verification commands, validates write boundaries, and then commits only the paths changed after the unit baseline. After the commit, it persists the resulting `handoff` (with `changedFiles` reconciled against the actual git diff) into `plan.md`.

`run-all` repeats `run-next` until the plan is complete or a unit reaches `needs_work`. Remote PR behavior remains opt-in unless config explicitly changes the branch mode.

`replan` folds queued requests into pending units. Completed units, their `handoff`, and their `attempt` counters are immutable; the CLI restores `plan.md` from the original snapshot if the replan agent modifies any of them.

## Safety rules

- Keep default execution single-worktree and conservative.
- Do not allow parallel plan execution unless worktree isolation is enabled.
- Do not clear queues unless replan succeeds.
- Do not commit when verification fails.
- Do not let agents write outside their role boundary.
- Do not perform destructive rollback automatically.
