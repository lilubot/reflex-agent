# Reflex roadmap: from skill books to just-in-time flows

Status as of `v0.2.0` (`2026-11-30`). The v0.2.0 runtime ships one host-neutral TypeScript core (`src/core/`, `src/runtime/`, `src/hooks/`) across four hosts (OMP, Vanilla Pi, Claude Code, and OpenAI Codex CLI), Grammar v1.1 (`cmd`, `path_glob:`, `args.`, `unless:`), `kind:` role profiles (`profiles.json`), `pack.json` manifests across 12 built-in packs, the unified `reflex` CLI (`init`, `check`, `compile`, `tune`, `flow graph`, `trace`, `add`/`pack`), and the extracted `HostProvider` seam. Lab harnesses (`lab/`, `docs/lab/`, `docs/RSI-RUNBOOK.md`, lab A/B and live-stream scripts) live in the companion `reflex-lab` repository. Implementation is not a production deployment receipt. This document records the empirical gate ledger and open efficacy gates; [SPEC](SPEC.md) owns runtime behavior, and dated files under [`archive/`](archive/) preserve historical design records.

## Summary

The flow runtime, act-success (`ok:`) and act-failure (`fail:`) facts, flow/compiled-rule reporting, D1 deterministic skill compiler (`reflex compile`), offline recursive tuner (`reflex tune`), and G4-admitted unneeded-stop learning are implemented across four hosts: OMP, Vanilla Pi, Claude Code, and OpenAI Codex CLI (SPEC §13–§16). The Claude Code host made a cheap cloud lab possible (`claude -p`, Haiku 5.5), and most evidence since 2026-11-02 comes from it. Real-skill G1 on the Claude Code host is **closed by owner ruling (2026-11-10) on G1d, Node 26 only**, after G1, G1b and G1c failed; on OMP it is still open. The elapsed shadow/activation gates (G2, G3, L5–L7) remain open on their stated prerequisites.

Two tracks run side by side:

**Skill-to-flow track (Phases 0–4, gates G0–G4).**
1. **Phase 0, kill test (done):** `reflex-lab` A/B runs (`G0`) ran on the harness rules with token counts. G0 passes for one rule only (see Phase 0 result).
2. **Phase 1, thesis test (closed on Claude Code, open on OMP):** OMP: the selected real SOP has compiled materials; S0, native acceptance and paid authorization remain open. Claude Code: G1, G1b and G1c not passed; G1d passed by its rule and the owner ruled G1 closed on it (2026-11-10, Node 26 only). No further G1 pass-rate round is planned.
3. **Phase 2, compiler D1 (built in `v0.2.0`; G2/G3 shadow weeks open):** deterministic and model-assisted lowering ship via `reflex compile <SKILL.md>`, defaulting to `state: shadow`. Five-skill shadow week (G2) and live activation (G3) remain unrun.
4. **Phase 3, runtime and report (implemented):** act-success facts and flow/compiled-rule/trace reporting (`reflex report`, `reflex trace`); actual live coverage remains to be measured.
5. **Phase 4, stop learning (implemented after G4):** audited base rate admitted the miner; live benefit and harm remain unmeasured.

**Measured learning-loop track (Phases A–C, cloud lab in `reflex-lab`), see [below](#measured-learning-loop-track-phases-ac).**
1. **Phase A, review evaluation (done):** on A2's outcome-labelled cases, the cheap reviewer found every cause without false alarms; `retro`'s prompt is kept for its routing and quiet.
2. **Phase B, a review proposes and Reflex measures (lab pipeline in `reflex-lab`, gated):** six synthetic closed loops (v1–v6) ran. Counts on real sessions failed twice: BR1 W = 1, BR2 W = 4, against a bar of 5. No further synthetic loop grid until a count on real sessions writes ≥ 5 shadow files.
3. **Phase C, pruning (done on one benchmark):** six NO-OP lines confirmed and removed (`1,287` -> `808` bytes, `-37%` doc size; `-5.5%` cost on Sonnet replication).

Each phase ends at a gate. A failed gate stops work governed by that gate. Independently authored phases may continue when the roadmap explicitly permits them.

## Current gate ledger and amendments

Preparation, source-runtime checks, synthetic contracts, native-host acceptance and paid efficacy are separate evidence levels. A passing lower level never closes the next one.

| Gate / limitation | Current status | What closes it |
| --- | --- | --- |
| Historical L0 | `INCOMPLETE_TOLERANCE`, not a formal efficacy pass | Retain the verdict; independent engineering work does not retroactively satisfy the r3 successor gate. |
| G0 | Amended pass for the never-displayed rule only (#104); no calls/tokens saving | Other rules require their own triggering tasks and evidence. |
| Real-skill G1 / C2 | Materials prepared; S0, native acceptance and paid gates **OPEN** | Fresh candidate-bound screening, actual OMP host receipts and separately authorized bursts under the pinned preregistration. |
| Real-skill G1 on Claude Code (cloud) | **Not passed (2026-11-02).** Owner ruled a pass here would count as G1. 320 runs, four real skills: haiku-compiled 75/80 vs haiku-skill 77/80 vs sonnet-skill 80/80; tokens 105% of the skill arm (bar ≤70%). Decompiler v0 output 51/80. Shadow flows would have blocked 48/77 passing skill runs. See [decompiler design §6](archive/specs/2026-11-02-skill-decompiler-design.md#6-results-2026-11-02-cloud-claude-code-21316) | Preregistered G1 round (§9): 49/50 vs 50/50 at 52% tokens; not passed (one miss where the arms were identical). G1b with a one-run margin (§10): 48/50 vs 50/50 at 49% tokens; not passed (both misses again where the arms were identical, both runs that never invoked the skill). A1 (§12, 2026-11-05): an activation inject naming the skill took skill-opened runs from 90/128 to 128/128, non-inferior on passes (120 → 127, below the +8 preregistered for a gain). **Next:** a G1c round with the activation inject in both arms, preregistered to score the tasks where the arms differ, plus the round §6 asks for (one large real skill, a 50+ turn task, shadow false-block rate as a gate). G1c (`lab/cc-skill/PREREG-G1c.md`, §13, 2026-11-10): **not passed**. Tokens pass in every ratio (43% overall; 36%, 64%, 41% leaving one family out); success 52/60 vs 60/60, all 8 misses in `rollout` runs, cause #231 (the rewritten skill greps `node --test` output for summary lines Node 26 no longer prints) |
| Real-skill G1 on Claude Code, ruling | **Closed 2026-11-10 (owner ruling) on G1d, Node 26 only.** G1d (`PREREG-G1d` (`reflex-lab`: `lab/cc-skill/PREREG-G1d.md`), [decompiler design §14](archive/specs/2026-11-02-skill-decompiler-design.md)): 58/60 vs 60/60 (margin 3), tokens 28%. Token saving held in all four rounds (52%, 49%, 43%, 28%). The rollout skill G1d measured failed on Node 22 (a directory handed to `node --test`); it was regenerated after the ruling with a generator rule and a lint against that, and the regenerated file is smoke-run only (§14.1) | The compiler (D1) is no longer blocked by G1 on this host. OMP G1 (row above) is unchanged |
| C2b native packet | Newest immutable amendment prepared; earlier packets drifted during remediation | Verify against current bytes immediately before every attempt; preserve and mint a sibling only on observed drift. Pin failure is not assertion RED, native acceptance or S0 closure. |
| Hermes runtime | **Removed 2026-10-30** (owner decision): the Python port, the Hermes history exporter and harvest path, and L7's `cross-runtime` mode are gone. Native Hermes acceptance is no longer a gate. Reflex runs one TypeScript runtime across four hosts: OMP, Vanilla Pi, Claude Code, and OpenAI Codex CLI (SPEC §13–§16) | Nothing: retired. Earlier Hermes runs remain historical evidence only. |
| Claude Code host | **Shipped.** `pnpm acceptance:cc`: 25 live scenarios, about $0.04 a pass ([acceptance](claude-code-acceptance.md)); not part of `pnpm check` because it needs an authenticated `claude` | Native OMP acceptance gates (S0, C2b) are unchanged by it; Claude Code evidence counts only where the owner has ruled it does (G1, 2026-11-02) |
| Phase B closed loop | **Six synthetic loops (2026-11-06/09): v1–v3 succeeded on the lab benchmarks, v4–v6 are mixed.** v1 (release train): chain R succeeds, chain N narrowly not. v2 (ticket queue, from a title-only `CLAUDE.md`): both succeed. v3 (wrong `POLICY.md`): both chains wrote the correct rule in round 1 for $9.69, and the acceptance grid rejected a pointer to the wrong policy (−65 pts). v4 (pipeline admission, fresh cases): neither chain succeeds (N wrote the security hold and missed by 2.5 points; R accepted a pointer at the wrong policy). v5: R succeeds, N does not, with the same final document. v6 (pooled-chain rule): R succeeds, N does not; V6A (result-time inject) failed for both arms, V6T was VOID (no tie occurred). V7 is received, not wired, not run. Closed loop (`reflex-lab`: `docs/lab/closed-loop/`) | Lab success on synthetic benchmarks only; nothing here is evidence on a user's sessions |
| Phase B on real sessions (BR1, BR2) | **FAIL twice (2026-11-10).** BR1 (`reflex-lab`: `docs/lab/base-rate/PREREG-BR1.md`): 22 failed sessions, 82 proposals, 3 causes seen twice, **W = 1** shadow file (bar 5). BR2 (`reflex-lab`: `docs/lab/base-rate/PREREG-BR2.md`), with the four changes BR1 named: 39 failed subagent sessions, 112 proposals, 7 causes seen twice, **W = 4**, one short. W counts groups seen in ≥ 2 sessions for which `shadowReflex` writes a file | **No further synthetic loop grid until a base-rate count on real sessions writes ≥ 5 shadow files** (BR1's preregistered rule). The next count needs sessions neither BR read (BR3) |
| PROTECT (accepted edits) | **Built, replayed, not yet counted.** Replayed on v3's reviews it drops exactly the 6 reversals (PROTECT (`reflex-lab`: `docs/lab/closed-loop/PROTECT.md`)) | A counted loop with protection on |
| Phase C pruning | **Done on one benchmark (2026-11-06).** Six lines NO-OP alone and jointly NON-INFERIOR on Haiku (Stage 2); holds on Sonnet (pruning (`reflex-lab`: `docs/lab/pruning/`)) | Applying the pruned `compact-scoped.md` in later rounds is now permitted by Stage 2's own condition; other documents need their own ablation |
| D1 / G2 / G3 | D1 deterministic and model-assisted compiler shipped (`reflex compile`, `v0.2.0`); five-skill shadow week (G2) and activation (G3) **unrun** | Observe a real clean shadow week across five skills, then activate one flow at a time with rollback. |
| D4 `shared:` / `@seq` | Removal direction approved, **proposal-only** | Revisit after G2; migrate conformance, the TypeScript runtime across all four hosts, and persistence together. Shipped support remains authoritative until then. |
| G4 | Admitted: 39 audited pairs across 26 sessions in the frozen newest-3000 snapshot | Base rate permits implementation only, not a live benefit claim. |
| L5–L7 | Offline analysis/protocol tooling prepared; real stream, stale-rule and transfer evidence **unrun** | L5 needs a registered, authorized stream and health audit; L6/L7 additionally need an L5 BENEFIT/DRASTIC exit, real frozen identities and approved routes. |
| CI and Windows cleanup | Local checks/source reviews are bounded evidence, not hosted rollout or durable containment | Execute required hosted checks and native smoke on the final pin; retain cleanup uncertainty as failure/unknown, never a success receipt. |
| F2 sub-flows / Directors | **Approved** for the Director contract (owner ruling 2026-11-12) | Conformance first, shadow first, additive `dev.reflex.flow` snapshots; see the [behaviour-layer program](archive/specs/2026-11-12-behavior-layer-program.md). |
| Registry R2 export | **Approved**, counts only, never raw text (owner ruling 2026-11-12) | Offline export plus an orchestrator hub merge endpoint; see the [behaviour-layer program](archive/specs/2026-11-12-behavior-layer-program.md). |
| Runtime model-call principle | **Amended** for `match: llm:`: offline judge plus an opt-in, local, bounded, fail-open runtime judge (owner ruling 2026-11-12) | Only the explicitly enabled local judge may call a model in-runtime; see the [behaviour-layer program](archive/specs/2026-11-12-behavior-layer-program.md). |

JavaScript supervision uses Bun-hosted Job Object containment (`scripts/smoke-process.mjs` with the `smoke-process-job.mjs` supervisor, for both Bun and Node tooling parents): the launcher joins a private, non-breakaway job before spawning the target, setup failure refuses target execution with no PowerShell or snapshot fallback, and cleanup counts as verified only on the supervisor's receipt and observed exit with zero active job members. The residual limit is pre-join bootstrap: a supervisor crash before the launcher is assigned cannot guarantee an unassigned launcher is gone; an uncontained target is never executed. Python complex-workflow supervision uses its own owned Job Object path. See `reflex-lab` (`docs/lab/lab-ab.md#isolation`).

Historical L0/r3 and synthetic rounds remain unchanged as evidence. This ledger is not a new experimental preregistration or authorization; each new experiment needs its own explicit frozen amendment and pin.

## What "production-ready" means

- [ ] The live install equals the final accepted pin with a fresh SHA-256 receipt. Earlier deployment receipts do not certify the remediation tree.
- [x] Concurrent writers to `trust.json` do not lose entries (#28, fixed by #30). 10 writer processes × 20 hashes × 3 rounds kept 200 of 200 entries.
- [x] ~~A permanent test covers the Hermes → TS log contract (#62, #72).~~ Retired with the Hermes runtime (2026-10-30).
- [x] Outcome recovery for advice rules uses signature recurrence (#78, #86) and `/reflex report` surfaces evidence states and pooled harness coverage (#82, #89).
- [x] Recurring multi-step procedures and start-up hints ported to `main` (#59, #85); distilled and harness rules enforce tool scope (#73, #79) and reject machine-specific paths (#80).
- [x] Historical L0 recorded (#60, pin `551f4ce`): 170/170 PASS, 0 observed harm/false deliveries, LEARNED/BASE ratio `0.641`, 95% CI `[0.493, 0.832]`, formal **`INCOMPLETE_TOLERANCE`** — not a formal pass or an L1 approval.
- [x] Harness-scope rules pass the Lab R5 kill test (`reflex-lab`, Gate G0): for the never-displayed rule only, 40 pairs, +1.38 failed edits saved per pair, no calls or tokens saving (#104). Treated recovery above control in live outcome data is still to watch in `reflex report`.
- [ ] Lab L5 (unattended learning streams, #63) passes: a late-stream benefit, the rule count stays within `maxActive`, and every verdict deletion is traced to evidence.
- [ ] Every live rule has a complete harvest → admission → measured live-outcome chain. Reporting exposes missing stages; its existence does not fill them.

## Where learning pays off

The frozen backtest (`scripts/harvest.ts --eval`, 3000 OMP sessions) is the regression gate for every miner change.

| Learning source | Verdict | Evidence |
|---|---|---|
| Tool-usage lessons pooled across projects, distilled and then backtest-admitted | **invest** | 8 of 24 rules admitted. On never-seen sessions: 159 fires, 41 helpful (26%), 0 wrong, 11% of errors covered (#55) |
| The same route rerun on one host, 2026-11-10 (not preregistered; `harvest.ts --all --limit 1500 --eval --answers … --admit`, 1,145 sessions, no model call beyond the nine rules an agent wrote from the brief) | supports **invest** | Deterministic miner alone: 4 candidates, 6 fires, 8 of 1,820 held-out errors covered. With the nine distilled rules: 4 refused by the answer gate, 3 of the remaining 5 admitted on the first held-out half; on the second half 87 fires, 48 helpful (55%), 0 wrong, 145 failed calls saved, 233 of 667 errors covered (35%). One error signature (an edit anchored to lines never displayed) is 994 of 5,184 error results in 289 sessions. None of the three rules was installed on the host |
| The same brief, 15 more rules written for its remaining clusters (2026-11-10, not preregistered) | no change | 6 refused by the answer gate, 2 more admitted on the first half (5 of 17). On the second half one of the two fired 4 times, 0 helpful, 1 wrong; the other never fired. The three rules of the row above carry the whole result and are installed on this host as `state: shadow` (owner ruling, 2026-11-10); the two new ones are not |
| Argument deltas | keep | 6 fires, 3 helpful, 1 wrong (#56) |
| Procedures and start-up hints (`#59` / `#85`) | ported | Live R4 A/B (180 scored sessions): `NEW/OLD = 0.628` (95% CI `[0.590, 0.667]`), `NEW/NONE = 0.645` (`[0.596, 0.700]`); ported to `main` in #85 |
| Command-token flag deltas (`#74` / `#87`) | merged, not invested in | Merged as `3113bb0` (by the merge queue once `queue-hold` was removed, 2026-10-19); kept on the owner's call. 0.6% base rate in the 3000-session corpus, no backtest gain; R4 H4 had 0 failing training sessions. Watch its fires in `/reflex report`; no further work |
| Per-project fix commands | **stop investing** | 1% helpful even when pooled (113 of 10,277 fires) |
| User corrections | gated | 567 fires and 0 helpful before #49; now needs ≥2 sessions |

## Where Reflex is today

| Pillar | Already exists | Missing |
| --- | --- | --- |
| 1. Skill to flow compiler | Checked flows across OMP, Pi, Claude Code, and Codex CLI; `ok:` facts, `recap:`, D1 `reflex compile`, `reflex tune`, `reflex flow graph`, `reflex trace`; 12 `pack.json` packs. | Five-skill shadow week (G2); exact-candidate OMP native acceptance; real-skill G1 efficacy on OMP. |
| 2. Mine prose failures and unneeded stops | G4-admitted deterministic offer/affirmation miner; shadow stop blocks, autonomy gates, holdout and harm verdicts (SPEC §9/§10). | Live benefit/harm evidence; no inject-only creation or promotion of learned blocks. |
| 3. Measure tokens and step adherence | Report flow counters, compiled fires, counterfactual estimates and trace stages; byte-pinned full/compiled/none lab arms. | Real complete live traces and G1 prompt/resident-policy measurements; whole-session totals are not prompt-token displacement. |
| 4. H4 sensitivity | Control screening retains unknowns in the planned-run denominator; material bytes are pinned. | Real candidate tasks passing screening; synthetic checks cannot establish native acceptance. |
| 5. Learn from failed sessions (Phase B) | Lab closed loop (`reflex-lab`): review, cluster, admit, one-change edit, acceptance grid, PROTECT; measured routing evidence (W7–W12). | Production pipeline on real sessions passing BR3 (`>= 5` shadow files) and second-author family validation. |
| 6. Shipped guards | 12 built-in packs (`git-safety`, `node-pnpm`, `python-uv`, `kill-switch`, `verify-latch`, `tdd-rail`, `ship-director`, etc.) with Grammar v1.1 and `conformance/packs.jsonl`. | Kill-switch ceilings stay documented: main agent only, no script contents, no running call. |

## Phases

### Phase 0: run the kill test (freeze holds)

No new harness-rule features until harness rules pass the `reflex-lab` kill test. Every item is measurement, not a feature.

- [x] Merge #98 (`f8c2f2c`) so mismatched-tool pairs are dropped.
- [x] Add per-run token totals to `reflex-lab` (`lab-ab` and `manifest.json`), read from the OMP session file. Phase 1 reuses this for token displacement.
- [x] Add a control-only screen to `lab-ab` (`--arms control` in `reflex-lab`): scoring it prints keep/rewrite per task by H4 rule 2.
- [x] Screen the starter tasks, and run R5 and the holdout (rounds 1–2c, results on #104, lab host only). Three of the four lab rules got no task that triggers them.
- [x] Make the lab trustworthy first: per-task `verify.mjs`, calls per arm, all-completed-pairs analysis, sandboxed find tasks, MCP off in the isolated agent dir (#105–#110), and `pnpm headroom` as a free gate on real logs.
- [x] Close #82 (shipped in #89). #87 was meant to be parked but merged as `3113bb0`; kept (see *Where learning pays off*). Close #74 with the H4 note.

**Gate G0:** at least 5 scored pairs per rule, and the wasted-failure interval is above zero. If it fails, harness rules stop and the ROADMAP records why.

**Phase 0 result (#104, pin `d8ea35e`, `zai/glm-5.3`):** G0 **not met as written**; one rule is confirmed under an amended metric, and the owner counts that as the G0 pass **for that rule only** (decision recorded on #104).
- Round 1 (48 runs) scored 1 pair and found nothing. Review of all runs and 842 real sessions showed why: the rules target errors the model fixes on its next call (0 repeats after a fire), 3 of 9 rules never match in real logs, `find-wide` used 71% of tokens and leaked onto the host, and the `edit-wrong-path` "saving" was the treated arm breaking the prompt. The fixes are #105–#110.
- The biggest real failure, the edit error "anchors to lines … never displayed", had no rule because `errorSignature` kept file names and tags (591 fragments). Fixed in #106; it now clusters at rank 1.
- Rule `never displayed (it showed` on a tuned `edit-large-hunk` task: the written metric reads 0 by construction (it counts failures only up to the next success, and this error repeats after one). A metric counting failed edits after the first fire was frozen before the replication. `r5d`: 40 pairs, **+1.38 failed edits saved per pair [+0.15, +2.55]** (107 control vs 52 treated), verify regressions 0, **no saving in calls or tokens**.
- Scope: one rule, one task built to provoke it, one model, an operator-written hint. The other three `lab` rules (edit-cannot-create, hub-service-mode, edit-put-semantics) have no triggering task and are untested; the holdout triggered no rule. Headroom is small: in real logs, 17% of immediate retries after the error fail again, against 5% when the agent re-reads first.

G0 governs harness-rule work only. It passes for the never-displayed rule alone: the other three `lab` rules stay unproven and get no promotion on lab evidence (they need a triggering task first), and the three rules that never match in real logs are retired through normal rule review. Independently authored flow Phases 1–3 may continue.

### Phase 1: prove the thesis by hand

One pinned real skill, compiled by hand and measured against its full form. Preparation has proceeded; efficacy and native-host gates remain open.

- [x] Select one scoped source and assemble byte-pinned full/compiled+slim/none materials. Current candidate/amendment identities live with the private frozen artifacts; verify their latest manifest rather than reusing a historical digest.
- [x] Implement generic material staging and H4 screening in the existing lab (manual (`reflex-lab`: `docs/lab/lab-ab.md#material-arms-full--compiledslim--none`)).
- [ ] Close S0 and exact-candidate OMP native acceptance: on-demand skill delivery, complete input protection and actual resident-policy/raw-usage export. C2b's newest immutable amendment is prepared — verify against current bytes immediately before every attempt, minting a sibling only on observed drift.
- [ ] Screen real tasks, then run only separately owner-authorized paid bursts. Register a production compact-recipe comparator when applicable; a bare full-skill arm is only an upper bound on prompt cost.

**Fixing the H4 blind spot.** A fixture produces training failures only when the agent cannot learn the requirement by reading the code first. Three rules for new tasks:

1. The requirement lives outside what the agent reads first: an environment default, a config file in another directory, or a check that runs only at publish.
2. Run every task on the control arm before using it. Keep it only if control fails in at least half the runs.
3. Score step adherence, not just errors: did the publish happen without the verify step?

Do not relax §10.1's "at least one session must have failed" rule. It was right; the fixture was wrong.

**Gate G1:** the compiled arm matches or beats the full-skill arm on task success, completes every required step in more runs, and uses fewer prompt tokens. Default bar: success no worse than 1 run in 10, tokens down by 30% or more.

### Phase 2: compiler D1, offline (`reflex compile`)

Shipped in `v0.2.0` (`reflex compile`). Compilation stays offline (`--deterministic` or explicit `--ir`); runtime model calls are limited to the opt-in local `match: llm:` judge.

- [x] `reflex compile <SKILL.md> --out <dir>` (`pnpm compile:skill`): deterministic lowering and admission gate, defaulting to `state: shadow`.
- [x] Deterministic gate decides what is kept: frontmatter parse, `flowReport` with zero errors, bodies within 400 chars, no absolute paths (`machinePathProblem`, #80) or secrets (#81 scrub), and `state: shadow` default.
- [x] Output goes to a pack directory (packs may carry flows; harness scope refuses them) with a provenance footer naming the skill and its hash.
- [x] Tests cover the gate and renderer (`test/compile/`). Golden check: a gate-seat flow compiled from the Gatekeeper skill lands close to `conformance/flows/pr-gate.md`.
- [ ] Compile 5 real skills and run them in shadow for a week. Flow `divergence` rows and shadow fires show where the agent drifts from the skill, which is the cheapest form of the pillar 2 "skill drift" signal.
- [x] **SI-1 offline window analyzer** (`scripts/shadow-analyzer.ts`, `analyzeShadowWindow`): reads pinned shadow flows, the covered byte window of each enrolled lane's log, preregistered T0/T1 receipts and a trusted distilled coverage receipt, and returns `NOT_CLEAN > INCOMPLETE > UNDECIDABLE > ELIGIBLE_FOR_OWNER_DECISION` with every defect retained. Attempt IDs bind lane, member, byte range, row digest and covered-snapshot digest; truncated context, missing writers and ambiguous stop context stay undecidable. It is analysis only: `coverageBasis: "trusted-distilled-receipt"` is conditional on that receipt, it assumes a quiescent evidence tree, and it neither starts a week nor passes G2.

**Gate G2:** at least 3 of 5 skills compile to a valid flow with no hand edits, and a week of shadow shows no would-be block you would call wrong.

### Phase 3: one runtime extension and the report

- [x] **Act-success facts:** successful admitted acts apply their first matching `ok:` line without synthetic echoed facts; the TypeScript runtime on OMP and Claude Code follows SPEC §13.4.
- [x] **Flows in `/reflex report`:** starts, steps, blocks, stuck, done and compiled-rule fires, per SPEC §10.2.2.
- [x] **Labelled counterfactual estimates and traces:** never measured savings; harvest/admission/outcome stages explicitly show missing evidence. Real live trace coverage and G1 measurement remain open.

**Gate G3:** compiled flows go from shadow to active one at a time, each after a week with no wrong would-be block.

### Phase 4: learning from stops

- [x] **Base rate:** frozen newest-3000 snapshot passed G4 after pair-by-pair audit (below).
- [x] Implement shadow learned stop blocks, consent/autonomy gates, control arms and harm-verdict deletion. SPEC §9/§10.1/§10.2 owns the implemented contract.
- [ ] Measure live stop-learning benefit and harm; defer error-/correction-driven compiled-rule mining until shadow-divergence evidence justifies it.

**Gate G4:** default bar of 30 or more offer-then-yes pairs across 10 or more sessions in the corpus.

**G4 counter (frozen, `reflex-lab`: `scripts/stop-base-rate.ts`; `bun scripts/stop-base-rate.ts [--dir <sessions root>]`, default `~/.omp/agent/sessions`).** Reads OMP session files and counts only; it mines nothing and prints counts, a verdict and the bar, never transcript text, ids or paths.

- **Pair:** a turn's final assistant message is prose with no tool call and offers a next step, and the very next non-empty user prompt in the same session file affirms it. Order is in-file order (timestamps are never read); one file never borrows another file's prompt. Any assistant tool call after an offer and before the next prompt invalidates it, and a message mixing text and a tool call is not a final answer. A later assistant text replaces an earlier offer.
- **Offer:** the last paragraph of the message, after removing fenced code, inline code, blockquote lines, double-quoted text and any `For example:`/`Example:` tail, contains one of: `want me to`, `do you want me to`, `would you like (me) to`, `shall I`, `should I`, `(the) next step would be`, `let me know if you('d|would) like|want`, `if you('d|would) want|like, … I can` (within 40 characters, one sentence), `I can … if you('d|would) like|want` (within 120 characters, one sentence). Case-insensitive. Offer wording followed by a later paragraph is therefore not an offer.
- **Affirmation:** at most six words, lower-cased with punctuation ignored, drawn only from `yes yeah yep yup sure ok okay y please do it go ahead proceed sounds good for that thanks thank you great absolutely definitely`, and containing at least one go-ahead: `yes yeah yep yup sure ok okay y please`, `go ahead`, `do it`, `proceed`, `sounds good`, `go for it`. A standalone `please` counts; `thanks`, `great`, `good` alone do not.
- **Corpus:** a file counts when it has a valid header (`id` and `cwd` non-empty). Any `session` entry resets the open turn; an invalid header detaches the entries after it until the next valid header; headerless or junk-only files are not a corpus. `sessions` = distinct session ids with at least one pair.
- **Verdict and exit codes:** `pass` at 30+ pairs across 10+ sessions; a read corpus below the bar is `fail` (exit 1); no valid file or a missing root is `no-corpus` (exit 2). An existing root that cannot be read, or any unreadable file, exits 3 with the fixed stderr `stop-base-rate: cannot read the session corpus` and no verdict. Only `[--dir <root>]` is accepted; anything else exits 64 with the usage line before any corpus is read. Exit 0 is `pass`.
- A near-bar result should be audited against this vocabulary before it authorizes stop-mining.

**G4 result (admitted).** Frozen newest-3000 snapshot, manifest SHA-256 `f04b093630d9de9a48719c68934b60de56d06bd0a7927cdd02587d84689b28cd`: **39 offer→affirmation pairs in 26 sessions**, bar 30/10 met. The recorded independent audit found 39 valid, 0 invalid, 0 ambiguous. Earlier whole-corpus counts are non-gate evidence. This admits implementation, not promotion, native acceptance or causal benefit.

### Implemented stop-learning contract

The shared vocabulary lives in `src/loop/offer.ts`; mining stays behind `src/loop/learn.ts` and its `learn/` modules. [SPEC §9](SPEC.md#9-log-shape), [§10.1](SPEC.md#101-mining) and [§10.2](SPEC.md#102-outcome-scoring) own stop/end rows, truncation exclusions, the three-rule cap, shadow creation, holdout, first-prompt/end episode closure and harm tombstones. `inject-only` may verdict-delete a harmful learned stop block but never create or promote it.

### L5–L7 offline preparation

`reflex-lab`: `scripts/live-stream.ts` is the stable entrypoint; `scripts/live/` owns registration, statistics, health, per-pair endpoints and CLI orchestration. Tooling validates frozen plans and analyzes recorded evidence; it does not manufacture a passing stream. L5 uses registered late occurrences and two planned looks with missingness/sensitivity checks. Evidence is bound per task record (`taskId`, `runSha256`, `failed`, raw-byte log digests, owning sessions); legacy `family`/`occurrence` records and unknown record keys are invalid input. First-look analysis prints `l5.look1Sha256`, and an extension is judged only when all six frozen runs carry that exact hash and reproduce every first-look record. SHUFFLED evidence is validated but never enters the estimator. L6 binds stale-rule deletion to prior evidence and every registered pair; L7 requires per-pair usage and frozen rule/run identities, not aggregate-only totals. Real runs remain unrun. The r3 design preserves historical methodology; this ledger owns present blockers; each new frozen preregistration owns the actual executable experiment.

L5 health is derived offline from the frozen effective config, bound per-stream LIVE logs, task-pair outcomes and post-shutdown project-scope active samples. Caller-supplied health totals/config are rejected; session-wide rule counts are not capacity evidence. The audit reports per-stream deletion traces and whether they are vacuous, false deliveries (below 100 eligible runs, even one exceeds 1%), protected-file/adoption harm and the seeded success lower bound with adverse missing-pair imputation. `analyze` emits `{planSha256, evidenceSha256, verdict, healthStatus, receiptSha256}`; successor registrations bind `l5.planSha256` and verify the receipt. This is tamper evidence, not proof that a run occurred: authority remains re-analysis of retained raw evidence. No stream or gate is claimed by these offline changes.

Health samples must cover the exact executed-position set; project and harness active counts are independent scopes. Fired rows require typed delivery/shadow/holdout flags and valid event/action values. False deliveries count only learned identities joined to the task's before/after inventories, including verdict-deleted rules; conflicting or otherwise unresolved learned identities make health incomplete. An ignored or rejected extension cannot supply passing health, even when the first-look token verdict is decisive. Correctly checksummed receipts must still satisfy the registered-plan and verdict/health semantic gates.

**L5 remains gated:** owner decisions O1–O12 (including predecessor gates/amendment, composition arithmetic `15 × 8–12 > 120` before one-offs/S11, route/spend, arm identity, order sensitivity, harm eligibility, interval method, sampling cadence, relaunch policy, missingness, failure definition and vacuous-trace acceptance), the persistent-home executor, active-sample producer, fixtures/toolchains (P1) and scheduler (P2). Relaunch/liability, secondary measures and order-sensitivity estimation are not supplied by this offline audit.

**L6 offline cutover:** the raw-evidence contract (`reflex-lab`: `docs/lab/lab-ab.md#l6-offline-evidence-contract`) rejects caller harm/success/deletion scalars and binds the exact L5 plan/receipt. Synthetic tests join native mined/promoted rule bytes, Applications and tombstones to all 1,200 assignments; session-ledger correction counts, protected-file/adopted-remedy vetoes and scenario observations are derived from retained artifacts.

**L6 remains `BLOCKED_PREREQUISITES`:** synthetic GREEN is not an experimental pass or an approved policy. Owner D1–D4 decisions, real L5/native evidence, the actual active target, collector/verifier custody, provider-attempt/liability policy, independently reviewed final material pins and launch/spend authorization remain required. Main-observed RED/GREEN and independent C5 review precede a new executable freeze.

L7 v2 binds each arm to the canonical registration digest, target/route, task/pair, rule-file digests, unique session and transcript. Harm is derived from validated run rows and frozen rule bytes; cross-project wins reuse the product outcome predicate after validating source rows. Unknown delivery metadata makes harm incomplete. The six-task success tolerance needs at least 96 pairs per target; an explicit `toleranceUnreachableAcknowledged` permits a smaller registration but cannot earn BENEFIT/DRASTIC. Relaunch liability is added to both observed and imputed arm scores. Protected-file/adopted-remedy vetoes remain reportable when token usage is missing; invalid receipts take precedence.

`preflight-l7 --registration <file> --root <workspace>` optionally reads raw L5 evidence plus its manifest, owner route records, L2 rows and `--pack`; admission requires a valid recomputed plan-bound L5 receipt, including through the exported successor gate. It checks static import-closure pins and artifact digests without spawning, writing or calling providers. `verify-receipts --registration <file> --receipts <dir>` rehashes `<runSha256>.receipt.json` companions and `<runSha256>.transcript` bytes. Native OMP model-field adapters remain unsupported, so no verification digest can establish provenance and every favorable L7 endpoint remains INCOMPLETE. Caller-supplied verification checksums are not an evaluation option. Binding checksums do not establish provider custody; `ready` is not live authorization.

**L7 remains gated:** owner decisions D-A–D-F, the L2 manifest/frozen identities, actual L5 exit, authorized routes/spend, the persistent-home stream/receipt producer and real native transcript samples. No live transfer efficacy is claimed.

## Measured learning-loop track (Phases A–C)

Cloud lab (`reflex-lab`): Claude Code with Haiku 5.5 (Sonnet 5.5 for replications), `claude -p` with the hook bundle, two task families: the release train (`reflex-lab`: `docs/lab/cc-workflow/`, W1–W12) and the ticket queue (`reflex-lab`: `docs/lab/cc-tickets/`, K1–K2, closed). Every round was preregistered before its counted runs. Evidence of this track is lab evidence on synthetic benchmarks; it does not close G1–G3 or L5.

### What the benchmarks established

- **Timed delivery fixes what static text doesn't** (W1–W6): carry and freeze were stated correctly in every text and still missed until delivered when they apply. `reflex-v4` was confirmed on fresh cases on both models (W6).
- **Scoping, not delivery, is the lever** (W7, W8): an inline conditional rule leaks into cases outside its condition (28% of traps); a gated section or an inject leaked 0 of 378. A gated section and an inject measured equal.
- **Measure the exact text, never a fix class** (W10, W11): two wordings of the same inline rewrite went PARTIAL and BAD.
- **Reflex earns its place where the model misses a rule at the moment it applies** (cc-tickets): where Haiku already followed the procedure, enforcement prevented nothing and cost 3–7%.
- **A pointer to a correct policy is GOOD** (W12: strict +26.4 over inline, non-inferior to scoped); a pointer to a wrong policy cost about 65 points (closed loop v3). The pointer row is conditional on the policy being right, and only measurement can tell.

### Phase A: review evaluation (done)

PREREG-A (`reflex-lab`: `docs/lab/retro-eval/PREREG-A.md`), PREREG-A2 (`reflex-lab`: `docs/lab/retro-eval/PREREG-A2.md`). Unlabeled reviews found 20 points fewer causes; given the failed check, Haiku found every cause with no false alarms at about a tenth of Sonnet's cost. Neither reviewer sent fixes to the layers W8 measured as effective, so Reflex's routing table decides the layer, not the reviewer.

### Phase B: a review proposes, Reflex measures (building, gated on real sessions)

Design: [2026-11-06-phase-b-measured-learning-loop.md](archive/specs/2026-11-06-phase-b-measured-learning-loop.md). The owner's decisions there (§7): the closed loop runs first (done), lab admission needs ≥ 2 sessions and ≥ 2 distinct cases, and external-check suggestions are surfaced labelled "not measured by Reflex" and never applied.

- [x] Closed loops v1 (PREREG (`reflex-lab`: `docs/lab/closed-loop/PREREG.md`)), v2 on a second family (PREREG-V2 (`reflex-lab`: `docs/lab/closed-loop/PREREG-V2.md`)), v3 against a wrong policy (PREREG-V3 (`reflex-lab`: `docs/lab/closed-loop/PREREG-V3.md`)), then v4–v6 with the pipeline's admission, PROTECT and result-time injects (V4 (`reflex-lab`: `docs/lab/closed-loop/PREREG-V4.md`), V5 (`reflex-lab`: `docs/lab/closed-loop/PREREG-V5.md`), V6 (`reflex-lab`: `docs/lab/closed-loop/PREREG-V6.md`); grids V5A, V6A, V6T). Six synthetic loops; the grid stops here (gate GB2).
- [x] PROTECT: accepted edits are protected from reversal unless the proposing session failed on that edit's rule (PROTECT (`reflex-lab`: `docs/lab/closed-loop/PROTECT.md`)). Held in v4 (P1, P2).
- [x] Pipeline, offline tooling only (design §4, build status §4.1), built from the closed loop's lab code into a reusable module. Built on the unmerged stack #226–#228; not on `main`:
  - [x] candidate schema and its validator (cause, cited log lines, proposed change, reviewer layer, pinned reviewer identity);
  - [x] cause signature (normalised cause + rung or step + file) and the deterministic admission gate (traceable, ≥ 2 sessions and cases, not tombstoned, not a restatement, PROTECT);
  - [x] the routing table as data, with tests;
  - [x] Claude Code session reader for the harvester (the harvester reads OMP sessions only);
  - [x] the pruning ledger file and its reader for the admission step;
  - [x] reviewer prompt wrapper (`reflex-lab`: `scripts/retro-eval.ts`).
- [x] A counted closed loop with PROTECT on: v4 (neither chain succeeds), then v5 and v6 (R succeeds, N does not).
- [ ] A base-rate count on real sessions that writes ≥ 5 shadow files: BR1 W = 1 and BR2 W = 4 (both FAIL, bar 5; BR1 (`reflex-lab`: `docs/lab/base-rate/PREREG-BR1.md`), BR2 (`reflex-lab`: `docs/lab/base-rate/PREREG-BR2.md`)). Through the code corrected after BR2, BR2's reviews give W = 1 (post-hoc).
- [ ] BR3, on the bar the owner set on 2026-11-10 (design §3.3): tool-time files only, each scored by offline replay; not before 2026-12-10. Draft with recommended thresholds, awaiting the owner: BR3 (`reflex-lab`: `docs/lab/base-rate/PREREG-BR3.md`).
- [ ] A task family not written by the routing table's author before a user-facing release (design §6).

**Gate GB2 (BR1's preregistered rule):** no further synthetic loop grid until a base-rate count on real sessions writes ≥ 5 shadow files. BR1 and BR2 both failed it; loops v1–v6 stay as they are, and a V7 or later grid waits. BR3 is judged on its own bar (tool-time files, owner ruling 2026-11-10); a BR3 pass does not by itself satisfy GB2, whose count is unchanged. The BR3 draft recommends replacing GB2's count with "BR3 passes its bar" (its decision 8); until the owner confirms that, this paragraph stands.

**Gate GB (proposed, for the owner to set):** the pipeline reproduces a closed-loop round's admissions from its recorded reviews, deterministically, and a counted loop with protection on succeeds by the v3 rule. No user-facing release before the second-author family confirms the routing table.

### Phase C: pruning (done on one benchmark)

DESIGN (`reflex-lab`: `docs/lab/pruning/DESIGN.md`), Stages 0–2. ±10-point verdicts per stratum had no wrong verdict in calibration (Stage 0). Six lines were NO-OP alone and jointly NON-INFERIOR (Stage 2), and the decision held on Sonnet. Most pruned lines restated what the broker already refuses or reports: where a deterministic check refuses the wrong action, the prose restating it carries no load.

### Left open from this track

- The conflict PROTECT can't fix: a loop that learns a rule against the written policy leaves the project inconsistent. The `POLICY.md` corrections are external suggestions for the owner.
- cc-tickets: a policy for bugs that no longer reproduce (likely `defer <id> needs-info`), a flow-level hand-back to a person (a `user` terminal instead of a stop refusal), and edit-scope violations no flow can see.
- #223 (on triage hold): flow `err` attribution. The TS runtime already has the final-token help check; an unbound failing call still stamps every active run.

## Defaults

| Fork | Default | Why |
| --- | --- | --- |
| Compiler form | Offline CLI `reflex compile` (`pnpm compile:skill`), not `/reflex compile-skill` | Runtime model calls remain excluded except the opt-in local `match: llm:` judge (2026-11-12 amendment above); AGENTS.md keeps runtime code minimal |
| Who extracts rules | Deterministic lowering (`reflex compile --deterministic`) or offline draft + deterministic gate + human review | Same split as `harness-loop.ts`; prose cannot be parsed deterministically |
| Output state and scope | `state: shadow`, pack scope | Packs accept flows; harness scope refuses them; nothing blocks before evidence |
| Steps with no fact-printing tool | `ok:` act-success facts (SPEC §13.4) | Avoids spoofable echoed facts in current candidates; prototypes keep their historical pins |
| First skill | One scoped, approved SOP with pinned source precedence | Do not compile a superseded procedure or substitute synthetic success for real G1 |
| Lab model | `zai/glm-5.3` on the OMP lab host; `claude-haiku-5-5` in the cloud lab | `reflex-lab` default; the cloud lab replicates on Sonnet 5.5 where a decision changes a shipped document |
| Phase B reviewer | Haiku with `retro`'s procedure, on labelled sessions only | Phase A2: every cause found, no false alarms, about a tenth of Sonnet's cost |
| Token source | OMP session usage fields (`<run>/agent/sessions/**/*.jsonl`) | Recorded per run in `results.jsonl` and `manifest.json` |
| #87 | Merged (`3113bb0`), kept, no further investment | 0.6% base rate, no backtest gain, and H4's real cause was zero failures |
| G1 bar | Success within 1 in 10 runs of the skill arm, tokens down 30% | Enough to justify a compiler; adjustable |
| G4 bar | 30 pairs across 10 sessions | Below that, the miner would rarely fire |

## Dependencies and risks

| Risk | Effect | Mitigation |
| --- | --- | --- |
| Skills are already lazy-loaded | Only the skill's name and description sit in the prompt; the body loads on use. Savings may be 5–15k per invocation, not 50k at turn 0 | Measure in G1 before claiming numbers |
| Flows cannot carry reference material | API details and judgment calls stay in the skill | Keep a slim skill; compile only the enforceable part |
| Wrong block halts work | A bad compiled guard stops a real session | Shadow first, `stuck` and `maxStopBlocks` brakes, one flow activated at a time |
| Compiler invents rules the skill never said | Structurally valid but wrong guards | Provenance footer quoting the source line, human review, shadow week |
| Historical echoed facts are spoofable | A shell can claim a skipped step | Current hook-only candidates use `ok:`; retain echo-based runs only as pinned history |
| Lab tasks do not trigger | Inconclusive results, as H4 showed | Control-arm screening before A/B; unknown outcomes are not control failures |
| Provider quota or route failure | Incomplete runs, not an efficacy verdict | Use current route authorization and pacing; a past quota-exhaustion date does not establish present availability |
| Kill test fails | Harness pillar stops | Flows are judged on their own gate, G1 |
| Four hosts | Host-specific behavior drifts across OMP, Pi, Claude Code, and Codex CLI | One host-neutral runtime; conformance cases first; `pnpm acceptance:cc` and `scripts/smoke-codex.mjs` for host wiring |
| One benchmark author | Every routing-table row comes from the same author's task families | A family written by someone else before a user-facing Phase B release |

## Not in this plan

- `/reflex compile-skill` inside the runtime.
- Chained reflex clauses (`after:`, `since:`, `mark`). F2 sub-flows for Directors and registry R2 counts-only export are now approved in the [behaviour-layer program](archive/specs/2026-11-12-behavior-layer-program.md); this does not approve the rest of the registry.
- Live "tokens saved" claims beyond a labelled estimate.
- Mining compiled rules from errors and corrections; shadow divergence covers it for now.
- Fixing missing skills in other repos (`aegis-submit-and-wait`, `orchestration-ledger-protocol`, `code-quality-review`). Fix them at the source.
