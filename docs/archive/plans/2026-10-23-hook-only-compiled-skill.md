# Hook-only Compiled Skill Implementation Plan

> **Historical implementation plan — status amended 2026-10-25.** Act-success facts and hook-only tooling were implemented; unchecked boxes below are the original task list, not the current completion ledger. Synthetic benchmark rounds did **not** pass real-skill G1. Current ordering, C2b pin drift and open S0/native/paid gates: [ROADMAP](../../ROADMAP.md#current-gate-ledger-and-amendments). Runtime authority: [SPEC §13](../../SPEC.md#13-flows). Preserve original experiment identities; do not resume this plan as authorization for paid runs.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Original goal:** act-success facts (`ok:`) in both runtimes, then a harder hook-only synthetic benchmark to develop the G1 mechanism. Real-skill G1 still requires separate evidence.

**Architecture:** `ok:` is a second way for a non-terminal step to set facts: matched on the admitted call's fields and the result text, applied on a non-error result of a call admitted under that step. A flow without `from:` has no FACT producers, so it never serializes tool execution. The lab drops all `FACT` output from the broker; the Reflex arm gets the None arm's inputs plus a flow and result injects.

**Tech Stack:** TypeScript (Bun tests, zero runtime deps), Python stdlib (Hermes port, lab tooling), `pnpm`, `uv`.

**Spec:** `docs/archive/specs/2026-10-23-hook-only-compiled-skill-design.md`

## Global Constraints

- Conformance first: a case in `conformance/*.jsonl` changes before either runtime; never edit an expectation to make one runtime pass.
- `src/types.ts` changes carry a reason in the commit message, and SPEC §13.2–13.4/§13.7 change in the same commit.
- Handlers never throw into the host; zero runtime dependencies; Windows-safe paths and CRLF-tolerant parsing.
- `sets:` path, `shared:`, `@seq` and FACT forgery rules are unchanged.
- Lab: OMP only, `zai/glm-5.3-flash`, one lane, 5 s pacing for every arm, max five starts per burst, new immutable candidate with fresh native receipts per change, no pooling, private material outside Git, every paid burst separately authorized by the owner.
- `pnpm check` green before every PR.

## Review Focus

1. A result arriving after its step changed (batched `skip alpha` + `skip beta` where the first result makes `wrap` current): the second `ok:` still applies. Pinned in Task 1 case `ok-late-result`.
2. An `ok:` call admitted under step A whose result arrives while step B is current must not apply B's lines: lines come from the admission-time step. Task 1 case `ok-admit-step`.
3. A broker failure (`isError: true`) never sets facts, including the fallback `ok: =>` line. Task 1 case `ok-error`.
4. Re-entry between admission and result discards the result. Task 1 case `ok-reentry`.
5. A flow with no `from:` must not refuse a batch of four calls as "in flight". Task 1 case `ok-no-serialize`.

---

### Task 1: Conformance cases for `ok:` (RED in both runtimes)

**Files:**
- Create: `conformance/flows/act-ok.md` (a 3-step flow: `open` sets `stage` via `ok:` with a `text~` condition and a fallback; `work` with per-target `ok:` lines; `wrap`; terminal `end`; no `from:`)
- Modify: `conformance/flows.jsonl`, `conformance/flow-check.jsonl`, `conformance/README.md` (document `ok:`)

**Interfaces:** Produces the fixture and case ids used by Tasks 2–3.

- [ ] **Step 1: Add `flows.jsonl` cases**, each in the existing `{"id","files","steps":[{signal,expect}]}` shape: `ok-first-match` (condition order: `"end": true` beats the fallback), `ok-error`, `ok-admit-step`, `ok-late-result`, `ok-reentry`, `ok-no-serialize` (four tool signals before any result: no `block`), `ok-out-of-turn` (a call matching another step's act is blocked with the current body, unchanged behavior).
- [ ] **Step 2: Add `flow-check.jsonl` load cases:** `ok` + `sets:` on one step → `flow: step <name>: use sets: or ok:, not both`; undeclared value → `flow: step <name>: ok assigns undeclared "<fact>=<v>"`; a step using `sets:` with no `from:` → existing `## facts needs a from: tool matcher`; a flow using only `ok:` and no `from:` → loads, check ok.
- [ ] **Step 3: Run** `bun test test/conformance.test.ts` and `uv run --project hermes python -m pytest hermes/tests/test_conformance.py -q`. Expected: the new ids FAIL in both.
- [ ] **Step 4: Commit** `test(conformance): act-success facts (ok:) cases, red`.

### Task 2: TypeScript runtime and SPEC

**Files:**
- Modify: `src/types.ts` (`FlowStep`, `Flow`), `src/core/flow.ts` (parse `:276-281`, `checkFlow`), `src/omp/flow-runtime.ts` (tool binding `:162-202`, result intake `:228-261`), `docs/SPEC.md` §13.2–13.4, §13.6, §13.7
- Test: `test/conformance.test.ts` (existing replay), `test/core/flow.test.ts`

**Interfaces:**
- Produces: `interface FlowOk { when: Matcher[]; assign: Record<string, string> }`; `FlowStep.ok: FlowOk[]` (empty when the step uses `sets:`); `Flow.from?: Matcher`; binding keeps `step` (admission-time step name) as today.

- [ ] **Step 1: Parse.** `ok: [<cond>, …] => <fact>=<value>, …`; split on the first `=>`; conditions are §2 matchers over `tool|command|path|text` (comma-AND, empty = always); assignments name declared facts and declared values, no repeats. Load errors as in Task 1 Step 2. `from:` required only if some step has `sets:`.
- [ ] **Step 2: Check.** In `checkFlow`, a step with `ok:` contributes one transition per line (its assignments) plus "no effect"; `sets:` steps unchanged.
- [ ] **Step 3: Tool binding.** Serialization (`pending`/`exclusive`) runs only when `f.from` is defined. Act matching and out-of-turn blocks unchanged.
- [ ] **Step 4: Result intake.** For a bound call whose admission step has `ok:` lines: skip on host error or a different run; otherwise evaluate that step's lines in order against the recorded call fields plus result `text` (normalized by `flowResultText`); apply the first match's assignments atomically, log a `facts` row, reset `stuck`, `save`. No match: nothing, no `reject`. Not gated on the step still being current.
- [ ] **Step 5: SPEC** §13.2 grammar, §13.3 load rules, §13.4 `ok:` intake rule (text from design Part 1), §13.6 "serializes only flows with `from:`", §13.7 transitions.
- [ ] **Step 6: Run** `bun test`. Expected: all Task 1 ids PASS in TS; Hermes still red.
- [ ] **Step 7: Commit** `feat(flow): act-success facts (ok:)` with the `types.ts` reason line: "FlowStep.ok and optional Flow.from: facts from a step's own act result, ROADMAP Phase 3".

### Task 3: Hermes port

**Files:** Modify `hermes/reflex_hermes/flow.py` (parse `:261`, `check_flow`), `hermes/reflex_hermes/runtime.py` (binding, intake). Test: `hermes/tests/test_conformance.py`.

- [ ] **Step 1:** Mirror Task 2 Steps 1–4 with identical error strings.
- [ ] **Step 2: Run** `pnpm check`. Expected: Bun, Hermes, guard, workflow suites and build all green.
- [ ] **Step 3: Commit** `feat(hermes): act-success facts (ok:) parity`; open the PR (Refs #150), land through the queue with a PR-event OCR (`ocr-rerun` label).

### Task 4: Lab material v2 (outside Git)

**Files** (in `<lab-workspace>/complex-workflow-hook-v1/material/`, copied from `complex-workflow-shared-v1/material/`):
- Modify: `workflow.py` (delete `fact_lines` and the `@seq` print `:354-356`; wrap load→persist in a stdlib lock: `os.open(lock, O_CREAT|O_EXCL)` retry loop, 10 s cap, exit 2 on timeout), `cases.json` (harder cases), `score.py` (only if the new events need it)
- Create: `flow.md` (design Part 2 sketch, no `ttl`), `injects/variant-strict.md`, `injects/variant-carry.md`, `injects/validity.md` (`on: result`, `once: session`, `match: text~"policy_variant": "strict"` etc.)
- Delete: `residual.md`

- [ ] **Step 1:** `pnpm flow:check <flow.md>` → `ok`, every step reachable.
- [ ] **Step 2:** Broker self-check: replay each case's `canonical_commands` through `workflow.py` and `score.py`; expect `correct: true` and no `FACT` line in any output.
- [ ] **Step 3: Harder cases.** ≥15 envelopes in the 2 high and 2 medium dev cases; a lost ack and a replay each in the last third; one in-envelope dependency chain of length 3; carry/strict contrast both ways. Regenerate `canonical_commands` with the reference solver.
- [ ] **Step 4:** Record sha-256 of every file in `candidate-history.md`.

### Task 5: Runner, acceptance and telemetry

**Files:** Modify `scripts/complex-workflow/run_omp.py` (`ARM_SOURCE`, `MATERIAL_FILES`, `:547`, `:584-590`, stage reflex-home with `flow.md` + `injects/*.md`), `scripts/complex-workflow/native_acceptance.py` and `check_omp_native.py` / `check_omp_reflex_batch.py` (replace FACT scenarios), `scripts/complex-workflow/efficiency.py` (context load), `scripts/complex-workflow/dev_burst.py` (`assignments_for`). Test: `scripts/complex-workflow/tests/`.

**Interfaces:** Produces `context_load(arm, deliveries, model_calls) -> {"resident_bytes_sum": int, "delivered_bytes": int}` in `result['efficiency']` and `efficiency_by_arm`.

- [ ] **Step 1: Tests first:** reflex arm gets no `COMPLEX_POLICY_FILE` and `system-content.md == SOUL.md`; `context_load` for Full = `len(policy) * calls`, for Reflex = Σ over calls of bytes delivered before that call; `assignments_for` orders arms by a seeded shuffle of `(experiment_id, burst, repeat)`, independent of stratum.
- [ ] **Step 2:** Implement; delete `residual.md` from `MATERIAL_FILES` and `reflex` from `ARM_SOURCE`.
- [ ] **Step 3: Native scenarios** (zero providers): `ok_intake`, `batched_writes` (4 calls in one response, none refused), `advance_blocked`, `replay_mutation_blocked`, `reconcile_after_unknown_ack`. Remove `sequential_fact_delivery`, `batched_fact_delivery`, `batched_reconcile_delivery`; guard scenarios unchanged.
- [ ] **Step 4:** `pnpm check` and `uv run python -m pytest scripts/complex-workflow/tests -q` green; commit; PR; land.

### Task 6: Candidate, screening and bursts (owner authorization per burst)

- [ ] **Step 1:** Build candidate `hook-v1-<date>` from the landed commit (source zip, bundle, material zip); stage remotely; record pins.
- [ ] **Step 2:** Native acceptance 14/14 (9 guard + 5 new); bind receipts; confirm v13 receipts are rejected.
- [ ] **Step 3 (authorize):** Screening: Full and None only, 5 runs each on the new high case. Pass: Full fails ≥1 and None fails more than Full. Fail: record it; G1 is then judged on cost only.
- [ ] **Step 4 (authorize each):** Five-arm bursts, 3 repeats × 2 cases, randomized order. Review each with `review_burst`; stop on infrastructure failure.
- [ ] **Step 5:** Judge G1: Reflex success no worse than Full by >1 in 10, obligations met in ≥ as many runs, context load ≤70% of Full. Record in `reflex-lab` (`docs/lab/complex-workflow.md`) and ROADMAP Phase 1 via a docs PR; comment on #150.

### Task 7 (after Task 6 reports): real skill

- [ ] Pick the most-read numbered-procedure `SKILL.md` in the frozen harvest corpus; compile by hand with the recipe; three-arm lab (full skill, compiled, none) with H4-compliant tasks. Separate plan once Task 6 reports.
