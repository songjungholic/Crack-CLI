# Crack CLI Context Memory 개선 계획

## 1. Summary

Crack의 목표를 "긴 Codex 세션 유지"가 아니라 **"Codex는 무상태(stateless) helper로 두고, Crack이 외장 메모리를 운영해 새 Codex 세션마다 필요한 맥락을 재주입한다"**로 재정의한다.

상태 저장소는 기존 원칙대로 `.crack/plans/<plan>/plan.md` frontmatter (schema v2)로 유지하며, modernization spec Phase 2(frontmatter) · Phase 3(structured agent output) · Phase 4(verify) 위에 progressive enhancement로 얹는다. 1차 범위는 3개 PR로 분할한다: PR A(schema & lifecycle), PR B(prompt memory & replan), PR C(dashboard/config/docs).

## 2. Architecture

```mermaid
flowchart LR
    User[User submit] --> Planner
    Planner --> PlanMd["plan.md frontmatter v2"]
    PlanMd --> Implementer
    Implementer --> Codex["fresh codex session"]
    Codex --> Review["review JSON commit_unit_ready"]
    Review --> Verify
    Verify -->|pass| Commit
    Verify -->|fail| Implementer
    Commit --> Handoff["persist handoff to frontmatter"]
    Handoff --> PlanMd
    PlanMd -->|next unit prompt| Implementer
    Replan -->|read-only| PlanMd
```

핵심 invariants:

- handoff는 **commit 성공 시점에만 persist**한다. verify 중간 retry 단계의 partial handoff는 저장되지 않는다.
- `changed_files`는 agent 자가신고(self-report) 금지. orchestrator가 `git diff --name-only` (modernization spec Phase 10 write-guards 결과)로 채운다.
- Replan agent는 completed unit의 handoff를 **read-only context**로만 받고, 수정 권한은 없다.

---

## 3. Schema v2 (PR A 범위)

### 3.1 PlanState frontmatter 확장

`schema_version: 2`로 올린다. v1 plan은 마이그레이션 없이 그대로 읽히고, 누락된 v2 필드는 빈/기본값으로 normalize한다.

### 3.2 CommitUnitState 추가 필드

```ts
export type CommitUnitState = {
  id: number;
  title: string;
  status: CommitUnitStatus;
  commit?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  reason?: string | null;
  attempt?: number;
  handoff?: HandoffState | null;
};

export type HandoffState = {
  summary?: string;
  changed_files?: string[];
  api_notes?: string;
  test_notes?: string;
  risk_notes?: string;
  followups?: string[];
  pin?: boolean;
};
```

필드 의도:

- `summary` — 한 줄 요약 (legacy summary 호환)
- `changed_files` — `git diff --name-only`로 orchestrator가 채움
- `api_notes` — 다음 unit이 알아야 할 API/계약 변경
- `test_notes` — 추가/변경된 테스트와 그 의도
- `risk_notes` — 남은 위험과 known issue
- `followups` — 후속 unit에서 처리해야 할 것
- `pin` — budget 무관 강제 보존 (planner가 결정)

### 3.3 Handoff 작성 권한 매트릭스

| 필드 | 작성 주체 | 비고 |
|---|---|---|
| `changed_files` | orchestrator | `git diff --name-only HEAD~1` (agent JSON에 있어도 무시) |
| `summary` | implementer agent | review JSON `handoff.summary` |
| `api_notes` | implementer agent | "추측 금지, 실제 변경만" 가드 문구를 review prompt에 강제 |
| `test_notes` | implementer agent | |
| `risk_notes` | implementer agent | `needs_work`에서도 저장 |
| `followups` | implementer agent | `needs_work`에서도 저장 |
| `pin` | planner agent | plan 작성/replan 시 결정 가능 |

---

## 4. Handoff data model & lifecycle (PR A 범위)

### 4.1 상태 전이별 handoff 정책

| 전이 | handoff 처리 |
|---|---|
| `pending → running` | no-op |
| `running → done` (verify pass + commit) | 전체 handoff persist |
| `running → skipped` | `summary`만 저장, 나머지 빈 값 |
| `running → needs_work` | `risk_notes` / `followups`만 저장. `summary` / `api_notes` / `test_notes`는 비움. `attempt += 1` |
| `needs_work → running` (retry-unit) | 기존 handoff는 유지 (다음 attempt prompt에서 "previous attempt risks"로 주입) |
| `done → rolled_back` (rollback-unit) | handoff 유지하되 `risk_notes`에 `"rolled back: <reason>"` append |
| Replan | completed unit handoff 절대 수정 불가. 위반 시 fail + queue 보존 |

### 4.2 agent-protocol 변경

`commit_unit_ready` JSON에 선택 필드 `handoff`를 추가한다.

```json
{
  "type": "commit_unit_ready",
  "title": "Add dashboard command",
  "summary": "Implemented CLI dashboard rendering.",
  "warnings": [],
  "confidence": 0.86,
  "handoff": {
    "summary": "...",
    "api_notes": "...",
    "test_notes": "...",
    "risk_notes": "...",
    "followups": ["..."]
  }
}
```

- legacy response(handoff 없음)는 기존 `summary`를 `handoff.summary`로 fallback.
- malformed handoff(예: `followups`가 string 단일)는 reject하지 않고 안전한 default로 normalize 후 warning만 기록.
- `changed_files`는 JSON에 있어도 무시한다. orchestrator가 `git diff --name-only HEAD~1`로 덮어쓴다.

### 4.3 영향 파일

- [src/plan-state.ts](src/plan-state.ts) — schema v2 type, parser/normalizer
- [src/frontmatter.ts](src/frontmatter.ts) — handoff serialization
- [src/agent-protocol.ts](src/agent-protocol.ts) — handoff parse + legacy fallback + malformed normalize
- [src/implementer.ts](src/implementer.ts) — `markUnitStatus` 통합, lifecycle 정책 enforcement, `changed_files` 주입

---

## 5. Prompt injection & budget (PR B 범위)

### 5.1 prompt 구조

`buildImplementationPrompt`에 두 섹션을 추가한다.

```
## Completed unit handoffs (read-only context)
- Unit 1 "Add reader":
  - api_notes: ...
  - risk_notes: ...
  - followups: ...
- Unit 2 "...":
  ...

## Previous attempt risks (this unit, attempt N)
- risk_notes: ...
- followups: ...
```

- "Completed unit handoffs"는 현재 unit보다 앞선 `done` / `skipped` unit의 handoff만 포함.
- "Previous attempt risks"는 현재 unit의 `attempt > 0`일 때만 포함 (`retry-unit`로 진입한 경우).
- `plan.md` 본문 전체는 기존처럼 함께 첨부한다.

### 5.2 Budget & eviction

- 단위는 **chars** (Codex token ≈ char/4 근사). bytes 단위는 한국어/JSON mix에서 의미가 흐려져 사용하지 않는다.
- 기본 `memory.max_prompt_chars: 32000` (대략 8k token).
- 초과 시 eviction은 **FIFO가 아니라 카테고리 priority** 기준으로 적용한다. 초반 unit의 결정이 후반보다 보통 더 중요하므로 시간순 FIFO 금지.

eviction 우선순위 (높을수록 끝까지 보존):

1. `pin: true` 인 handoff 전체 — 무조건 보존
2. `api_notes` — 후속 unit의 전제가 되는 API/계약
3. `risk_notes` — 회귀 방지
4. `followups` — 명시적 TODO
5. `summary` — 요약
6. `test_notes` — 가장 먼저 제거

budget을 초과하면 (6) → (5) → (4) → (3) → (2) 순으로 **필드 단위**로 제거한다. (1)은 절대 제거하지 않는다. 필드 일부만 들어가는 경우 truncated 표시(`…`)와 함께 보존하지 않고 전체 제거.

### 5.3 CLI override

- `run-next --no-memory` / `run-all --no-memory`: 해당 실행에서만 handoff 주입을 끈다. 회귀 격리(memory 때문인지 본질 문제인지 분리) 용도의 escape hatch.
- `memory.enabled: false` config로 영구 비활성화도 가능.

### 5.4 영향 파일

- [src/implementer-agent.ts](src/implementer-agent.ts) — `buildImplementationPrompt`
- [src/cli.ts](src/cli.ts) — `--no-memory` flag wire-up (run-next / run-all)
- 새 helper: `src/memory-prompt.ts` (build / evict / serialize)

---

## 6. Replan context (PR B 범위)

### 6.1 Read-only 주입

Replan agent prompt에 completed unit handoff를 **read-only context**로 함께 전달한다.

```
## Completed units (immutable, do not change)
- Unit 1 status=done commit=abc123
  api_notes: ...
  followups: ...
- Unit 2 status=done commit=def456
  ...

## Pending units (mutable)
- Unit 3 ...
- Unit 4 ...

## Queue (to fold in)
- ...
```

이렇게 해야 queue를 pending unit으로 fold할 때 이미 결정된 API와 모순되지 않게 재구성할 수 있다.

### 6.2 Invariant enforcement

- Replan 결과에서 completed unit의 `id`, `title`, `commit`, `status`, `handoff` 중 하나라도 변경되면 reject.
- reject 시 queue는 비우지 않고 보존.
- `log.md`에 reject 사유와 invariant diff 요약 기록.

### 6.3 영향 파일

- [src/replan-agent.ts](src/replan-agent.ts) — prompt에 handoff context 추가
- [src/replan.ts](src/replan.ts) — invariant validator

---

## 7. Dashboard / Config / Docs (PR C 범위)

### 7.1 `.crack/config.yaml` 추가 필드

```yaml
memory:
  enabled: true
  max_prompt_chars: 32000
  eviction: priority    # priority | fifo (default: priority)

planning:
  max_unit_body_chars: 6000
  max_units: 8
  warn_only: true       # 1차 hard fail 금지

state:
  schema_version: 2
  handoff_size_warn_chars: 16000
```

기본값은 기존 동작과 호환되도록 memory를 켠 상태로 두고, 모든 위반은 1차에서 **warning only**. hard fail은 추후 옵션화한다.

### 7.2 Dashboard warning 표시

각 active plan에 대해 다음을 표시한다:

- handoff coverage: `done`/`skipped` 중 handoff가 채워진 unit 수 (예: `handoffs: 3/5`)
- oversized unit body: `planning.max_unit_body_chars` 초과 unit ID 목록
- missing handoff: `done`인데 handoff가 비어 있는 unit ID
- oversized frontmatter: `state.handoff_size_warn_chars` 초과 시

각 warning은 `suggested_action`을 동봉한다:

| warning | suggested_action |
|---|---|
| oversized unit | `crack replan`으로 unit 분할 또는 unit body 수동 단축 |
| missing handoff | 다음 `run-next` 시 자동 보강 시도. 강제하려면 `retry-unit` |
| oversized frontmatter | `crack replan`으로 plan 분할 검토 |

JSON dashboard에도 동일 정보 노출:

```json
{
  "plan_id": "plan_20260513_001",
  "memory": {
    "enabled": true,
    "handoffs": { "done": 3, "total": 5 },
    "warnings": [
      {
        "kind": "oversized_unit",
        "unit_id": 4,
        "size_chars": 8200,
        "limit_chars": 6000,
        "suggested_action": "Run `crack replan` to split, or shorten unit body manually."
      }
    ]
  }
}
```

`warnings[].kind` enum: `oversized_unit | missing_handoff | oversized_frontmatter`.

### 7.3 Docs / Skill 갱신

- [docs/workflow-design.md](docs/workflow-design.md) — schema v2, handoff lifecycle, priority eviction, replan invariants 문서화
- [docs/config.md](docs/config.md) — `memory.*`, `planning.*`, `state.handoff_size_warn_chars` 필드 참조
- [skills/crack-cli/SKILL.md](skills/crack-cli/SKILL.md) — Codex가 `run-next --verify`를 기본 운영 흐름으로 사용하고, 매 단계 dashboard warning을 확인하라는 규칙 추가
- [readme.md](readme.md) — "Plan Frontmatter" 섹션을 schema v2 기반으로 업데이트, "Context Memory" 항목 신설

### 7.4 영향 파일

- [src/config.ts](src/config.ts) — memory/planning/state.handoff_size_warn_chars 필드
- [src/dashboard.ts](src/dashboard.ts) — text/JSON warning 출력
- 위 문서 파일들

---

## 8. Test plan

### 8.1 PR A 테스트

`plan-state`:

- v1 plan을 읽으면 handoff가 빈 값으로 normalize되는지
- v2 plan handoff가 read/write roundtrip에서 보존되는지
- `markUnitStatus(done)`이 handoff 전체를 persist하는지
- `markUnitStatus(needs_work)`이 `summary`/`api_notes`/`test_notes`는 비우고 `risk_notes`/`followups`는 보존하는지
- `markUnitStatus(skipped)`이 `summary`만 저장하는지
- `markUnitStatus(rolled_back)`이 handoff를 유지하고 `risk_notes`에 rolled back 사유를 append하는지
- `attempt` 카운터가 `needs_work` 시 증가하는지

`agent-protocol`:

- `commit_unit_ready` JSON에서 handoff parse
- handoff 없는 legacy response는 `summary`를 `handoff.summary`로 fallback
- malformed handoff(예: `followups: "string"`)는 reject 없이 default normalize + warning
- `changed_files`가 JSON에 있어도 무시되고 `git diff --name-only` 결과로 덮어쓰여지는지

lifecycle commands:

- `retry-unit`이 `attempt`를 증가시키고 기존 handoff를 유지하는지
- `rollback-unit`이 handoff를 유지하고 `risk_notes`에 표시하는지

### 8.2 PR B 테스트

`buildImplementationPrompt`:

- done/skipped unit의 handoff가 다음 unit prompt에 포함되는지
- 현재 unit과 그 이후 unit의 handoff는 포함되지 않는지
- `attempt > 0`이면 "Previous attempt risks" 섹션이 추가되는지
- `max_prompt_chars` 초과 시 priority order로 필드가 제거되는지 (test_notes → summary → followups → risk_notes → api_notes)
- `pin: true`인 handoff는 budget 초과해도 보존되는지
- `run-next --no-memory` 시 두 섹션 모두 누락되는지
- `memory.enabled: false` config가 동일 효과인지

`replan`:

- Replan agent prompt에 completed handoff가 read-only로 포함되는지
- Replan 결과가 completed unit의 `id`/`title`/`commit`/`status`/`handoff`를 수정하면 reject되고 queue가 보존되는지
- Replan 결과가 pending unit만 변경하면 통과하는지

### 8.3 PR C 테스트

`config`:

- `memory.*` / `planning.*` / `state.handoff_size_warn_chars` 기본값
- 사용자 override가 기본값을 덮어쓰는지

`dashboard`:

- text 출력에 handoff coverage가 보이는지
- oversized unit / missing handoff / oversized frontmatter warning 각각 `suggested_action` 동봉
- `--json` 출력 schema 안정성 (warning `kind` enum 검증)

통합:

- 각 PR에서 `npm test` 통과
- 각 PR에서 `npm run build` 통과

---

## 9. PR 분할 요약

| PR | 범위 | 핵심 파일 | 의존 |
|---|---|---|---|
| PR A | Schema v2 + handoff lifecycle + agent-protocol JSON | `plan-state.ts`, `frontmatter.ts`, `agent-protocol.ts`, `implementer.ts` | 없음 |
| PR B | Prompt memory injection + budget + replan context + `--no-memory` | `implementer-agent.ts`, `replan-agent.ts`, `replan.ts`, `cli.ts`, 새 `memory-prompt.ts` | PR A |
| PR C | Dashboard warning + config + docs + skill | `config.ts`, `dashboard.ts`, docs/* | PR A, PR B |

각 PR은 독립적으로 `npm test` / `npm run build` 통과해야 하고, 사용자 입장에서 기능 회귀가 없어야 한다 (CLI 명령 동일, 기본 동작 동일).

---

## 10. Risk & rollout

- 1차에서는 **hard fail 없음**. 모든 budget / size 위반은 warning only (`planning.warn_only: true` 기본값).
- `memory.enabled: true` 기본값이지만, `run-next --no-memory`로 즉시 비활성 가능. 회귀 격리용 escape hatch를 처음부터 둔다.
- schema v1 plan은 migration command 없이 계속 동작 (parser 측 normalize).
- handoff는 **verify 통과 + commit 성공 시점에만 persist**. verify 중간 retry에서 partial handoff persist는 금지. 코드 주석과 문서 양쪽에 명시.
- modernization spec Phase 10의 write-guards가 아직 없다면, PR A에서는 `git diff --name-only HEAD~1`만 사용하고 write-guards 도입 후 결과를 재사용한다.

---

## 11. Assumptions / Non-goals

### 11.1 Assumptions

- 저장 위치는 `plan.md` frontmatter로 고정 (별도 파일 분리 없음).
- 핵심 운용 흐름은 `submit → dashboard → run-next --verify → dashboard → open-pr/merge` 그대로 유지.
- modernization spec Phase 2~4가 이미 적용된 상태를 전제. 미적용 부분은 본 계획의 사전 작업으로 한다.

### 11.2 Non-goals (1차 범위 밖)

- handoff를 `handoffs.yaml` 같은 별도 파일로 분리 — 1차는 frontmatter 유지, 비대화는 warning만.
- token-aware tokenizer 도입 — char/4 근사 사용.
- 자동 oversized-unit 분할 — 사용자가 `crack replan` 또는 수동 처리.
- 멀티 plan간 cross-plan handoff 공유 — plan 내부로 한정.
- handoff 자동 hard-fail / abort — 1차는 warning only.
