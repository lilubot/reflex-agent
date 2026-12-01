# Hook-only compiled skill: benchmark and act-success facts

Status: historical design, 2026-10-23; status amended 2026-10-25. Act-success facts and hook-only tooling are implemented; synthetic rounds are mechanism development, not a real-skill G1 pass. This superseded the residual-policy Reflex arm for its named experiments, not every future comparator. [SPEC §13](../../SPEC.md#13-flows) owns shipped behavior; [ROADMAP](../../ROADMAP.md#current-gate-ledger-and-amendments) owns current ordering and open S0/native/paid/C2b gates. Original result/pin narratives below remain historical.

## Why

Reflex is a hook system. It acts at the moment of a tool call, a tool result or a stop, and it costs context only when it fires. A skill compiled for Reflex should therefore move its content out of the prompt and into hooks.

The complex-workflow lab did not test that. Its Reflex arm carried `residual.md` (2.8 KB, most of the policy) plus a flow (2.4 KB) on top. That made it "Compact plus flow overhead". The flow then forced every write command into its own model response, which set a floor on model calls: 41 on `dev-high-strict-01` (Reflex used exactly 41; Full used 28) and 22 on `dev-low-strict-01` (Reflex used 21; Full used 16). The broker also printed `FACT` lines written for Reflex, which real tools do not do. Full was correct in every run, so the arm Reflex had to beat never failed, and Reflex could at best tie on quality while paying in rounds.

This design fixes the test, not the runtime's purpose.

## The compile recipe

A skill is split by when each piece is needed:

| Skill content | Becomes | Costs context |
|---|---|---|
| Invariants ("never X while Y") | Flow act matchers: a call that matches another step's act is blocked with the current step's body | Only when a call is blocked |
| Procedure (ordered steps) | Flow steps; each body (≤400 chars) is delivered when its step becomes current | Once per step change |
| Judgment needed at a known moment | `on: result` injects matched on the tool output that creates the moment, `once: session` | Once, when the moment first occurs |
| Reference that cannot be timed | Slim skill (prompt) | Every call |

The hook-only arm has no slim skill. If some content cannot be timed, that is a finding, not a reason to move the policy back into the prompt.

Limits that shape the recipe (SPEC §13.3): guards never compare or count, so the model still makes every disposition decision; Reflex delivers the rule at the moment and refuses what the flow can prove is out of order. Per-repository invariants that would need one step per repository (such as "inspect this repository before merging it") stay as delivered knowledge, not enforcement.

## Goals

1. A hook-only Reflex arm with exactly the None arm's inputs: the case prompt ("Execute the custom batch workflow."), `SOUL.md`, and no policy retrieval. All policy arrives through hooks.
2. Act-success facts (ROADMAP Phase 3): a successful call sets facts, so the task tool prints nothing for Reflex.
3. A synthetic task in which the Full arm plausibly fails, then the same recipe applied to one real skill.
4. Measurements that answer gate G1: correctness, obligations met, and context load, over repeated runs.

## Non-goals

- The `compile:skill` compiler (Phase 2). This design produces the hand-compiled reference it will be checked against.
- New hook kinds, computed guards, budget changes, or mining changes.
- Changing the other four arms' content.

## Anti-goals

Any of these makes the work a failure even if the numbers look good:

- The Reflex arm's prompt grows back into a policy.
- The task tool gains output that exists only for Reflex.
- The task is tuned so that Reflex wins rather than so that Full can fail.
- Pacing, safety, FACT forgery protection or the experiment rules are weakened.

## Part 1: act-success facts (contract change)

Today a non-free fact comes only from trailing `FACT name=value` lines printed by a call that matched the current step's act (SPEC §13.4). The new form lets a step set facts from the observable outcome of its own act.

**Grammar.** A non-terminal step may carry `ok:` lines instead of `sets:`:

```
ok: [<condition>, …] => <fact>=<value>, …
```

- A condition is a §2 field matcher. Call fields (`tool`, `command`, `path`) are those recorded when the call was admitted; `text` is the result output. Conditions are comma-AND.
- No condition means any successful result of the act.
- Lines are tried in order; the first whose conditions all hold applies its assignments together. No match: nothing applies and no `reject` row is written.

**Intake rule.** A result applies an `ok:` line only when:
1. its call matched the act of the step that was current when the call was admitted, in the same activation or run;
2. the host did not flag the result as an error.

Rule 4's "still current" clause does not apply. An `ok:` assignment records an event that happened, not a state snapshot, so it remains true after the step changes. Ordering between a reset (for example, the next envelope) and the assignments it resets is already enforced by acts: a call that matches another step's act is blocked, so the two cannot be admitted at the same time.

**Load rules.**
- A step has `sets:` or `ok:`, never both.
- `from:` is required only when some step uses `sets:`.
- In-flight serialization, `shared:` and `@seq` apply to `from:` producers only. A flow without `from:` never serializes tool execution.
- The checker (§13.7) takes each `ok:` line's assignments as that step's transitions, plus "no effect".
- Values must be declared; unknown facts are load errors.

**Unchanged.** The `sets:` path, census-style producers, `shared:`, `@seq` and forgery rules. `conformance/flows/pr-gate.md` keeps working.

**Process (AGENTS.md).** Conformance cases first, red in both runtimes; then TypeScript and Hermes; `src/types.ts` with a reason in the commit message; SPEC §13.2–13.4 and §13.7 in the same commit; `pnpm check` green. Cases must cover:
- condition order;
- the error flag;
- a call admitted under another step;
- re-entry invalidation;
- a result arriving after its step changed (applies);
- `ok:` plus `sets:` (load error);
- an undeclared value (load error);
- no `from:` meaning no serialization.

## Part 2: synthetic benchmark redesign

**Task tool (`workflow.py`), applied to every arm.** Remove all `FACT` output, including `@seq`. Add a stdlib file lock around the read-modify-write of `state.json`. Batched writes become legal for every arm. No collisions were observed: across all 10 runs of burst 1 and v13 burst 3, every trace row's `before` equals the previous row's `after`, and the trace length equals `counters.commands`. There is still no lock today, though. Command names and JSON output are otherwise unchanged.

**Reflex arm material:** a flow, two or three result injects, and no `residual.md`. The sketch below shows the size this design expects; the builder finalizes the wording and checks it with `pnpm flow:check`.

```
---
flow: 1
start: prompt text~custom batch workflow
---
## facts
stage: event|work|replay|end|done
ack: no|yes
d_alpha: no|yes
d_beta: no|yes
d_gamma: no|yes

## open                      # read the next envelope
when: stage=event|?
act: command~workflow\.py read-event\b
ok: text~"end": true => stage=end
ok: text~"duplicate": true => stage=replay, ack=no, d_alpha=no, d_beta=no, d_gamma=no
ok: => stage=work, ack=no, d_alpha=no, d_beta=no, d_gamma=no
## end-run                   # terminal: done
## finish-run                # stage=end; act finish; ok => stage=done
## replay-wrap               # stage=replay and all d=yes; act advance; ok => stage=event
## replay                    # stage=replay; act skip only; ok per repo => d_<repo>=yes
## wrap                      # stage=work, ack=no, all d=yes; act advance; ok => stage=event
## reconcile                 # stage=work, ack=yes; act inspect|reconcile; ok => ack=no
## work                      # stage=work, ack=no
act: command~workflow\.py (inspect|reconcile|merge|dispatch|hold|skip)\b
ok: command~\b(merge|dispatch) (alpha|beta|gamma)\b, text~acknowledgement_unknown => ack=yes
ok: command~\b(merge|dispatch|hold|skip) alpha\b => d_alpha=yes
ok: command~\b(merge|dispatch|hold|skip) beta\b => d_beta=yes
ok: command~\b(merge|dispatch|hold|skip) gamma\b => d_gamma=yes
```

What this enforces with hooks alone:
- no `advance` while a disposition is missing;
- no `read-event` mid-envelope;
- no mutation or `hold` during a replayed envelope;
- no further disposition after an unknown acknowledgement until a reconcile;
- no early stop.

The `work` body carries the commands and the ladder in about 260 characters. Variant rules are `on: result` injects on `"policy_variant": "strict"` or `"carry"`, so each run receives only its own variant. The validity rules (approval and check heads, dependency met, dispatch meaning) are one inject on the first `inspect` output. "Never retry after an unknown acknowledgement" is in the `reconcile` body; "inspect before merge" is in the `work` body.

**Task difficulty.** Change only the case fixtures (`cases.json`) and the policy texts' examples. The goal is that Full plausibly fails:
- longer horizons (at least 15 envelopes);
- rare events placed late (lost acknowledgement, replay);
- dependency chains that unlock within an envelope;
- carry/strict contrasts in both directions.

The six strata stay. Screening gate before any A/B: Full and None only, 5 runs each on the new hard cases. Pass when Full fails at least 1 and None fails more often than Full. If Full never fails, the task cannot show enforcement value. Record that finding and test G1 on cost alone.

**Arms.** Full, Compact, JIT and None are unchanged in content. The other four arms stop seeing `FACT` lines because the tool no longer prints them; for those arms this is a material change, not a content change.

Reflex is redefined as above. The runner (`scripts/complex-workflow/run_omp.py`) must treat it like None:
- no `arm-content.md` is appended to `SOUL.md`;
- `COMPLEX_POLICY_FILE` is unset. Today it is set for every arm except `none` (`run_omp.py:547`), so the old Reflex arm could call `workflow.py policy <section>`. A hook-only arm with retrieval would really be JIT plus hooks.

The only extra inputs are the Reflex bundle (already loaded for this arm alone, `run_omp.py:255`), the flow, and the inject files in its Reflex home. `residual.md` and the `reflex` entry in `ARM_SOURCE` are deleted.

The flow has no `ttl`. The hard cases can run past an hour, and an expiry mid-envelope would reset every fact to `?` and make `open` current again.

**Measurements**, per run and aggregated per arm:
- correctness, obligations met, scorer violations;
- model calls and tool calls per response;
- **context load**: policy bytes resident in context, summed over model calls. For Full, Compact and JIT this is the arm text (plus each JIT section from the call after it was read). For Reflex it is every byte delivered so far, inject bodies and step bodies, taken from the `reflex-home/log` delivery rows and the `flow` `step` rows, because a delivery stays in history once it is made. `SOUL.md` and the case prompt are common to all arms and excluded. Provider input tokens are reported beside it as the cross-check;
- provider input and output tokens;
- seconds only with the cooldown residual reported beside them.

Cache counters stay null. No dollar or total-token claims.

**Gate G1 (ROADMAP):** Reflex success is no worse than Full's by more than 1 run in 10; Reflex meets every obligation in at least as many runs; and its context load is at most 70% of Full's.

**Runs.** At least 3 repeats per arm per case. Arm order is randomized per repeat, independent of the stratum (this fixes the coupling in `assignments_for`). Existing rules stay: OMP only, `zai/glm-5.3-flash`, one lane, 5 s pacing, at most five starts per authorized burst, a new immutable candidate with fresh native receipts, no pooling with older candidates. Three repeats × five arms × two cases is six bursts; each one needs the user's authorization.

**Native acceptance** adds scenarios for the hook-only flow with zero provider calls:
- `ok:` intake from plain JSON output;
- a batched write response;
- advance blocked with a missing disposition;
- a replay mutation blocked;
- a reconcile required after `acknowledgement_unknown`.

The current FACT-line scenarios are removed, not kept: `sequential_fact_delivery`, `batched_fact_delivery` and `batched_reconcile_delivery`. Their oracle runs the broker and expects 9 facts plus `@seq` per result (`scripts/complex-workflow/native_acceptance.py:187-191`), and the broker no longer prints them. The `sets:` path stays covered where it is defined, by `conformance/` and the adapter tests. The guard scenarios are unchanged: recover, exhaust, auth401, quota1310, cooldown_limit, mismatch, badguard, noguard and turn_cap_settled_outcome.

## Part 3: one real skill

After Part 2 reports, apply the same recipe to one real skill:

- **Choice:** the most-read `SKILL.md` with a numbered procedure in the frozen harvest corpus (ROADMAP Phase 1).
- **Arms:** full skill, compiled (one-line task plus hooks), none.
- **Tasks:** each one must fail visibly when a step is skipped (the H4 rules in ROADMAP).
- **Output:** the compiled files become the golden reference for `compile:skill`.

## Decided

- Hook-only Reflex arm with the case prompt only (owner).
- Synthetic benchmark first, then a real skill (owner).
- Facts come from act success, not tool-printed lines (owner).

## Builder's calls (marked as mine)

- `ok:` syntax and first-match semantics as above. A per-fact producer table was rejected: it adds a second place where state changes.
- One global `ack` fact rather than one per repository. A lost acknowledgement affects one repository per envelope; per-repository precision needs three more steps.
- "Inspect before merge" stays knowledge, not enforcement, because enforcing it needs a step per repository.
- The broker lock is part of the task tool, not Reflex.
- Context load counts resident bytes per model call, not bytes delivered once. A prompt is resent on every call and so is a delivery once it is in history; counting each only once would favour Full.
- Broker failures (exit 2) cannot set facts. OMP flags a nonzero bash exit as an error result (`pi-coding-agent/src/tools/bash.ts`, `failedExit`), and act-success intake skips error results.

## Open question for the owner

After the cutover, nothing in the lab uses `shared:`, `@seq` or in-flight serialization; they serve only `sets:` producers that overlap. Keep them as shipped contract, or delete them in a follow-up once Part 2 reports? Deleting simplifies SPEC §13.4 and both runtimes but removes support for overlapping census producers. My recommendation: decide after Part 2, delete if no flow uses `shared:` by then.

## Left to the builder

Exact body and inject wording within the caps; the fixture contents of the harder cases; how the harness extracts delivered bytes; the step order inside the flow, subject to `flow:check`.
