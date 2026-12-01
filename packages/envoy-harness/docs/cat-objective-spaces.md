# CAT Objective spaces → envoy-harness

**Status:** research track + Wave 11 v0 implemented in `src/goal/`  
**Sources:** *Autonomy Is Causality* (Working Paper Draft 1.7, Oct 2026); *The Thermodynamics of Desire* (Companion Paper B, Draft 1.3, Oct 2026)  
**Ontology home:** [`design.en.md`](./design.en.md) §1.4 (causal circuit vs scaffolding)

This note turns the CAT research programme into harness vocabulary, a concrete
schema, and a staged implementation plan. It does **not** claim CAT physiology
is required for autonomy — only that Objective-local capacity and quiescence
reasons make long runs more honest than global brakes alone.

---

## 1. Claims we take seriously

### Paper A — Autonomy is causality

Given intelligence, autonomy is the continuing efficacy of authored interventions
on later judgment:

```text
situation → judgment → intervention | silence → consequence → changed situation → later judgment
```

Planners, memory managers, verifiers, and schedules are **scaffolding**. The
load-bearing loop is context → model → tool/result → context (`design.en.md` §1.4).

### Paper B — Thermodynamics of desire (disciplined analogy)

A living concern is more than a false proposition:

\[
\Omega_{j,t} = \langle q_{j,t},\ \rho_{j,t},\ \sigma_{j,t},\ E_{j,t} \rangle
\]

| Symbol | Meaning | Not |
|--------|---------|-----|
| \(q\) | Desired condition | A plan / step list |
| \(\rho\) | Standing (whose concern) | Urgency |
| \(\sigma\) | Semantic Entropy — retained landscape of this concern | Progress % / confidence |
| \(E\) | Local Energy — stamina for **external** intervention | Session USD / token budget |

**Local accounting (v0 numbers):** birth endowment \(E=5\), max \(10\), ε = 0.1 per
funded intervention, fresh-relevance recharge NONE/LOW/MEDIUM/HIGH → +0/+1/+2/+3.
Energy and Entropy **do not transfer** between Objectives.

**Five autonomous quiescence modes** (+ external interrupt as imposed stop):

1. **completion** — desired condition established  
2. **exhaustion** — Energy cannot fund another intervention  
3. **discretion** — chooses WAIT while still able  
4. **loss_of_standing** — no longer this resident’s concern (Aurora transfer)  
5. **semantic_equilibrium** — desire/standing/Energy remain, but no meaningful advance  
   - *satisficing* — know enough for now  
   - *causal_closure* — no bridge from available means to \(q\)  
   - *epistemic_fulfillment* — boundary recorded; WAIT / drop with Energy left  

**Anti-mitosis:** prerequisites are methods inside one sponsor. Spawning a child
must not mint a free endowment unless the new condition is independently wanted
(`still_wanted_if_parent_gone`).

**Brake ≠ rest:** `maxCostUsd` (incl. rolled-up sub-agent spend), Esc / SIGINT /
ACP cancel, `maxIterations`, and tool timeouts remain governance. Quiescence
explains *why* pursuit ended from inside the concern. `AgentResult.brake`
classifies hard aborts (`max_cost` | `user_cancel` | …) separately from Energy.

---

## 2. Gap analysis vs envoy today

| CAT idea | Before Wave 11 | After v0 |
|----------|----------------|----------|
| \(q\) | `Goal.title` / `detail` | unchanged |
| \(\rho\) | missing | `standing` + `standingNote` |
| \(\sigma\) | missing (session memory is global) | per-goal `entropy` prose |
| \(E\) | session `maxCostUsd` / `workBudget` only | per-goal `energy` tenths |
| Quiescence reason | idle / cost / Esc | `quiescence` + optional `kind` |
| Fresh relevance | — | `goal_recharge` tool |
| Anti-mitosis | soft culture | **Uniform:** `GoalStore.create` refuses `stillWantedIfParentGone=false` (tools, `Agent.createGoal`, ACP) |
| Auto loop wiring | goals not injected / not debiting tools | Wave 11.2 soft inject + debit/recharge; 11.3 sponsor on task/workflow |

Global cost ceilings stay. Objective Energy is an **orthogonal** local bound so
an unfinished desire can remain represented while intervention stamina is gone.

---

## 3. Design rules for envoy

1. **Scaffolding, not circuit.** Objective spaces sit beside Goals/schedules —
   optional via `--goals` / `enableGoals`. Removing them must not break the loop.
2. **One energetic sponsor per intervention** when debit is used; consequences
   remain global (shared FS/world).
3. **No Energy pooling / transfer / merge / split inheritance.** Dropping a goal
   destroys its unused local state.
4. **Verdict ≠ Entropy.** Verifier predictions never refill Energy; tool Facts
   may, via fresh-relevance only.
5. **Subagent budgets** remain parent-paid (`CostTracker` / `workBudget`). Child
   Objectives, if any, start at birth endowment only when explicitly adopted —
   never as a free mitosis of the parent’s USD ceiling.

---

## 4. Code map (v0)

| Piece | Path |
|-------|------|
| Constants + pure helpers | `src/goal/physiology.ts` |
| Store + Ω fields | `src/goal/store.ts` |
| Stable tool JSON / hydrate | `src/goal/view.ts` (`toGoalView`, `hydrateGoal`) |
| Model tools | `src/goal/tools.ts` (`create_goal`, `get_goal`, `update_goal`, `goal_debit`, `goal_recharge`, `goal_quiesce`) |
| Wire | `ProtocolGoal` + `toProtocolGoal` in `src/goal/wire.ts` |
| UI | Web `GoalsPanel` shows Energy / standing / quiescence |
| Tests | `test/goal-objective-space.test.ts`, `test/goal-session-roundtrip.test.ts` |

---

## 4.1 Compatibility (resolved caveats)

| Caveat | Resolution |
|--------|------------|
| Hand-built `Goal` literals missing Wave 11 fields | Use `create()` / `Agent.createGoal`, or `hydrateGoal(partial)` to fill defaults |
| Tool JSON key churn | Tools return `toGoalView(goal)` — **fixed key set**, absences are `null` |
| Quiescence with `status: active` | `defaultStatusForQuiescence` always maps reason → status |
| Persisted goals / migration | Goals remain **session in-memory** — no on-disk schema to migrate |

---

## 5. Implementation roadmap

### Wave 11.0 — schema + tools (done in this change)

- [x] Goal = Objective space fields  
- [x] debit / recharge / quiesce / anti-mitosis gate on create  
- [x] Protocol + Web panel surfaces  
- [x] Unit tests for physiology + store invariants  

### Wave 11.1 — observability

- [x] Emit `goal_physiology` trace events (`create` / `debit` / `recharge` / `quiesce` / `sponsor`)  
- [x] REPL `/goals list` prints `E=` and quiescence  
- [x] `AgentResult.lastGoalQuiescence` optional field  

### Wave 11.2 — loop soft-wiring

- [x] Inject active Goals summary into turn context (like plan/memory index)  
- [x] Soft LOW recharge after successful fact tools (bash/read/…) when model did not `goal_recharge`  
- [x] Soft ε debit after **successful** expensive local tools (skipped when task/workflow ran this iter); exhaustion → soft quiesce hint (never aborts turn)  

### Wave 11.3 — orchestration anti-mitosis

- [x] `task` / `workflow`: optional `sponsor_goal_id` (debits local Energy; refuse if unaffordable)  
- [x] Soft anti-mitosis warning when `work_budget` is set without sponsor while Objectives are active  
- [x] Still no Objective-Energy transfer across goals; USD ceilings stay separate  

### Wave 11.4 — subtraction experiments

- [x] Vitest suite: circuit-only agent (no goals) still carries purpose across tool feedback; with goals, quiescence reasons appear on `AgentResult`  


### Non-goals (near term)

- Literal thermodynamic measurement  
- Automatic Objective birth from every stalled step  
- Replacing `maxCostUsd` / sandbox / human Esc with Energy alone  
- Full CAT Workbench / Faculties port  

---

## 6. Success criteria

1. **Accounting:** with no recharge, a goal at Energy \(E\) funds at most
   \(\lfloor E / 0.1 \rfloor\) debits.  
2. **Isolation:** debit/recharge on goal A never changes Energy of goal B.  
3. **Honesty:** quiescence can be recorded while `title`’s world condition is
   still false (loss_of_standing / epistemic_fulfillment).  
4. **Mitosis:** any create path with `stillWantedIfParentGone=false` errors (store gate).  
5. **Ontology:** docs keep Objective spaces in the scaffolding column of §1.4.

---

## 7. Open research questions

- Who appraises fresh relevance — resident model, small classifier, or rules?  
- Should session USD and Objective Energy share a conversion rate, or stay dual?  
- How does Mesh / peer standing transfer map to \(\rho\) (Aurora-style)?  
- Can semantic Entropy feed compaction without becoming a second memory store?

When in doubt: prefer a smaller instrument that makes stopping **inspectable**
over a larger apparatus that only pushes the agent to continue.
