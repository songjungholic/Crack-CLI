# Crack CLI Config

Crack loads configuration from `.crack/config.yaml` first, then `.crackrc.yaml`. If neither file exists, built-in defaults preserve the current CLI behavior.

```yaml
default_branch: main
branch_prefix: codex/
branch_mode: local

agent:
  command: codex
  extra_args: []

verify:
  enabled: false
  commands: []
  max_fix_attempts: 1

concurrency:
  mode: single-worktree
  max_parallel_plans: 1

locks:
  mode: conservative
  max_open_prs: 1

memory:
  enabled: true
  max_prompt_chars: 32000
  eviction: priority

planning:
  max_unit_body_chars: 4000
  max_units: 8
  warn_only: true

state:
  schema_version: 2
  handoff_size_warn_chars: 4000
```

## Behavior

- CLI flags override config where both exist.
- `branch_mode: local` keeps remote PR behavior opt-in for `run-next`, `run-all`, and `merge`.
- `verify.enabled: true` runs configured commands before Crack commits implementation changes.
- `concurrency.mode: worktree` makes plan execution use `.crack/worktrees/<plan-id>` when a plan can be resolved.
- `locks.mode: conservative` keeps the legacy global `.crack/pr-lock.md`; `per-plan` writes locks under `.crack/locks/`.
- `memory.enabled: true` injects completed-unit handoffs and previous-attempt risks into the implementer and replan prompts. Pass `--no-memory` to disable for a single invocation, or set `memory.enabled: false` to disable globally.
- `memory.max_prompt_chars` caps the rendered handoff section. Excess content is evicted per `memory.eviction`. `priority` (default) drops less critical fields first and preserves pinned units; `fifo` drops the oldest unit first.
- `planning.max_unit_body_chars` and `planning.max_units` are advisory limits for plan size. With `planning.warn_only: true`, the dashboard surfaces a warning but the CLI still proceeds; flip it to `false` to make the planner fail loudly.
- `state.handoff_size_warn_chars` is the per-unit handoff size that triggers an `oversized_handoff` dashboard warning. Raise it if your handoffs are intentionally large.
