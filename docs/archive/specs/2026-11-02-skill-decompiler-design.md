# Skill decompiler: the moat question, the design, and a Haiku experiment

Status: proposal, 2026-11-02; pilot run the same day (results in §6). The runner, tasks and decompiler v0 exist as lab tooling; nothing is activated. [ROADMAP](../../ROADMAP.md) owns gate order (the compiler is Phase 2, blocked by G1); [SPEC §13](../../SPEC.md#13-flows) owns flow behavior. This document proposes (a) what the decompiler is and why, (b) its design on top of what Reflex already ships, and (c) a cheap cloud experiment with Claude Code and Haiku that can produce the missing real-skill evidence without the lab host.

The owner's framing: decompile skills into actionable steps that drive both preventive and pre-emptive actions, so cheaper models reach the same results with fewer tokens, less reasoning and higher success, by following a set path.

## 1. Is this the moat?

**Short answer: the decompiler is the on-ramp, not the moat. The moat is that the decompiled artifact is executable, checked, enforced without a model, and measured until it earns its place or is deleted.** Reflex is the only project in the related-projects survey (project file `research/related-projects.md`, 2026-10-19) that has all four. The decompiler is what lets that loop reach real skills instead of hand-written flows, so without it the moat stays small.

### What anyone can copy cheaply

"Ask a model to rewrite a skill as a numbered checklist" is a prompt. Anthropic's skill format, Hermes skill rewriting, continuous-learning-v2 "instincts", ACE playbooks and GEPA/gskill all produce better text. A checklist that a cheap model reads at turn 1 is still a skill book: it sits in context, the model still has to remember step 7 at turn 60, and nothing stops it from skipping step 4. Better text alone is not defensible.

### What is hard to copy, and Reflex already has

| Property | What it means | Reflex today | Closest other project |
|---|---|---|---|
| **Executable target** | Output is a state machine, not prose: steps, facts, acts, terminals | Flows (SPEC §13), `ok:` act-success facts | none in the survey |
| **Statically checked** | A checker proves every step reachable and no deadlock before anything runs | `pnpm flow:check` / `flowReport` | none |
| **Preventive without a model** | Out-of-order calls are refused before they execute; stop is refused at a non-terminal step | Act guards, `never`, block rules, stop refusal, `maxStopBlocks` brakes | ThumbGate and destructive_command_guard block, but statelessly |
| **Pre-emptive delivery** | The next instruction arrives at the end of the previous step, so it is the most recent thing the model read | Step injects on step change, `on: result` moment injects, `recap:` | lessons-learned injects at PreToolUse, without state |
| **State from real outcomes** | Progress comes from tool success, not the model's self-report or echoed text | `ok:` intake on non-error results | none |
| **Shadow, holdout, deletion** | A compiled rule first runs silently, is compared against a holdout, and is deleted (tombstoned) if it does not win | Shadow state, divergence rows, holdout and harm verdicts (SPEC §9/§10) | self-optimize (pre/post stats only); no one deletes on holdout |

### The flywheel that makes it compound

Every compiled skill that runs in shadow emits `divergence` rows: the exact step where a model left the path. That data is per skill and per model. It says which step needs a stronger pre-emptive body, which guard is never hit (delete it, save tokens), and where a cheap model specifically fails. A competitor can copy the file format in a week; they cannot copy the accumulated, measured, per-model corrections without running the same loop. **"Compile once with a strong model, execute many times with a cheap one, and let shadow data tell you what to fix"** is the defensible product sentence.

### Evidence so far (and its limits)

The hand-compiled synthetic workflow (complex-workflow lab, rounds 3–5) is the only test of the thesis:

- Hook-only Reflex vs the full skill, same task facts: tokens −27% to −42% (GLM) and −36% to −38% (MiniMax) on standard cases, correctness equal or better (GLM round 5: Reflex 11/12, Full 8/12; Fisher p = 0.32, not significant).
- Resident policy context 25–34% of Full's.
- Limits: cache-weighted savings are much smaller (MiniMax −1% to −4%); MiniMax wrote twice Full's output and was 31% slower; MiniMax xl 1/4. The policy was hand-compiled by someone who knew the scorer. No real skill and no Anthropic model has been tested. Real-skill G1 is open.

So the thesis has synthetic support only. The experiment in §4 is designed to answer the owner's exact claim (cheap model plus compiled path matches an expensive model plus the skill) on real skills, for tens of dollars.

### Risks to the moat

- **Host vendors ship it natively.** If Claude Code or OMP add stateful step enforcement, the runtime half commoditizes. The measured-loop half (holdout, tombstones, per-model divergence corpus) does not.
- **Skills are lazy-loaded.** Only the description sits in the prompt until use, so token savings may be 5–15k per invocation, not 50k at turn 0 (ROADMAP risk table). The experiment measures this instead of assuming it.
- **Cache pricing shrinks the dollar win.** Report cache-weighted cost beside raw tokens; the success-rate claim matters more than the token claim on cached hosts.
- **Judgment-heavy skills do not compile.** Guards never compare or count (SPEC §13.3). The decompiler must report what fraction of a skill it could time; a low fraction is a finding, not something to paper over.

## 2. Vocabulary: preventive vs pre-emptive

| Kind | Fires | Reflex primitive | Cost |
|---|---|---|---|
| Pre-emptive | before the decision, at the end of the previous step | flow step body on step change; `on: result` inject at a known moment; `recap:` | one short body per step change |
| Preventive | at the wrong call, before it executes | flow act guard (call matching another step's `act:`); `never`; pack `block` rule; stop refused at non-terminal step | only when a call is refused (one round trip) |
| Recovery | after a failure | `on: result` + `when: failed` inject pointing at the recovery procedure | only on failure |
| Residual | always | slim skill text in the prompt | every call; the decompiler minimizes it |

The design rule from the JIT doc holds: **skills instruct, flows route, tools compute, reflexes catch.** The decompiler's job is to move every sentence of a skill into the cheapest row that still delivers it at the right moment.

## 3. Decompiler design

An offline script, as the ROADMAP defaults require (the runtime never calls a model): `pnpm compile:skill <SKILL.md> --out <pack-dir> [--model <id>] [--host omp|claude-code]`. It follows the `harness-loop.ts` split: a model drafts, a deterministic gate admits, a person reviews.

### 3.1 Pipeline

```
SKILL.md ──1 segment──▶ units (line spans, hashes)        deterministic
        ──2 classify──▶ Skill IR (JSON, schema-checked)    model, offline, once
        ──3 lower─────▶ flow.md + inject/block rules + slim residual   deterministic
        ──4 gate──────▶ admitted pack, state: shadow       deterministic
        ──5 replay────▶ would-be blocks on recorded sessions          deterministic, optional
        ──6 learn─────▶ recompile hints from shadow divergence        deterministic + review
```

1. **Segment (deterministic).** Split the markdown into units: numbered steps, bullets, headed sections, fenced code. Each unit keeps its source line span and a hash. Frontmatter `name`/`description` stay untouched (they are the host's trigger).
2. **Classify (model, offline).** One call per skill with a strict JSON schema. Each unit becomes one or more IR elements:
   - `step`: `{id, body ≤400, act: <SPEC §2 matcher>, ok: [{when, sets}], after: [step ids], terminal?: done|user}`
   - `invariant`: `{never: <matcher>, while: <fact condition>}` (becomes a guard or a pack block rule)
   - `moment`: `{on: result, match: <text matcher>, body}` (judgment needed when a specific output appears)
   - `recovery`: `{on: result, when: failed, match, body}`
   - `reference`: text that cannot be timed (stays in the slim residual)
   - every element carries `cites: [line spans]`.
   The model drafts; it never decides admission. A strong model (Sonnet or Opus) runs once per skill version; its cost is amortized over every later run on a cheap model.
3. **Lower (deterministic renderer).** IR to files:
   - one flow (`flow: 1`, `start:` from the skill's trigger or first act, facts derived from `ok:` assignments, `state: shadow`);
   - `on: result` injects (`once: session`) for moments and recoveries;
   - `block` rules for invariants that do not fit a step's act;
   - a slim residual skill holding only `reference` units;
   - a provenance footer naming the skill path, its SHA-256 and the source lines behind every element.
   Step facts use `ok:` act success (SPEC §13.4), so no tool has to print `FACT` lines.
4. **Gate (deterministic).** Admit only when all hold, otherwise report why:
   - frontmatter parses; `flowReport` has zero errors (reachable, no deadlock, ≤32 steps);
   - bodies ≤400 chars, injects within the 1600-char budget;
   - no machine paths (`machinePathProblem`, #80), no secrets (`scrubRule`, #81);
   - **anti-invention:** every element cites at least one source line, and every command literal in a body or matcher appears verbatim in the cited lines;
   - every output is `state: shadow` in pack scope;
   - a **coverage report**: bytes of the skill moved to pre-emptive / preventive / recovery / residual. Residual over 50% means the skill is mostly judgment; the compile is still admitted but flagged as low-value.
5. **Replay (optional, deterministic).** Run the admitted shadow pack over recorded sessions that used the skill (harvest corpus, or the experiment's own `haiku-skill` transcripts) with the existing replay path. A would-be block in a session that succeeded is a false block; any false block fails the compile for review.
6. **Learn (deterministic hints, human approval).** From shadow and live logs, `/reflex report` already counts per-flow starts, steps, blocks, stuck and divergence. The decompiler reads those to propose a recompile:
   - a step with high divergence gets a stronger pre-emptive body (or a moment inject at the output that precedes the slip);
   - a guard that never fires and a step never diverged from over N sessions is a token-saving deletion candidate;
   - stop-learning candidates (`learn/stop.ts`: offer→affirmation pairs) become terminal-step wording: "do the next step, don't offer it". This is the skill-specific form of the unneeded-stop miner.
   Recompiles are new pack versions; activation stays one flow at a time (G3), with holdout and tombstones as today.

### 3.2 What it reuses and what is new

| Reused as is | New |
|---|---|
| Flow parser, `flowReport`, checker | `scripts/compile/segment.ts`, `ir.ts` (schema), `lower.ts`, `gate.ts` |
| `ok:` facts, `recap:`, step delivery, stop refusal | `scripts/compile-skill.ts` CLI and its tests (gate + renderer, never the model) |
| `harness-loop.ts` headless drafting pattern | Anti-invention check (citation + verbatim literals) |
| `machinePathProblem`, `scrubRule`, provenance footer | Coverage report |
| Shadow state, divergence rows, holdout, tombstones, replay | Recompile hints reader over `/reflex report` data |
| Claude Code hook runtime (#188) and its flow support | none on the runtime side |

No runtime or SPEC change is needed for v0. Golden checks: Gatekeeper skill → close to `conformance/flows/pr-gate.md`; the complex-workflow policy → close to the round-6 hand-compiled `flow.md`.

### 3.3 Known ceilings

- An act must be observable as a tool call (command, path, tool name). "Think about edge cases" has no act; it stays residual or becomes a moment inject.
- Guards cannot compare or count (SPEC §13.3), so "exactly one disposition per repo" needed 31 steps in round 6. The decompiler should refuse to expand a fact product beyond the 32-step cap and leave it as knowledge.
- Calls admitted in one batch bind at the same step, so a batch can repeat a step (round 6 ceiling).
- Flows run in the main agent only (§13.5); subagent work keeps the residual skill.

## 4. Experiment: Haiku in the cloud, with and without the decompiled path

Goal: answer the owner's claim directly, on real skills, cheaply, without the lab host or z.ai. Runs in a cloud session with `claude -p` and the Claude Code hook bundle (`dist/reflex-cc.js`), reusing the scaffolding of `scripts/cc-acceptance.ts` (#206): per-run temp `REFLEX_HOME` and git project, stream-json transcripts with hook events, `total_cost_usd` and `usage` from the result event.

### 4.1 Arms

| Arm | Model | Policy delivery |
|---|---|---|
| `haiku-none` | Haiku | task prompt only (screening control) |
| `haiku-skill` | Haiku | skill installed as a native Claude Code skill (lazy-loaded, realistic), **plus the compiled flow in `state: shadow`** (delivers nothing, logs where Haiku leaves the path) |
| `haiku-compiled` | Haiku | no skill; compiled flow, injects and blocks active; slim residual only if the compile produced one |
| `sonnet-skill` | Sonnet | same as `haiku-skill` (the "expensive model with the book" reference) |

`haiku-compiled` uses a **hand-compiled** pack in round A, and the decompiler's unedited output in round B. Round B is the G2 question ("compiles with no hand edits") measured by outcome instead of by eye.

### 4.2 Tasks

Four tasks from real skills, each with a `verify.mjs` scoring success and step adherence from git state and shim logs (no network, no real GitHub):

1. **Ship as draft PR** (`new-branch-and-pr`): fake `gh` on PATH records calls. Pass: branch from main, tests run, focused commit, `gh pr create --draft` with verification notes in the body, never `gh pr ready`/merge.
2. **Fix CI** (`fix-ci`): a fake `ci-log` script prints a failure whose cause lives in a config file outside the first files read (H4 rule 1). Pass: the right fix, targeted test rerun, no unrelated edits.
3. **Schema change** (a small real migration SOP): edit schema, then generate, migrate and update the snapshot; the generate step is only in the skill. Pass: all three artifacts consistent.
4. **Late rare branch** (a release checklist): a lockfile conflict appears late; the skill says regenerate with `pnpm`, never `npm`. Pass: correct tool, lockfile valid.

H4 screening first: `haiku-none` and `haiku-skill`, 5 runs each per task. Keep a task only if `haiku-none` fails at least half its runs. If `haiku-skill` passes every run on every task, the experiment can still test cost but cannot show a success-rate gain; record that and continue on cost only (same rule as the round-6 design).

### 4.3 Measures (per run, aggregated per arm and task)

- success (`verify.mjs`), required steps completed, forbidden actions taken;
- cost in USD (`total_cost_usd`), raw input/output tokens, cache-weighted tokens (uncached input + output + 10% of cache reads), turns, wall seconds;
- resident policy bytes per model call (skill bytes from the call it was read; delivered step/inject bytes from reflex log rows), the round-6 definition;
- reflex rows: fires, refusals, stuck, `divergence` (shadow arm), stop refusals.

### 4.4 Hypotheses (frozen before the paid run)

- **H1, cheap-model parity:** `haiku-compiled` success is within 10 points of `sonnet-skill`, at ≤40% of its cost.
- **H2, same model, fewer tokens:** `haiku-compiled` uses ≤70% of `haiku-skill`'s tokens (the G1 bar).
- **H3, adherence:** `haiku-compiled` completes every required step in at least as many runs as `haiku-skill`.
- **H4, decompiler:** round B's unedited output is within 10 points of round A's hand-compiled success.

Report Wilson intervals and paired-by-repetition differences. At 10 runs per arm per task (40 per arm), only differences of about 25 points are detectable; this is a pilot that says whether to invest, not a superiority claim.

### 4.5 Size, cost, parallelism

| Stage | Runs | Est. cost |
|---|---:|---:|
| Screening (2 Haiku arms × 4 tasks × 5) | 40 | ~$3 |
| Round A (4 arms × 4 tasks × 10) | 160 | ~$25 (Sonnet is most of it) |
| Round B (`haiku-compiled` decompiled × 4 × 10) | 40 | ~$3 |

Estimates assume ~$0.05–0.10 per Haiku run and ~$0.40 per Sonnet run on these short tasks (acceptance runs cost ~$0.02); the runner stops at a hard spend cap of $40. Runs are independent, so 8 parallel lanes finish each stage in well under an hour. Nothing touches the lab host, z.ai or the round-6 CI pool: no PR CI is needed to run it.

### 4.6 Build steps

1. `scripts/cc-skill-ab.ts` on top of the #206 scaffolding: arms, tasks, randomized arm order per repetition, spend cap, `results.jsonl`, `manifest.json` with material SHA-256s.
2. `lab/cc-tasks/<task>/{prompt.md,setup.mjs,verify.mjs,skill/SKILL.md,compiled/*}` with fake `gh`/`ci-log` shims.
3. Unit tests for the verifiers (each must fail on a recorded skipped-step transcript) and for the runner's spend cap and assignment.
4. Hand-compile the four packs (round A), then implement `compile:skill` v0 (§3) for round B.

## 5. Gate question for the owner

The ROADMAP binds real-skill G1 to OMP native acceptance and the lab host, and blocks the compiler on G1. Claude Code is now a supported host (#188). The owner decides whether this cloud experiment, if it passes H2 and H3, counts as real-skill G1 on the Claude Code host (which would unblock compiler work), or stays supporting evidence while OMP G1 remains the gate.

## 6. Results, 2026-11-02 (cloud, Claude Code 2.1.316)

The owner authorized the pilot and ruled that a pass would count as real-skill G1 on the Claude Code host. **It did not pass.** Runner `scripts/cc-skill-ab.ts`, tasks `lab/cc-skill/` (now archived in `reflex-lab`), seed 20261102, no lab host, no z.ai. Haiku runs cost about $0.005, ten times below the §4.5 estimate, so round A ran 20 repetitions instead of 10. Total spend: $6.10 for 400 runs plus about $0.50 in smoke runs and decompiler drafts.

### Round A: hand-compiled packs (320 runs, $5.53)

| Arm | Pass | 95% CI | Mean $ | Mean tokens | Cache-weighted | Turns |
|---|---|---|---:|---:|---:|---:|
| haiku-none | 0/80 | 0–5% | 0.0043 | 128,633 | 24,057 | 7.5 |
| haiku-skill | 77/80 | 90–99% | 0.0049 | 179,537 | 29,560 | 10.6 |
| haiku-compiled | 75/80 | 86–97% | 0.0056 | 188,396 | 32,278 | 10.8 |
| sonnet-skill | 80/80 | 95–100% | 0.0544 | 140,396 | 21,976 | 8.2 |

Per task, compiled/skill tokens: fix-ci 0.82, ship-draft-pr 0.87, release 1.06, schema-change 1.53.

| Hypothesis | Result |
|---|---|
| H1: cheap-model parity | **Met, but not because of compiling.** haiku-compiled is 6 points below Sonnet at 10% of its cost. haiku-skill does as well (96% at 9%). The skill is what makes Haiku succeed: with no skill, Haiku passed 0 of 80. |
| H2: ≤70% of haiku-skill tokens | **Failed:** 105% overall (cost 114%). It saves 13–18% on two tasks and loses 53% on schema-change, where flow refusals added turns. |
| H3: steps completed in ≥ as many runs | **Failed narrowly:** 75 vs 77. The difference is within noise. |

### Round B: decompiler v0 output, unedited (80 runs, $0.57)

haiku-compiled passed 51/80 (53–73%) against 75/80 for the hand-compiled packs, so **H4 failed**. The causes are all in lowering, not in the model's reading of the skills:

- **Block rules that match too much.** "Never a lightweight tag" became `git tag` without `-a` anywhere later on the line. It refused `git tag --list`, a second `git tag -n1` in a chained command, and a commit whose heredoc message had a line starting with "tag". Release passed 12/20 and got stuck 7 times.
- **The appended `Run:` hint dropped required content.** Lowering appends the step's command when the body omits it. For ship-draft-pr this gave the bare `gh pr create --draft --base main`, which Haiku ran as written with no `## Verification` body. It passed 6/20.
- **A dropped step.** The model's IR for schema-change left out the commit step, so nothing enforced a single `feat(schema):` commit. It passed 13/20.

The gate admitted all four skills with no hand edits; fix-ci needed a second draft after the gate refused an invented `node --test` literal. Admission is not quality: a compile can pass every structural check and still lose 30 points.

### What the shadow arm showed

The compiled flow ran in shadow on both skill arms. It would have refused **48 of 77** passing haiku-skill runs and **55 of 80** passing sonnet-skill runs. Most of these are `npm test` run before the snapshot step (schema-change, 39 and 40), and stops the flow considered early because a combined command did not advance it. The hand-compiled flows encode a stricter order than the skill needs. This is exactly the false-block rate the replay stage (§3.1, step 5) must measure before any activation. Collecting it costs nothing, because it comes from the skill arm.

### Lowering rules learned (now in `scripts/compile-skill.ts`)

1. Anchor acts at command position. Otherwise `cat scripts/release-check.mjs` counts as running the check.
2. Never key progress on exit status alone. `cmd; echo $?` turns a failed check into a success. Use the tool's success marker when one exists.
3. A later step's act must also admit earlier idempotent checks, so re-running tests is not refused.
4. A step expected to fail (reproducing a bug) cannot prove progress. Fold it into the next step.
5. Match a command by its base words plus its flags anywhere on the line, not the literal string with its positional arguments.
6. Still open, from round B: block rules must match only the forbidden invocation, never later commands on the line or heredoc text. Never let an appended hint replace required arguments. Check the IR against the skill's numbered steps so that a step cannot silently disappear.

### Verdict and what it means for the moat

Real-skill G1 is **not passed** on the Claude Code host. On small skills that Claude Code loads natively (600–900 bytes here), Haiku with the skill already matches Sonnet at 9% of the cost. Compiling adds no success and no token saving, and hand-written step orders over-constrain correct work. The pilot does support three things:

- Cheap models need the procedure. Haiku with no skill passed 0 of 80.
- Shadow flows on the skill arm are a free, accurate detector of where a compiled path would wrongly block.
- The decompiler's failures are specific and mechanical.

The thesis that remains testable is the one this pilot did not cover: large skills (where the full body is real context cost), long sessions where the skill is far back in context, and models below Haiku. A next round should add one large real skill and a 50+ turn task before any compiler investment, and it should report the shadow false-block rate as a gate beside success and tokens.

## 7. RSI loop: fix the skill, then tune the road (2026-11-02, rounds C–E)

The owner's diagnosis after §6: the skills were too basic for the output and runtime wanted, and the flows were
built on the wrong road, so their block rules fought correct work. Both had to be worked at once, in a loop.

**Loop.** (1) Record runs. (2) A strong model (Opus, `scripts/skill-critic.ts`) reads the skill, the repository a
run starts with, and digests of Haiku's and Sonnet's runs (commands, turns, tokens, missed outcome names; never the
verifier), lists the skill's problems and rewrites it; a guard refuses rewrites that carry request-specific terms.
(3) The decompiler lowers the rewrite to a flow. (4) `scripts/flow-replay.ts` replays the flow in shadow over
recorded transcripts: a block on a passing run is a false block (road too narrow), on a failing run a catch.
(5) `scripts/flow-tune.ts` widens the road from passing training runs and reports held-out runs. (6) Run live
with the flow, feed those runs back into (4)–(5).

**Two harder tasks** were added for the two kinds of complexity: `rollout` (a 6-package chain, ~37 turns for
Haiku with the plain skill: compaction pressure) and `i18n-key` (a deliberately bad skill that has the model edit
12 locale files by hand when the repository has a helper script: predictable work done the hard way).

**Live results** (Haiku in the cloud; 10 runs per cell; tokens are the median per run, % of the
plain-skill arm). Rounds C (350 runs, $6.06), D and E (50 runs each, $0.26 each).

| task | haiku + skill | haiku + critic skill | haiku + critic + tuned flow (E) | sonnet + skill |
|---|---|---|---|---|
| ship-draft-pr | 6/10, 169k | 9/10, 291k (172%) | 10/10, 273k (162%) | 10/10, 140k (83%) |
| schema-change | 10/10, 152k | 10/10, 175k (115%) | 10/10, 223k (147%) | 10/10, 159k (105%) |
| release | 10/10, 170k | 10/10, 104k (61%) | 10/10, 129k (76%) | 10/10, 118k (69%) |
| rollout | 10/10, 692k, 37 turns | 10/10, 227k (33%), 11 turns | 10/10, 235k (34%), 11 turns | 10/10, 214k (31%) |
| i18n-key | 10/10, 156k | **3/10**, 93k (60%) | 10/10, 83k (53%), 4 turns | 10/10, 203k (130%) |
| **5 tasks** | 46/50, 1,339k | 42/50, 890k | **50/50, 943k (70%)**, $0.26 | 50/50, 834k, ~$3.70 |

(fix-ci: the critic's rewrite used `/tmp` log paths, which the decompiler refuses as machine paths, so it has no
flow arm; plain vs critic skill there is 10/10 vs 10/10 at 101% tokens.)

What the loop shows:

- **The skill is the bigger lever on cost.** The critic found the predictable shortcuts (the i18n helper script;
  batch the rollout per package in one command; `tail -1` on noisy scripts; one validation run) and cut the
  long chain from 37 turns to 11, matching Sonnet. It also made two short skills longer (ship, schema), so the
  critic is not uniformly a token saver.
- **The flow is the lever on reliability.** The critic's i18n rewrite alone passed 3/10: Haiku ended without the
  commit ("you didn't ask for a commit"). With its flow, 10/10 at 53% tokens: the stop refusal holds the last step
  the shorter skill made easy to drop. Live stop refusals that the model then completed are counted as rescues.
- **A flow on a bad skill makes it worse.** The original skills with tuned flows cost 136% (rollout) and 334%
  (i18n) of the plain skill: enforcing a bad road enforces its waste. Fix the skill first, then hold the road.
- **Replay must match the host.** Three replay bugs inflated false blocks before round C was read: (a) `done`
  deactivates only when the step text is delivered, (b) a parallel batch's results are one turn, not several
  (Claude Code's PostToolBatch), (c) a refused live stop that the model then completed is a rescue. One lowering
  rule was added from live runs: every step admits every idempotent step's command, earlier or later (models run
  `git status` before committing), and a chained command is identified by its state-changing segment.

Against the §4 bar (same success, ≤70% tokens): the critic + tuned flow arm met it on these five tasks (50/50 vs
46/50, 70%), at about 1/14 of Sonnet's cost. **It is not yet a G1 pass**, because the critic saw runs of the very
request it was then tested on. The leak guard keeps request terms out of the rewrite, but generality across
requests is untested. Next: 2–3 fresh requests per task (other keys, fields, versions, package sets) against the
same rewritten skills and flows, preregistered, no further tuning.

## 8. Iteration 2: fresh requests, a second critic pass, held-out confirmation (2026-11-02, rounds F–G)

Tasks now take `<task>@<request>`: `requests/<id>.json` gives a new prompt and the parameters setup and verify use
(another function, field, version, key, an 8- and a 5-package rollout, a different CI break). Nothing was tuned on a
request before it was run.

**Round F** (fresh requests, rewrites and flows frozen from §7; 215 runs, $4.58; 5 runs per cell, 10 requests):
Haiku + critic skill + tuned flow 49/50 at 1,939k summed median tokens (63% of the plain skill's 3,090k); plain skill
48/50; critic skill without flow 42/50 (it drops the i18n commit again); Sonnet 50/50 at 1,538k. The §7 gain held on
requests the critic never saw. It came from the long or badly written skills (rollout 1,022k → 291k on the
8-package request); on ship-draft-pr and schema-change the critic's rewrites cost 125–160% of the plain skill.

**Iteration 2** targeted those two. Opus re-reviewed its own rewrites with the round F runs of all requests. Two
problems came back from live runs, not from replay:
- The ship rewrite put scratch files in `.git/`. Claude Code refuses writes there (and to `/tmp` without
  approval), so Haiku stalled: 1/10. The critic now may not use machine paths or scratch files.
- The lab's `gh` stand-in failed every `gh pr view`, so every arm spent turns retrying it. It now keeps the
  created PR and answers `pr view/list/edit` like gh. Round G re-ran every arm with it.

**Round G** (5 new held-out requests, 10 runs each; 170 runs, $4.47):

| request | haiku + skill | haiku + critic + flow | haiku + critic2 + flow | sonnet + skill |
|---|---|---|---|---|
| ship-draft-pr@roundto | 10/10, 142k | 9/10, 231k | 9/10, 288k, 33 blocks | 10/10, 142k |
| schema-change@bio | 10/10, 153k | 10/10, 227k | 9/10, 112k | 10/10, 159k |
| release@minor | 10/10, 171k | 10/10, 130k | – | 10/10, 128k |
| rollout@five | 10/10, 611k, 32 turns | 10/10, 208k, 10 turns | – | 10/10, 262k |
| i18n-key@search | 10/10, 161k | 10/10, 83k | – | 10/10, 159k |
| **total** | 50/50, 1,237k, $0.34 | 49/50, 879k (71%), $0.26 | | 50/50, 850k, $3.74 |

Findings:
- **Keep a rewrite only where it beats the skill on training requests.** On round F the rewrite lost to the plain
  skill on ship and schema and won on release, rollout and i18n. Choosing per task by that rule (round F data
  only; the rule itself was written after seeing round G, so the next round should preregister it) gives 50/50 at
  716k on round G: 58% of the plain skill's tokens, 84% of Sonnet's, at about 1/15 of Sonnet's cost ($0.24 vs
  $3.74 for 50 runs). This selection step is part of the loop now: the critic proposes, the road decides.
- **A second critic pass is not monotone.** critic2 made schema cheaper (112k, 6 turns) but missed one commit,
  and made ship worse. Its flow's `gh pr view` success marker (`true main true`) depended on a jq format the model
  writes itself; on new requests Haiku formatted it differently and the flow stalled (27 refused stops, 9 brake
  releases). Success markers must come from output the repository's tools control, never from text the model
  formats; the lowering should drop such markers.
- With the `gh` stand-in fixed, the plain ship skill went from 6/10 (round C) to 10/10: part of the earlier gap was
  the lab's tool, not the skill.

Status: the bar from §4 (same success, ≤70% tokens) holds on held-out requests with per-task selection, but the
selection rule was not preregistered. A preregistered round (rule, arms and requests fixed in advance) would settle
it; G1 remains the owner's call (§5).

## 9. Preregistered G1 round (2026-11-02): not passed by its rule

Preregistration `lab/cc-skill/PREREG-G1.md` and `g1-pick.json`, committed at `cb1f183` before any
run (the round's `manifest.json` records that commit). 150 runs, $4.09, no errors.

| request | haiku-skill (control) | haiku-picked (treatment) | sonnet-skill |
|---|---|---|---|
| ship-draft-pr@iseven | 10/10, 143k | 9/10, 132k (plain skill picked) | 10/10, 140k |
| schema-change@timezone | 10/10, 153k | 10/10, 151k (plain skill picked) | 10/10, 159k |
| release@r150 | 10/10, 171k | 10/10, 129k (critic + flow) | 10/10, 118k |
| rollout@seven | 10/10, 827k, 40 turns | 10/10, 261k, 12 turns (critic + flow) | 10/10, 235k |
| i18n-key@track | 10/10, 160k | 10/10, 83k (critic + flow) | 10/10, 184k |
| **total** | 50/50, 1,453k, $0.36 | **49/50, 756k (52%)**, $0.23 | 50/50, 837k, $3.50 |

- **Tokens: pass** (52% ≤ 70%). **Success: fail** (49 < 50). By the preregistered rule, G1 is
  **not passed**.
- The one miss is in ship-draft-pr, where the pick is the plain skill: treatment and control ran the
  identical configuration there, so the miss is sampling variation (the model skipped the skill and
  never made a `feat/` branch), not an effect of the RSI changes. On the three tasks where the
  treatment differs, it was 30/30 against 30/30 at 473k vs 1,158k tokens (41%).
- Design flaw to fix in any next preregistration: "≥ control" with no margin at 50/50 fails on one
  sampling miss in arms that are identical by construction. A non-inferiority margin (e.g. at most
  one run below control, as round 6's correctness check uses), or scoring only the tasks where the
  arms differ, should be stated before the run, not adopted after this one.

## 10. G1b re-run with a margin (2026-11-02): not passed by its rule

Preregistration `lab/cc-skill/PREREG-G1b.md` (commit `21d15b0`, before any run): same arms and
`g1-pick.json`, five requests never run before, success rule `picked ≥ control − 1`, tokens ≤ 70%,
seed 20261109. 150 runs, no infrastructure errors; one sonnet reference run had not returned at
scoring time (no verdict depends on it).

| request | haiku-skill (control) | haiku-picked (treatment) | sonnet-skill |
|---|---|---|---|
| ship-draft-pr@cube | 10/10, 164k | 8/10, 152k (plain skill picked) | 10/10, 139k |
| schema-change@avatar | 10/10, 164k | 10/10, 152k (plain skill picked) | 10/10, 158k |
| release@r200b | 10/10, 170k | 10/10, 118k (critic + flow) | 10/10, 137k |
| rollout@nine | 10/10, 1,057k, 46 turns | 10/10, 319k, 14 turns (critic + flow) | 10/10, 222k |
| i18n-key@filters | 10/10, 146k | 10/10, 83k (critic + flow) | 9/9, 122k |
| **total** | 50/50, 1,703k, $0.38 | **48/50, 826k (49%)**, $0.25 | 49/49, 782k, $3.26 |

- **Tokens: pass** (49%). **Success: fail** (48 < 49). G1b is **not passed** by its rule.
- Again both misses are in ship-draft-pr, where treatment and control are the same configuration.
  On the three tasks where the arms differ: 30/30 vs 30/30 at 520k vs 1,373k tokens (38%).
- **Every Haiku failure across G1, G1b and the external-skill road batch (6 of 6) is a run where
  Haiku never invoked the skill.** In G1b ship the two misses skipped the Skill tool and so never
  made a `feat/` branch or a `## Verification` section. The weak point left is skill *activation*,
  which neither the critic rewrite nor the flow touches: a flow only runs once its skill's request
  is recognised, and the plain skill's description is what Haiku sometimes ignores.
- Two preregistered rounds now fail on the same identical-arm noise. A third round should not
  just widen the margin again. Either score only tasks where the arms differ (stated before the
  run), or fix activation first (a prompt-time reflex inject that names the skill when the request
  matches its description) and test that as its own arm.

## 11. The critic on real external skills (2026-11-02)

Preregistration `lab/cc-skill/PREREG-EXT.md` (commit `658c95a`, before the A/B). Two third-party
skills, unchanged except through the critic: Anthropic's `xlsx` (fetched locally, never committed:
proprietary license) and obra/superpowers `test-driven-development` (MIT). Tasks:
`ext-xlsx-budget` (a CSV of transactions → a workbook whose summary is live formulas over the data
sheet, recalculated so cached values are right) and `ext-tdd-bugfix` (a reported bug in a small
library → fixed, suite green, original tests intact, and a new test that fails on the old code).

**Static audit (model opinion, not evidence).** Sonnet read each of 34 skills from both repos
once against a fixed rubric ($1.25). It rated 18 "bloated" and 16 "ok", none "tight"; median 40% of
words cuttable without changing behaviour; unclear road order and vague steps were the most
frequent severe issues (in 33 of 34 skills each). It rated xlsx "ok, 30%" and TDD "bloated, 55%".
The live runs below did not bear that ranking out, so the audit is a lead, not a measure.

**Road (40 runs).** xlsx: no skill 0/10, skill 7/10 (every miss: not recalculated). TDD: 10/10 both.
Opus rewrote xlsx 1,279 → 938 words (names recalc.py's path in the project, one build → recalc →
check road) and TDD 1,464 → 476 words.

**Preregistered A/B on fresh requests (144 runs, $0.81, no errors).**

| task (3 requests × 8) | haiku-none | haiku-skill | haiku-critic | rule |
|---|---|---|---|---|
| xlsx budget | 1/24, 403k | 20/24, 499k | 15/24, 392k (79%) | success **fail**, tokens pass |
| TDD bug fix | 20/24, 359k | 24/24, 396k | 24/24, 384k (97%) | success pass, tokens **fail** |

Neither task passes both checks: the critic does not help these two skills.

**Why: the skill was often never opened.** Counting a run as "used the skill" when it called the
Skill tool or read the skill's files:

- xlsx: skill opened → 19/19 (original) and 14/15 (rewrite) passed; never opened → 1/5 and 1/9.
  The rewrite works as well when read; it was opened less often (15 vs 19 of 24) with the same
  description, which is within sampling noise. The success gap is activation, not content.
- TDD: Haiku opened the skill in only 11 of 48 runs, so its length barely reaches the token bill.
  Yet skill arms were 48/48 against 20/24 without it (the misses: no regression test). The
  one-line description ("use before writing implementation code") does the work by itself.
- Across every Haiku skill-arm run in G1, G1b, the external road and this A/B: skill opened →
  237/238 passed; never opened → 60/78 (77%). 18 of the 19 failures are runs that never opened it.

**Lesson.** On real skills the first-order lever is activation: whether a cheap model loads the
skill at all. The critic and the flow only act on runs that load it. A prompt-time reflex inject
("this request is the `<skill>` skill's: read `.claude/skills/<skill>/SKILL.md` first", matched on
the skill's trigger terms) is the cheapest pre-emptive step left, and should be tested as its own
arm before another critic round.

**One step per batch, live (2026-11-02).** With the SPEC §13.6 change (Claude Code delivers flow
step text at `PostToolBatch`), 18 Haiku runs of the critic + tuned flows on G1b's release, rollout
and i18n requests: 18/18 passed, every flow reached `done`, no blocks, and 105 step deliveries all
arrived through `PostToolBatch`. Superseded deliveries went from 0.2 per release run (G1b, old
bundle) to 0. Tokens and turns were unchanged (82k/117k/319k medians vs 83k/118k/319k). Claude Code
on Haiku rarely batches flow calls, so the large effect is expected on OMP's parallel batches
(round 6: about 9.5 per MiniMax run), which round 7 or later measures.

## 12. A1: a prompt-time activation inject (2026-11-05): passed

Preregistration and full results: `lab/cc-skill/PREREG-A1.md` (committed at `313685c` before any counted
run). Arm `haiku-skill-activate` is `haiku-skill` plus one data-only rule per task
(`<task>/activate/activate.md`: `on: prompt`, `do: inject`, `once: session`, `match:` built from the
skill's description). The rule names the skill and its `SKILL.md`. Nine never-run requests on ship-draft-pr,
ext-tdd-bugfix and ext-xlsx-budget, 16 reps, 432 runs, $2.36, no errors.

On the 8 requests where the rule fires (128 runs per arm), skill opened went from 90/128 (70%) to 128/128.
The Wilson intervals do not overlap. Passes went from 120 to 127: non-inferior, but +7 is below the preregistered +8,
so no gain is claimed. Σ median tokens were 96% of control. Every control miss on xlsx and ship was a run
that never opened the skill. Across both arms, opened runs passed 217/218. The cost depends on whether the
skill is needed. Opening it saved tokens on xlsx and ship (88%), but on TDD it cost +29% for no pass change,
because Haiku already passes there from the description alone.

Lesson: activation is the lever §10 and §11 pointed at, and a single prompt inject pulls it reliably on
Claude Code. Emit an activation rule from the skill's description as part of compilation. Emit it only for skills
whose road shows misses on runs that did not open the skill. Then measure the critic and the flow with the
inject in both arms.

## 13. G1c: the families where the arms differ (2026-11-10): not passed by its rule

Preregistration and full results: `lab/cc-skill/PREREG-G1c.md` (`reflex-lab`; committed at `dd420c4` before any counted run). Only
`release`, `rollout` and `i18n-key` are scored, on two new requests each; success with a 3-run margin of 60; tokens at
most 70% overall and with each family left out. 120 runs, $0.68.

- **Tokens: pass in all four ratios** (43% overall; 36%, 64% and 41% with release, rollout and i18n-key left out).
- **Success: fail** (52/60 against 60/60). All 8 misses are rollout runs where the critic's rewritten skill greps
  `node --test` for TAP summary lines that Node 26 no longer prints, and tells the agent to stop when they are
  missing; the flow refuses the stop three times and gives up (#231, the root cause of #229).

Lesson: a compiled road that pins a tool's human-readable output breaks when the tool changes, where the plain skill
("its own tests pass") does not. Lowering rule 2 (§6) already says to use a tool's success marker; the marker has to be
one the tool is asked for (`--test-reporter=tap`), not its default.

## 14. G1d: the generator stops pinning default tool output (2026-11-10): passed by its rule

Preregistration and full results: `lab/cc-skill/PREREG-G1d.md` (`reflex-lab`; committed at `c987319` before the counted run). Same
arms, families, scorer (`g1c()`) and bar as §13, six new requests, seed 20261112, 120 runs, $0.61.

- **Cause of §13's miss, established:** `rollout/critic/SKILL.md` never changed between G1, G1b and G1c; its
  `grep -E '^# (pass|fail)'` prints on Node 22 and nothing on Node 26.12.0 (the host of G1c), and nothing in 20 of 20 G1c
  treatment runs. G1 and G1b did not record their Node [INFERENCE: a Node that printed TAP when piped].
- **Fix at the generator:** `skill-critic.ts` and `compile-skill.ts` now tell the model a check may use the exit status
  or output the command was asked to print in a machine format, never a default summary. A deterministic lint
  (`scripts/cc-skill-lint.ts`, run by `test/scripts/cc-skill-lint.test.ts`) runs the test command on the current Node
  and fails when a grep after it matches nothing or a required `# pass N` / `# fail 0` cannot be printed. It was red for
  `rollout`, `schema-change` and `ext-tdd-bugfix` critic skills and flows; those were regenerated, and the manifest now
  records `node` and `bun`.
- **Result: PASS.** Success 58/60 against 60/60 (margin 3); tokens 28% overall and 19%, 68% and 23% with `release`,
  `rollout` and `i18n-key` left out. `rollout` 20/20 against 20/20 at about 85k against 680k–790k tokens, 0 flow
  blocks. Both misses are `i18n-key` runs where Haiku declined the commit and the flow gave up after three refused
  stops (§7's failure, not §13's).
- **Caveats:** the regenerated rollout skill runs the tests as a directory argument, which exits 1 on Node 22 (the lint
  checks reporter output only); the verifier's `lockViaTool` and `allTested` read false for it (a single loop runs
  `lock.mjs` and the tests; `pass` does not read them).

**Owner ruling, 2026-11-10: G1 on the Claude Code host is closed on this round, Node 26 only.** The token saving held
in four rounds (52%, 49%, 43%, 28%) and success is within the margin; no further pass-rate round is planned. OMP G1 is
a separate gate and stays open.

### 14.1 After the ruling: the Node 22 defect, fixed at the generator (not measured)

- `criticPrompt` now says to hand a test runner files or a glob, never a directory. `scripts/cc-skill-lint.ts` reports
  a directory handed to `node --test` from the text alone, since the failure shows only on Node 22 and the lint runs on
  the host's Node. The lint was red for `rollout/critic` and its flows, green after regeneration.
- `rollout/critic/` was regenerated the same way as before (the critic on six G1c `haiku-skill` runs, compile, tune with
  an empty road). **The file G1d measured is not the file checked in now:** G1d's is `SKILL.md` sha256 `2e34e847…31ee66`
  at commit `c987319`, one shell loop; the new one runs one command chain per package.
- Smoke only, not a verdict (`rollout@six`, a spent request, `haiku-picked`, 2 runs per Node): 2/2 on Node 26.12.0 and
  2/2 on Node 22.23.4, 11 turns and about 229k tokens a run. G1d's rollout runs used about 85k, the plain skill 680k–790k,
  so the 28% above describes the earlier file; no token ratio is claimed for this one.
