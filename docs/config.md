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

state:
  schema_version: 1
```

## Behavior

- CLI flags override config where both exist.
- `branch_mode: local` keeps remote PR behavior opt-in for `run-next`, `run-all`, and `merge`.
- `verify.enabled: true` runs configured commands before Crack commits implementation changes.
- `concurrency.mode: worktree` makes plan execution use `.crack/worktrees/<plan-id>` when a plan can be resolved.
- `locks.mode: conservative` keeps the legacy global `.crack/pr-lock.md`; `per-plan` writes locks under `.crack/locks/`.
