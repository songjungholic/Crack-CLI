# Crack CLI Baseline Audit

Baseline checked on 2026-05-13 from `Royaltyprogram/Crack-CLI` commit `3d034bd`.

## Commands

- `npm install`: passed, 0 vulnerabilities.
- `npm run build`: passed.
- `npm test`: passed, 63 tests.
- `node dist/src/cli.js --help`: passed and listed the existing command set.

## Current Architecture

Crack CLI is a TypeScript Node CLI with manual argument parsing in `src/cli.ts`. State is stored in `.crack/` Markdown files:

```text
.crack/
  inbox.md
  pr-lock.md
  plans/<plan>/
    plan.md
    queue.md
    log.md
```

The active workflow is Router -> Planner -> Implementer -> optional PR/Merge. Codex agents are invoked through `codex exec`, and Crack owns git branch preparation, staging, and commits.

## Command Matrix

- `init`: creates `.crack/` and `inbox.md`.
- `submit` / `route`: sends requests to inbox, an existing plan queue, or a new plan.
- `dashboard`: renders state and git status.
- `run-next`: implements one commit unit and commits source changes.
- `run-all`: repeats `run-next` until completion or `needs_work`.
- `open-pr`: opens a draft PR in remote mode or records local completion.
- `merge`: merges a completed plan locally or through GitHub PR mode.
- `pr-check`: checks the global PR lock.
- `drain`: re-routes inbox requests.
- `set-pr-lock` / `clear-pr-lock`: manually manage the global lock.

## Primary Risks

- Plan progress relies on Markdown headings and `Completed commit unit N` log text.
- Router, planner, implementer, and merge agents use fragile one-line final responses.
- All git execution uses one checkout by default, which blocks safe parallel execution.
- `queue.md` is a backlog, not an executable replan workflow.
- Verification is agent-judgment based unless users run tests manually.
- Agent write boundaries are prompt-only without path validation.

## Modernization Direction

The implementation should keep Markdown readable and backward compatible while adding typed config, plan frontmatter, structured agent protocol parsing, optional verify gates, guarded replan/lifecycle commands, optional worktree isolation, per-plan locks, JSON dashboard output, and write guard validation.

## Modernization Status

All 10 phases from `crack_cli_modernization_spec.md` are functionally implemented. The test baseline is **82 tests** (all passing as of 2026-05-13).

| Phase | Title | Status | Key artifacts |
|---|---|---|---|
| 0 | Baseline audit | Done | `docs/audit.md` (this file) |
| 1 | Docs / config stabilization | Done | `src/config.ts`, `docs/config.md` |
| 2 | Plan schema / frontmatter | Done | `src/frontmatter.ts`, `src/plan-state.ts` |
| 3 | Structured agent output protocol | Done | `src/agent-protocol.ts`, updated agent files |
| 4 | Verification pipeline | Done | `src/verify.ts`, `--verify` flag on `run-next`/`run-all` |
| 5 | Queue replan | Done | `src/replan.ts`, `src/replan-agent.ts`, `crack replan` |
| 6 | Retry / skip / rollback UX | Done | `src/lifecycle.ts`, `crack retry-unit`, `skip-unit`, `mark-unit-done`, `rollback-unit` |
| 7 | Per-plan git worktree isolation | Done | `src/worktree.ts`, `crack worktree ensure\|list\|cleanup` |
| 8 | Plan-aware PR lock | Done | `src/locks.ts`, per-plan lock files under `.crack/locks/` |
| 9 | Dashboard JSON / TUI | Done | `dashboard --json`, `dashboard --watch`, `src/dashboard.ts` |
| 10 | Agent write guards | Done | `src/write-guards.ts`, `assertWriteGuard` called in `run-next` |

### Known gaps (planned follow-ups)

These correctness issues were identified after the initial implementation and are tracked in `crack_cli_followups_741395cc.plan.md`:

- **C1** — Verify-failure context is not fed back to the implementer on retry (`src/implementer.ts`).
- **C2** — Implementer write guard does not deny `.crack/` paths; a misbehaving agent could overwrite `plan.md` or `log.md`.
- **C3** — Replan has no write guard; `"replan"` is not yet a recognized `AgentRole` in `src/write-guards.ts`.
- **C4** — `DashboardSnapshot` exports both `schema_version` and `schemaVersion`; the camelCase alias should be removed.
