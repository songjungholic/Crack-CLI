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

### Plan frontmatter schema (v1)

```yaml
---
schema_version: 1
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
---
# Plan: Short plan title

Branch: feature/my-plan
...
```

Legacy plans (no frontmatter) are read by parsing `Branch:` and `### Commit N:` headings from the body. Unit completion is inferred from `Completed commit unit N` entries in `log.md`.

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
  "confidence": 0.95
}
```

```json
{
  "type": "commit_unit_needs_work",
  "reason": "Tests still fail in src/x.test.ts.",
  "suggestedNextStep": "Fix the null-check in x.ts line 42."
}
```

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

`run-next` executes one commit unit. It prepares the branch, asks the implementer to work, reviews the result, optionally runs verification commands, validates write boundaries, and then commits only the paths changed after the unit baseline.

`run-all` repeats `run-next` until the plan is complete or a unit reaches `needs_work`. Remote PR behavior remains opt-in unless config explicitly changes the branch mode.

## Safety rules

- Keep default execution single-worktree and conservative.
- Do not allow parallel plan execution unless worktree isolation is enabled.
- Do not clear queues unless replan succeeds.
- Do not commit when verification fails.
- Do not let agents write outside their role boundary.
- Do not perform destructive rollback automatically.
