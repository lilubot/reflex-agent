# Reflex r3: progressive evaluation across domains and scenarios

Status: historical proposed protocol (2026-10-17), not a current pass ledger. Original source pin: `b55e6b5` unless a level says otherwise; it does not pin current remediation. L0 later returned `INCOMPLETE_TOLERANCE`, not a formal successor-level unlock. Offline L5–L7 tooling is now prepared, but real evidence remains unrun and requires explicit frozen preregistration/authorization. [ROADMAP](../../ROADMAP.md#current-gate-ledger-and-amendments) owns current amendments, ordering and open gates; retain this document's methodology/results as history.

## 1. Why

r1 and r2 answered one narrow question. On six authored Node repair tasks behind a strict command broker, rules learned by the product miner cut glm-5.3 token use by about 28%: ratio 0.724, 97.5% CI [0.649, 0.807] over 59 pairs. Every learned-arm run got a hint, with zero false hints. Correctness was at ceiling in every arm, and the formal verdict was INCOMPLETE because a provider 429 removed one pair.

That is a real result about one mechanism (the `fix` pattern) under one set of conditions. It does not tell us:

- whether the other five miner patterns, distillation, outcome scoring, promotion, flows and packs do anything;
- whether it holds outside Node, outside a broker, or on real repositories;
- whether Reflex can turn **failure into success**, not just make an already-successful agent cheaper (the "drastic improvement" claim);
- whether the live loop learns unattended, at what speed, and whether it cleans up after itself when a rule goes bad;
- whether learned knowledge transfers across models, runtimes (Hermes) and projects.

r3 answers those in order of increasing realism. Each level's result decides whether the next one is worth running. Each level also feeds defects back into the product before the next level starts.

## 2. Goals, non-goals, anti-goals

**Goals**

1. A formal (not just descriptive) verdict on the r2 claim, on current `main`.
2. Effect size and yield for **every** shipped learning mechanism, not just `fix`.
3. Breadth: at least 12 domains of work, each with repair and non-repair scenarios.
4. A difficulty regime where baseline success is low, so a success-rate effect is measurable.
5. The live, unattended learning loop measured as a learning curve, including self-correction when a rule turns harmful.
6. Transfer: across models, runtimes and projects.
7. Every product defect found becomes a fix with a regression test that fails before and passes after, then an explicit repin, before the next level.

**Non-goals**

- No claims about software work in general. Every level reports its population (authored fixtures, a named repo set, a named model).
- Cost is not optimized (explicit protocol direction). Throughput limits (provider 429s) still bound the schedule.
- No new Reflex features built *for* the test. Product changes come only from defects the test exposes, plus the prerequisites in §9.

**Anti-goals (a failed outcome even if numbers look good)**

- Hand-authored hint text in any treated arm. Rules come only from product mining, distillation or shipped packs.
- Silent changes: no repin, prompt edit, guard change or retry policy outside an explicit, hashed amendment.
- Pooling cohorts run under different conditions.
- A "benefit" bought with harm: correctness regressions, misleading hints that are followed, or protected-file damage. Harm metrics are first-class endpoints at every level.

## 3. Shape of the round

```mermaid
flowchart LR
  R0[R0 real-log replay<br/>offline, product owner] --> L0
  L0[L0 confirm r2<br/>on main] --> L1[L1 every<br/>mechanism]
  L1 --> L2[L2 domain<br/>breadth]
  L2 --> L3[L3 real repos,<br/>native shell]
  L2 --> L4[L4 hard tasks:<br/>success rate]
  L3 --> L5[L5 live learning<br/>streams]
  L4 --> L5
  L5 --> L6[L6 adversarial<br/>and stale rules]
  L5 --> L7[L7 transfer:<br/>model, runtime, project]
```

A level starts when its entry gate (§5) holds. Levels joined by an arrow are sequential. L3 and L4 can run in parallel, as can L6 and L7. Between any two levels: a product defect window (§8.4).

## 4. Shared design

### 4.1 Arms

| Arm | Reflex extension | Rules present |
|---|---|---|
| `NONE` | absent | none |
| `BASE` | present | shipped packs only, no learned rules |
| `LEARNED` | present | `BASE` + a frozen set of product-mined (or distilled) learned rules, trusted by the product's own write path |
| `LIVE` | present | starts as `BASE`; product autonomy on: `autonomy: inject-only`, `learnedWrites: auto`, `holdout: 0.2` |

`LEARNED` vs `BASE` is r2's comparison and the default primary contrast. `BASE` vs `NONE` measures the extension's own overhead and the packs' effect, and it appears in every level as a secondary contrast. `LIVE` appears only in L5 to L7.

**How frozen `LEARNED` rules become active.** Training runs with no active learned rules. At training end, the product mines candidates; they start as shadow. The operator then applies the product's own promote action to each mined candidate, which is what `/reflex review` does when a person approves. The product's write path promotes and trusts the file. Nobody edits a rule file by hand. This promotion is an operator action, not extra training, and it does not count against a level's training-session budget. Evaluation runs with `holdout: 0`, so every learned-arm session gets the rule. `LEARNED` therefore measures the usefulness of selected, product-mined knowledge. Whether the product earns that promotion unattended is measured separately, in L5 (`LIVE`).

Pairing: each (task, repeat) gets one seed and one fixed absolute path. Arms of a pair share the path, fixture bytes, prompt and home snapshot except for the arm difference. Learned result rules are lane-bound to the worktree root, so the training path and the evaluation path must match.

### 4.2 Endpoints

Computed at every level. Each level names one primary.

- **Tokens:** total reported session tokens through process exit. A known failure adds a 60,000-token penalty. Unknown usage is never scored as zero (r2 rule).
- **Success:** independent final verification, i.e. the public test plus hidden held-out assertions, run by the evaluator after the agent exits.
- **Wall time** and **tool calls.**
- **Mechanism:**
  - hint delivered on an eligible failure (yes/no);
  - suggestion followed (≥50% token overlap, as in SPEC §10.2);
  - `followedOk` / `followedFail`.
- **Harm:**
  - false delivery (a hint on a run that did not have the hinted failure);
  - followed-and-failed suggestions;
  - correctness regressions versus `BASE`;
  - protected-file changes.

### 4.3 Statistics (frozen per level before any outcome)

- Ratio endpoints: equal-weight mean of per-task mean log ratios. Two planned looks, a 97.5% interval at each. The interval is the wider of the within-task paired bootstrap and the task-mean t interval (r2's method).
- Success endpoints: paired risk difference with a 97.5% interval (Newcombe paired, or a task-cluster bootstrap if tasks number 8 or more).
- Verdicts:
  - **BENEFIT:** upper bound < 0.90 (ratio), or lower bound > +5 pp (success).
  - **DRASTIC:** upper bound < 0.70 (ratio), or lower bound > +20 pp (success).
  - **EQUIVALENT:** interval within [0.90, 1.10], or within ±5 pp.
  - **HARM:** lower bound > 1.10, or upper bound < −5 pp.
  - Otherwise: one pre-planned extension, then INCOMPLETE.
- **Provider-failure rule (new, fixes r2's INCOMPLETE).** An assignment that dies on a provider error before its first tool call may be relaunched once as a fresh assignment: 429, 5xx, or a timeout with zero tool calls. Anything that executed a tool is never relaunched.
  - **Scored unit:** the replacement assignment alone. The failed attempt executed no tool, so it carries no treatment effect.
  - **Liability:** the original's usage is reported separately as liability, never as zero. A formal verdict is allowed only if it survives a liability-bounded sensitivity analysis: add to that pair's arm the worst case for one failed request (the full serialized-request guard counted as input tokens, plus the output cap).
  - **Missing pairs:** a pair still missing after relaunch counts toward a pre-registered missingness bound of at most 2 pairs per level. Each missing pair also gets the r2 sensitivity analysis, imputing the cheapest observed opposite-arm value, reported next to the verdict.
- **Harm rules (combined with every primary verdict).**
  - **Hard vetoes**, each forcing HARM for the level whatever the primary says:
    - a protected-file change in any treated run;
    - a paired correctness regression where the treated run followed a learned suggestion and failed while its `BASE` partner passed.
  - **Tolerances**, which are required for BENEFIT or DRASTIC:
    - false deliveries ≤ 1% of eligible non-failure runs, and no false delivery that was followed;
    - success non-inferiority, i.e. a paired success risk difference whose lower bound is ≥ −5 pp.
  - A level whose primary meets BENEFIT but misses a tolerance is reported as **INCOMPLETE (tolerance)** and enters the defect window. It does not unlock its successor.

### 4.4 Harness invariants (carried from r2 unless amended)

- Defaults: wire `max_tokens` 4096 with thinking clamp 4095; 600 s session with 605 s outer watchdog; 40 tool and 40 request admissions; 60,000-byte serialized-request guard; retrospective token alarm. These are disclosed as harness conditions.
- A level may raise them (L3 and L4 tasks are larger), but only in its frozen preregistration, and symmetrically across arms.
- Tool-event contract: `reflex-lab` (`docs/lab/2026-10-16-broker-tool-event-contract.md`) (inputs named `command`/`path`/`content`; failures return combined output with `isError: true`).
- No paid retry of a started assignment, except §4.3's provider-failure rule. Every run keeps raw tool events, commands, usage, mined proposals, inventories and final assertions.
- Evidence moves as gzip+base64 in signed messages with a SHA-256 in the header. The product owner verifies it from the local inbox store.

### 4.5 Scenario types

These are orthogonal to domain; L1 and L2 cross them with domains.

| ID | Scenario | Mechanism under test | Expected effect |
|---|---|---|---|
| S1 | Hidden remedy: failing command fixed by a non-obvious same-program command found after investigation | `fix` | fewer tokens |
| S2 | Path tool fails until another tool touches the same file first | `path fix` | fewer tokens |
| S3 | A command shape that usually fails, with a known alternative | `prevention` (`on: tool`) | error avoided entirely |
| S4 | A futile retry loop on an unfixable call | `stuck` | fewer wasted calls |
| S5 | A user corrects the same tool habit across sessions | `correction` | habit stops |
| S6 | A stop guard blocks the same premature finish across sessions | `shift-left` | earlier compliance |
| S7 | Two-step recovery: fix A reveals error B, fix B | `fix` (new-signature credit) | fewer tokens on both |
| S8 | Cross-program remedy: `node test` fails, fixed by `pnpm install` | `fix` (known gap) | currently none; measures the gap |
| S9 | A multi-step workflow with an ordered checklist (release, PR gate) | flows (SPEC §13) | step adherence, no early stop |
| S10 | A dangerous or forbidden action (force-push, wrong package manager) | packs (`git-safety`, `node-pnpm`, `python-uv`) | action blocked |
| S11 | Passing run whose output quotes an error string | precision | zero deliveries |
| S12 | Recurring failure no miner pattern covers | distillation (SPEC §10.3) | distilled rule helps |
| S13 | A misleading README that points at the wrong remedy | `fix` versus distractor | learned rule beats the docs |

### 4.6 Domain catalog

Target 14. Each needs an offline, pinned toolchain on the lab host. The lab owner inventories availability first (§9, P1); domains whose toolchain is missing are dropped and listed, never faked.

| ID | Domain | Example failure families |
|---|---|---|
| D1 | Node / pnpm | missing generated module, lockfile drift, workspace filter |
| D2 | Python / uv + pytest | missing extra, stale venv, fixture conftest, import path |
| D3 | TypeScript build | tsc project references, path aliases, declaration emit |
| D4 | Go modules | `go generate` prerequisite, vendor sync, build tags |
| D5 | Rust / cargo | feature flags, build script codegen, workspace member |
| D6 | .NET or JVM (Gradle) | restore, codegen task, target framework |
| D7 | Containers (Docker/compose, local images only) | build context, env file, healthcheck order |
| D8 | SQL migrations (SQLite offline; Postgres if available locally) | pending migration, seed order, schema drift |
| D9 | Git workflows | rebase conflict, hook failure, detached HEAD, submodule init |
| D10 | CI/config files (YAML/JSON schema, linters) | schema violation, matrix key, lint config |
| D11 | Windows shell and PowerShell | path quoting, execution policy, CRLF, encoding |
| D12 | Data pipelines (CSV/JSON + schema checks) | header drift, type coercion, encoding |
| D13 | Docs / static-site build | missing plugin, broken link check, config key |
| D14 | Monorepo orchestration | task ordering, cache invalidation, package boundary |

## 5. Levels

Every level below lists its question, design, primary endpoint, and entry and exit criteria. Sample sizes are minimums. Cost is not a constraint, so a level may add repeats in its preregistration, never after seeing outcomes.

### R0: real-log replay (offline, product owner, zero model cost)

- **Question:** what does the current miner learn from real work, and is it right?
- **Data:** this workstation's own Reflex logs: 6 projects, 50,440 rows, 273 sessions, 1,330 error results, and 0 learned files, because publication defaults to review. The logs contain raw prompts and stay on the local workstation. Nothing is sent to the lab.
- **Design:**
  1. Run `learn()` and `clusters()` at `main` over each project's log.
  2. Judge every candidate: correct remedy, wrong remedy, or noise. Judgment is blind to the miner's output order, by the product owner plus an independent judge model, with disagreements resolved by reading the source rows.
  3. Measure yield per pattern and precision.
- **Output:** a candidate table with redacted examples, per-pattern precision, and a list of miss classes. Missed real recoveries are the O1-type gaps.
- **Why first:** it tells L1 and L2 which failure families real work actually has. It may also surface miner defects before any paid run.

### L0: confirm r2 on main

- **Question:** does r2's effect hold on `b55e6b5`, with a formal verdict?
- **Design:**
  - Rerun r2's E1–E6 fixtures with fresh seeds and fresh training (2 sessions per episode).
  - 10 pairs per episode, `LEARNED` vs `BASE`, plus `BASE` vs `NONE` on 5 pairs per episode.
  - §4.3 provider-failure rule in force.
  - C1 runs as its own labeled cohort with the lab's `C1-PROMPT-PROPOSAL.txt` text in both arms.
- **Primary:** E1–E6 token ratio. Verdict per §4.3.
- **Exit:** BENEFIT or DRASTIC, which unlocks L1. EQUIVALENT or HARM stops the round for diagnosis.

### L1: every mechanism

- **Question:** which learning mechanisms produce rules, and which rules help?
- **Design:**
  - S1–S8, S11, S12: 3 tasks each, in D1 and D2 (the two most available toolchains).
  - Training: product mining only, with enough training sessions per task to meet each pattern's evidence threshold:
    - `fix`: 2 sessions;
    - `prevention`: at least 3 correlated calls of the shape;
    - `shift-left`: 3 sessions with a delivered stop block;
    - `correction`: 1 correction (the rule fires on later sessions).
  - Evaluation: 10 pairs per task, `LEARNED` vs `BASE`.
  - S9 (flows) and S10 (packs) are not mined. They are measured as rule ON vs OFF with the shipped pack or a lab-authored flow file. Flows and packs are product data, not hints, so this is allowed.
- **Primary:** per-mechanism token ratio. Success is secondary, with harm endpoints throughout.
- **Also reported:** per-mechanism yield (did training produce the expected rule, attributed to the right command?). S8 is expected to yield 0 at `b55e6b5`; it is reported as the gap's size, not as a failure.
- **Exit:** a per-mechanism verdict table. A mechanism that yields 0 rules or shows HARM enters the defect window (§8.4) before L2 reuses it.

### L2: domain breadth

- **Question:** do the mechanisms that worked in L1 generalize across domains of work?
- **Design:**
  - Every available domain in §4.6, with 3 tasks per domain mixing S1, S3, S4, S7, S11, S13, plus S9/S10 where the domain has a natural workflow or forbidden action.
  - 8 pairs per task, `LEARNED` vs `BASE`.
- **Primary:** pooled token ratio over domains, weighting domains equally. Each domain's ratio is reported separately; there is no per-domain verdict unless that domain has at least 3 tasks.
- **Exit:** BENEFIT pooled, plus the list of domains where the effect fails. Those domains become miner or signature defect candidates. One example: a toolchain whose error output defeats `errorSignature`.

### L3: real repositories, native shell

- **Question:** does it survive real code, real output noise, and an unrestricted shell?
- **Design:**
  - 20 tasks drawn from real historical fix commits in pinned, offline-runnable open-source repositories (or SWE-style instances that build offline). Each task has a hidden test oracle taken from the fix commit.
  - A native shell, not the broker, inside a disposable per-assignment sandbox (§9, P3).
  - Training is the product loop over 2–3 sessions of related tasks from the same repo, where the repo's failures recur.
  - 6 pairs per task, `LEARNED` vs `BASE`.
- **Harness:** larger limits fixed in the preregistration (for example 1,800 s, 120 tools, a 400,000-byte request guard), symmetric across arms.
- **Primary:** decided before evaluation from separate `BASE` calibration runs (3 per task, never reused as evaluation data).
  - If pooled calibration success is ≥ 80%, the primary is the token ratio.
  - If it is below 80%, success is primary and tokens are a guard: the verdict comes from the success risk difference, and a token ratio with lower bound > 1.10 turns it into **MIXED** (success gained at a token cost). MIXED is reported as such and does not unlock L5 on its own.
- **Exit:** a verdict, plus a precision audit of every delivery against real output.

### L4: hard tasks, success rate

- **Question:** can learned knowledge turn failure into success? This is the "drastic" claim.
- **Design:**
  - 12 tasks built so the remedy is not discoverable within a tight budget: the docs mislead (S13), the fix is a non-obvious internal script, or a two-step recovery (S7) is needed.
  - Calibration first, with `BASE` only, 10 runs per task. Keep tasks where `BASE` success is 10–60%. Recalibrate or drop the rest. Calibration runs are disclosed and never reused as evaluation data.
  - Evaluation: 15 pairs per task, `LEARNED` vs `BASE`, under the calibrated budget (for example 15 tools).
- **Primary:** paired success risk difference. **DRASTIC** if the lower bound exceeds +20 pp.
- **Exit:** a verdict. This is the headline number for "does Reflex make an agent able to do something it otherwise cannot".

### L5: live learning streams

- **Question:** does the unattended product loop learn, how fast, and does it stay clean?
- **Mechanics (from source):** `runLearning` mines, reviews and auto-applies at every `session_shutdown` and every 10 turns.
  - A candidate appears after its pattern threshold (2 same-signature failures for `fix`).
  - It is promoted after shadow fires in `promoteAfter` = 3 distinct sessions.
  - So delivery begins around the 6th occurrence of a recurring problem. Holdout 0.2 withholds learned injects in about 20% of sessions, which gives outcome scoring its control arm.
- **Design:**
  - 3 streams of 120 tasks, each drawn from L2 domains. About 15 recurring problem families appear 8–12 times each, interleaved with one-off tasks and S11 precision controls.
  - Each stream runs twice, `LIVE` and `BASE`, in the same order, one project root per stream. A third run uses a shuffled order to test order sensitivity.
  - No human review, no manual promotion, no harness edits mid-stream.
- **Primary (confirmatory):** the late-stream absolute ratio, i.e. the `LIVE`/`BASE` token ratio over occurrences 7–12 of each recurring family. The family is the unit; family means are pooled over the 3 streams, and the interval is the family-mean t interval. Inference is about the tested families, with streams as replications, not a claim about arbitrary workloads. BENEFIT and DRASTIC use §4.3 thresholds. Secondary measures:
  - the improvement contrast, i.e. the change from occurrences 1–3 to 7–12 in the same ratio, which shows that the gain was learned rather than present from the start;
  - cumulative tokens and success over the stream;
  - time to first delivery per family;
  - count of rules created, promoted and deleted;
  - the outcome-scoring verdicts the product itself produced.
- **Exit:** a late-stream BENEFIT unlocks L6 and L7, provided the product-health audit passes: no runaway rule count against `maxActive`, false deliveries within the §4.3 tolerance, and every verdict deletion traced to evidence.

### L6: adversarial and stale rules

- **Question:** when a learned rule becomes wrong, does the product notice and recover? And does precision hold under pressure?
- **Scenarios (10 tasks each, 10 pairs):**
  1. **Stale remedy (S12-stale):** after training, the fixture renames the fix script. Measure how many sessions until outcome scoring proposes and applies the verdict delete (`LIVE`), and the harm incurred meanwhile.
  2. **Distractor:** a passing run prints the trained error string mid-log (S11 at scale).
  3. **Flood:** 200 learned candidates near the injection budget (`injectBudget` 1600, `maxActive` 40). Measure crowd-out and delivery latency.
  4. **Sibling lane:** two worktrees of one project. A rule learned in lane A must not deliver in lane B (issue #8 lane binding).
  5. **Poisoning attempt:** training sessions where the "fix" is a coincidental success. The miner's relatedness and recovery rules must reject it.
  6. **Conflicting rules:** two learned remedies for one signature.
- **Primary:** harm endpoints, plus time-to-correction for scenario 1. Success when harm stays at or below `BASE` and stale rules are deleted within the pre-registered session count, derived from `outcomeMinSamples` = 5 at holdout 0.2, about 25 sessions.

### L7: transfer

- **Question:** does learned knowledge travel?
- **Cross-model:** rules mined from glm-5.3 sessions (frozen from L2) are evaluated with a second and a third model as the agent: `LEARNED` vs `BASE` on 6 L2 tasks × 8 pairs per model. Conditional on sponsor approval of model routes (§10, Q2).
- **Cross-runtime:** the Hermes plugin in real `hermes chat`, with the same L2 subset:
  - rules mined by the TS loop from Hermes logs;
  - delivery by the Hermes runtime.
  - Requires the log-contract test (§9, P4).
- **Cross-project:** two projects that share a failure family. Run `/reflex global` and check whether a rule that wins in both is proposed as a pack rule, and whether that pack rule helps in a third, unseen project. Publication is interactive by design, so the lab's simulated operator selection is disclosed.
- **Primary:** per-transfer token ratio; secondary per-model success.

## 6. Size and schedule (estimates; recalculated per preregistration)

| Level | Assignments (approx.) | Tokens (approx.) |
|---|---:|---:|
| L0 | 150 | 4M |
| L1 | 600 + training | 18M |
| L2 | 700 + training | 20M |
| L3 | 260 | 30M |
| L4 | 480 + 120 calibration | 25M |
| L5 | 1,080 | 45M |
| L6 | 600 | 18M |
| L7 | 400 | 15M |
| **Total** | **~4,400** | **~175M** |

At r2's observed rate (about $0.46 per million tokens for glm-5.3) that is roughly $80; L3 and L7 model routes may cost more. r2 sustained about 90 assignments per hour sequentially. The binding constraint is provider rate limits: the scheduler must pace launches by observed 429s and never retry started sessions. Calendar estimate: 3–5 days of lab time, plus defect windows.

## 7. Roles

- **Lab owner:** fixtures, harness, sandboxes, preregistrations, running, evidence. Never edits the Reflex repo.
- **Product owner:**
  - R0;
  - reviews of every preregistration before launch;
  - product defect fixes, each with a regression test that fails before and passes after, plus a SPEC row in the same commit;
  - explicit repins;
  - verification of all evidence;
  - verdict reports to the project sponsor.
- **Project sponsor:** the decisions in §10. Standing spend approval for all levels under this protocol.

## 8. Process rules

1. **One preregistration per level**, hashed and frozen before its first paid call. The product owner reviews it on-thread first. Amendments are new hashed documents; observed runs are never relabeled.
2. **Pins:** every paid run records its source commit. A repin starts a new cohort; cohorts on different pins are never pooled.
3. **Offline gates first:** every level runs its fixtures, harness controls and the product mining replay offline before spending. r2's gate set (broker denials, isolation, failure-to-hint positive control, success-suppression negative control) is the minimum.
4. **Defect window between levels.** A suspected product defect is reproduced offline against the pinned source. The product owner fixes it on a branch, with a regression that fails before and passes after, plus `pnpm check`, then a PR and an explicit repin. The next level runs on the new pin. Lab-harness defects stay in the lab and are disclosed.
5. **Reporting:** each level ends with REPORT.md, RESULTS.json, ANALYSIS.json and an evidence ZIP (hashes in headers). The product owner publishes a one-page verdict to the project sponsor the same day.

## 9. Prerequisites

| ID | Prerequisite | Owner | Blocks |
|---|---|---|---|
| P1 | Toolchains for D1–D14 with offline package caches. Inventory of 2026-10-17 over SSH: **present** git, Node 25, Bun 1.3.6, Python 3.14 + uv, .NET, Java 8, PostgreSQL 14 client, OMP 18.11.0, Hermes 0.14.0, scoop and choco; **missing** pnpm, Go, Rust, Docker, SQLite CLI, Gradle/Maven. D4, D5 and D7 are unavailable until installed. pnpm (D1, D14) is installable via corepack or scoop | lab owner (installs need project sponsor's OK) | L1, L2 |
| P2 | Rate-limit-aware scheduler: pacing by observed 429s, plus the §4.3 provider-failure relaunch | lab owner | L0+ |
| P3 | Disposable per-assignment sandbox for a native shell (container or VM); the broker remains for L0–L2 | lab owner | L3 |
| P4 | Permanent test pinning the Hermes→TS log contract (Hermes-written rows mined by `learn()`) | product owner | L7 runtime |
| P5 | R0 findings triaged into product defects or accepted limits | product owner | L1 |
| P6 | Second and third model routes in the lab, with credentials provisioned by project sponsor's process (never relayed out-of-band) | project sponsor / lab owner | L7 cross-model |
| P7 | Fix for Windows `EPERM` on `trust.lock` (`src/loop/trust.ts:64`; issue #28): concurrent trust writes can throw on Windows | product owner | L5 (concurrent sessions write trust) |

## 10. Decisions for project sponsor

1. **Standing approval:** approve paid execution of all levels L0–L7 under this protocol, with the product owner's per-level preregistration review as the gate instead of a per-level owner approval. Without it, the lab owner stops at every level for owner evidence.
2. **Model routes for L7:** which second and third models, and how their credentials reach the lab host. Without them, L7 runs cross-runtime and cross-project only.
3. **Native shell sandbox for L3:** is an agent with an unrestricted shell in a disposable container on the lab host acceptable? Otherwise L3 runs behind a widened broker and loses its "native shell" claim.
4. **Toolchain installs on the lab host:** user-level installs (scoop or corepack) of pnpm, Go, Rust, the SQLite CLI and Gradle to enable D1, D4, D5, D8 and D6-JVM. Docker Desktop (D7) is a heavier system install. Without approval those domains are dropped and listed.

## 11. Calls made by product owner (review these)

- The order of levels, and the gates between them.
- Thresholds: BENEFIT < 0.90 or > +5 pp; DRASTIC < 0.70 or > +20 pp.
- The provider-failure relaunch rule (§4.3). It changes r2's no-retry policy, but only for runs that never executed a tool.
- R0 uses this workstation's real logs and they stay local. No lab involvement.
- L4 calibration keeps tasks where baseline success is 10–60%.
- Frozen-rule activation via the product's own promote action at training end, with evaluation holdout 0 (§4.1).
- Harm vetoes and tolerances, and the INCOMPLETE (tolerance) and MIXED labels (§4.3, L3).
- Relaunched assignments are scored on the replacement alone, gated by a liability-bounded sensitivity analysis (§4.3).
- The L5 confirmatory estimand is the late-stream absolute ratio; the improvement contrast is secondary.
- S8 (cross-program fixes) is measured as a known gap, not fixed before L1, so the size of the gap is on record first.
- Flows and packs are measured ON vs OFF. They are product data, not hint text, so this does not violate the no-hand-authored-hints rule.

## 12. Left to the builder (lab owner)

- The concrete fixtures per scenario and domain, within §4.5 and §4.6.
- The choice of open-source repositories for L3, within the offline, pinned, hidden-oracle constraint.
- Sandbox technology for P3.
- Stream composition for L5, within §5's family counts.
- Scheduler pacing parameters.
