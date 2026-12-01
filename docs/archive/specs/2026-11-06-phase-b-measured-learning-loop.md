# Phase B: a review proposes, Reflex measures (design draft, 2026-11-06)

Status: **design draft for the owner's review.** The offline Phase B modules are built (§4.1); the rest is not built or preregistered. The design gathers what this
session's experiments established (Phases A, A2 and C Stage 0; W7, W8 and W10) into one learning loop. W11 and
Phase C Stage 1, running as this is written, fill the rows marked *pending*. (Historical `docs/lab/` and `lab/` paths referenced below are archived in `reflex-lab`.)

## 1. The loop in one paragraph

A coding session fails a check. A cheap model reviews the session with the failure in hand, and proposes changes to
the agent's environment. A deterministic gate admits only proposals that cite the session and don't repeat a rule
already tried and deleted. A routing table, built from measured evidence, decides what form each admitted proposal
takes. Reflex then measures that form before it is kept:
- shadow first;
- replay over recorded sessions for false blocks;
- live session holdout for benefit and harm.

What wins is promoted. What doesn't is deleted and tombstoned. Pruning (Phase C) keeps the steering text from
silting up. The runtime never calls a model: every model step is offline tooling, as the decompiler design requires
(`2026-11-02-skill-decompiler-design.md` §3).

This is mattpocock/skills `retro`'s loop with what Phase A said it lacks: measurement and deletion.

## 2. What the evidence fixes

| Decision | Evidence | Source |
|---|---|---|
| **Label first, review second.** A review gets the session's failed check, never an unlabeled session | Unlabeled, reviews found 20 points fewer causes. `retro` called several wrong runs correct. Haiku with a plain ask raised false alarms on 2 of 4 passing sessions | A2 M1, H1, controls |
| **Reviewer: Haiku**, on labeled sessions | Labeled (easy), Haiku found every cause with no false alarms, at about a tenth of Sonnet's cost | A2 easy cells |
| **Reviewer prompt: `retro`'s**, for its routing and quiet, not its diagnosis | Labeled, diagnosis was equal (S1: 0 points). `retro` made a median 2 suggestions on passing sessions against 6, put 21 points fewer leak fixes in always-loaded files, and preferred pointers where the plain ask copied rules into `CLAUDE.md` | A results; A2 H2b and layers |
| **The layer is decided by Reflex's routing table**, not the reviewer | Neither reviewer sent more fixes to the layers W8 measured as effective (H2 NOT SHOWN). The commonest proposal (inline rewrite) depends on its wording | A2 H2; W10 |
| **Conditional rules are scoped, never inlined or deleted** | Inline: leaked at 28% and 12% of traps. Gated section or inject: 0 of 378. Deleting the carry text: carry trains fell to 5/96 | W7, W8, W10, Stage 0 |
| **Measure the exact text, never a class** | Two inline-rewrite wordings: one PARTIAL, one broke carry trains (43/72) | W10 |
| **Pruning verdicts at ±10 points, per stratum; CONDITIONAL units are scoped** | Calibration: no wrong verdict; ±5 needs about 4× the runs | Stage 0 |

## 3. Pipeline

### 3.1 Label

- **What runs:** an outcome check per session. The project's own verifier, tests or CI result, or Reflex's
  observable-success episodes (SPEC §10.2 "Concrete success": never sentiment).
- **Which sessions are reviewed:** only sessions with a failed check. Passing sessions are sampled at a small rate
  for a false-alarm audit; a proposal from a passing session is never admitted on its own.
- **New:** a Claude Code session reader. The harvester reads OMP sessions only (Phase A finding). Claude Code's
  stream and session logs carry the same tool calls and results, and the lab's `stream-json` handling
  (`scripts/lab/cc-harness.ts`) already parses them.

### 3.2 Review

- **Who reviews:** Haiku with `retro`'s procedure, given the log, the project and the failed check's text.
- **What it returns:** candidates as JSON, each with:
  - the cause;
  - the session moments it rests on (line numbers in the log);
  - the proposed change;
  - the reviewer's layer.
- **Placement:** offline, never in a hook. It reuses the lab's reviewer harness: `scripts/retro-eval.ts` already
  rebuilds a session's project and runs a skill on a log.

### 3.3 Admit (deterministic gate)

A candidate is admitted only when all hold, in the decompiler gate's style:
1. **Traceable:** every cited moment exists in the log, and every command or file literal in the proposal appears in
   the session or project. This is the decompiler's anti-invention check.
2. **Seen twice:** the same cause signature appears in at least 2 sessions. This is the learning loop's existing
   guard, as user corrections needing ≥ 2 sessions (#49), and stop learning's distinct-session count.
3. **Not tombstoned:** a proposal whose text hash or cause signature was deleted before is skipped, as mining skips
   tombstoned identities (SPEC "Deleting is the feature").
4. **Not a no-op on its face:** a proposal that only restates an existing line is dropped. Phase C's ledger lists
   lines measured as NO-OP.
5. **Doesn't undo an accepted edit:** a proposal that rewrites or removes a line an accepted edit wrote is dropped,
   unless its own session failed on that edit's rule (`docs/lab/closed-loop/PROTECT.md`, from loop v3).
6. **Doesn't point to a disputed document:** a pointer whose text names a document another candidate in the same pool
   proposes to edit is dropped: the reviewers themselves say that document is wrong (after loop v4,
   `docs/lab/closed-loop/PREREG-V4.md` post-hoc; it separates all six pointers loops v1–v4 admitted).

Of several groups that qualify, the one with the most cases wins, then sessions, then a group whose cases all failed
on a common rule, then label order. The shared-rule tie-break came after loop v4, where label order gave a 4–4 tie
to a pointer over the security fix.

**The admitted inject's matcher (after loop v5a).** An admitted group routed `inject` is delivered when a tool result
shows the field its shared rule names, not at the first prompt: `resultMatcher` takes the group's shared rule tags and
its member sessions' tool results, and keeps a JSON field (`"security":true`) whose key is a tag and that occurs in
every member session. Exactly one such field gives the matcher (`text~"security":true`); none or several gives none, and
the inject keeps the first-prompt form with the reason recorded. The matcher must parse and fire on every member
session. No model writes it (`docs/lab/closed-loop/PREREG-V6A.md`).

**A conditional rule's matcher (after BR1, BR2).** An admitted group routed `scoped-inject` gets a file only with a matcher
for its condition, delivered `on: tool`; no model writes it. Two sources, the first preferred (BR3's pilot,
`docs/lab/base-rate/PREREG-BR2.md`):

- **A marker the reviewer quotes** (`marker`, an optional field of the candidate, null when the rule always applies): the
  one tool call in the session log that shows the situation had begun before the failure, as its tool name, its field
  (`command` or `path`: the fields a tool-call signal carries; a Grep or Glob pattern is not one) and a literal copied
  from it. `markerMatcher` believes it only as far as the recorded calls bear it out: (a) the literal occurs in that field
  of a call of the proposing session before its failed check (a failed session's scan records the position); (b) one
  literal occurs before the failed check in every member session, or each member's own literal, on one field, serve as
  alternatives; (d) no literal occurs in a member's rule text, which names the remedy; (c) the matcher fires in at most a
  quarter of the corpus's sessions. Each refusal is a counted reason.
- **The fallback, `conditionMatcher`**, from the reviewer's prose `condition`, never from the rule's text: a backtick
  literal or code-like word of the condition that a tool call's command or path shows in every member session, the rarest
  across the corpus's sessions, refused above a quarter of them and refused when the rule's own text contains it (a term
  the remedy names fires on the remedy). On real sessions most conditions are prose ("when adding or renaming a CLI verb")
  and give none (`docs/lab/base-rate/PREREG-BR2.md`).

A written tool-time file is replayed over every recorded session with no model (`scoreMatcher`): member sessions where it
fires before the failed check (recall, k of n), other sessions where it fires, and the calls it fires on. That is the
number to tune against without live grids.

**The base-rate bar from BR3 on (owner ruling, 2026-11-10).** BR1 and BR2 counted every shadow file a seen-twice group
wrote (bar 5). Their files were almost all first-prompt injects, which are always-on lines, and BR2's one tool-time file
fired on the rule's own remedy. From BR3 the count is of tool-time files only, and a file counts only on its replay:

- it is delivered `on: tool` and written by `shadowReflex` for a group seen in at least 2 sessions;
- `scoreMatcher` finds it firing before the failed check in at least 2 member sessions and in at least half of them
  (recall);
- it fires in at most a stated share of non-member sessions (false fires);
- it is written in a majority of the consensus clusterings of the same reviews, so one clustering cannot make the verdict.

The numbers left open here (the bar itself, the false-fire share, the number of clusterings) are fixed in `PREREG-BR3.md`
before any BR3 session is read; BR1's and BR2's verdicts stand on their own bar. Proposals that are not rules for an
agent (a change to the repository, the harness or the environment: 82 and 29 of 194 across BR1 and BR2, one reader's
labels) are not counted and not delivered as injects: the count writes them, as counts and generic forms, to an issues
list for the owner. That list is not built yet. BR3 reads main sessions last modified after 2026-11-10T00:00:00Z and
cannot run before 2026-12-10.

### 3.4 Route

| What the candidate is | Routed form | Evidence |
|---|---|---|
| a conditional rule stated inline, or misapplied outside its condition | a scoped rule: an inject that fires on the condition (measurable with holdout), or a gated section | W8 (H2: inject ≈ gated section) |
| an inline rewrite of a conditional rule | converted to the scoped form above before measuring | W10: PARTIAL / BAD; W11: BAD (its "always" contradicted the hotfix rule) |
| a rule that always applies | an inject at the tool result showing the field the group's shared rule names; at the first prompt when no such field is derivable | v5a: the same rule 128/128 at the decision, 76/128 at the first prompt, against a pointer to a wrong policy (`PREREG-V5A.md`); `PREREG-V6A.md` |
| a clarifying line beside an inline rule | converted to the scoped form above | W10 and W11: removed the leak in both, but BAD in both (trailed the gated section on strict trains) |
| a pointer that sends the agent to the complete policy before acting ("Read `POLICY.md` before the first disposition") | **accept**, if the pointed-to policy gates the rule correctly: GOOD alone (strict +26.4 over inline, non-inferior to the gated section, 0 leaks), at +4% per run. **Measured, never assumed:** where the policy states a rule wrongly, the pointer cost about 65 points and undid a learned rule | W12; found by the closed loop on both task families (`docs/lab/closed-loop/PREREG.md`, `PREREG-V2.md`); rejected by loop v3 against a wrong policy (`PREREG-V3.md`) |
| a procedure the agent skipped because it never opened the skill | an activation inject naming the skill, matched on the skill's description terms | A1 (opened 128/128 vs 90/128) |
| a procedure copied into `CLAUDE.md` | rejected in favour of the activation inject | A2 (plain arm's habit); no evidence for copying |
| a mechanical error with a fixed pattern | a block rule or flow guard if it fits Reflex; otherwise emitted as an external-check suggestion (lint, hook, CI) and not measured by Reflex | `retro`'s mechanical/judgement split; decompiler §2 |
| a judgement call | emitted as a reviewer-standard suggestion; not measured by Reflex | `retro` |

**Prefer the inject form while measuring.**
- Reflex can hold an inject out of half the sessions (SPEC §10.2) and compare. It cannot hold out an edit to a
  user's `CLAUDE.md`.
- W8 found the gated section and the inject equal on this benchmark.
- So a scoped rule is measured as an inject. Its text form is offered to the user only once it has won.

### 3.5 Measure

These steps are unchanged from Reflex's existing loop:
1. **Shadow:** the routed artifact is created with `state: shadow`. It logs would-be fires and delivers nothing.
2. **Replay:** run over recorded sessions. A would-be block on a passing session is a false block and stops
   promotion (decompiler §3.1 step 5; `scripts/flow-replay.ts`).
3. **Live holdout:** promoted to active with session holdout. Harm and benefit verdicts (§10.2) promote it or delete
   and tombstone it.

### 3.6 Prune

Phase C's method, run on the steering text the loop has accumulated:
- screen;
- confirm at 16 reps per stratum;
- remove confirmed NO-OPs together, then write the ledger.

In a user's project, runtime holdout already covers active injects. The ablation method covers prose, in the lab and
for packs.

## 4. Build list

| Piece | Reuse | New |
|---|---|---|
| Label | verifier/outcome episodes (§10.2) | Claude Code session reader for the harvester |
| Review | `scripts/retro-eval.ts` (project rebuild, skill run); vendored `retro` | a JSON candidate schema and its prompt wrapper |
| Admit | decompiler gate pattern; tombstones; ≥ 2-session rule | cause signature (cluster label + file; the rung is left out, see §4.1) |
| Route | — | the routing table above, as data with tests |
| Measure | shadow, replay, holdout, harm verdicts, `/reflex report` | none |
| Prune | `scripts/prune.ts` | the ledger file and its reader for the admit step |

**Nothing new in the runtime:** every new piece is offline tooling, consistent with AGENTS.md ("the runtime is the
only code"; reflexes are data).

### 4.1 Build status (2026-11-08)

Built as offline modules under `scripts/phase-b/` and `src/loop/harvest-cc.ts` (neither runtime bundle includes them),
tested in `test/scripts/phase-b.test.ts` and `test/loop/harvest-cc.test.ts`:

| Piece | Module | State |
|---|---|---|
| Claude Code session reader | `src/loop/harvest-cc.ts`; `scripts/harvest.ts --claude-code` | built: session files and `claude -p` stream-json. Subagent (`isSidechain`, `parent_tool_use_id`), meta and compaction entries are skipped; slash commands log as typed; an interrupt writes no stop row; results use the structured `toolUseResult`, as the live hook does |
| Candidate schema | `scripts/phase-b/candidate.ts` | built: `parseReview` reports every drop; candidates carry session, case, rule tags and the reviewer's model and prompt SHA-256; new optional `condition` |
| Cause signature | `causeSignature` | built: cluster label + file. The rung is left out on purpose: v1 keyed on it and split one cause (PREREG-V2.md) |
| Admission gate | `scripts/phase-b/admit.ts` | built: external suggestions set aside, then traceable literals, tombstoned text, restatement, measured NO-OP, PROTECT, disputed pointer; `selectGroup` for ≥ 2 sessions and cases, ties to a group with a shared failed rule |
| Routing table as data | `scripts/phase-b/routing.ts` | built: seven rows, first match wins; surfaced forms are never measured; the pointer row carries its precondition; a conditional rule is scoped even when it names a skill; a step copied from a skill routes to the activation inject |
| Pruning ledger reader | `scripts/phase-b/ledger.ts` | built over Phase C's `lab/cc-workflow/prune/ledger.jsonl`; a verdict applies to its own document only |
| Replay | `scripts/phase-b/replay.ts <data-dir>` | built: on loops v2 and v3 the gates reproduce every round's pool, candidate for candidate (12 of 12); the restatement gate drops nothing from them, and the disputed-pointer gate drops none of v2's and 21 of v3's pointers. Group membership was not recorded before loop v5, so the admission check tests only the selection rule on the recorded group counts, and PROTECT is not exercised (no recorded run had it on) |
| Review step | `scripts/phase-b/review.ts`, `model.ts` | built: `reviewSession` stages the project with `retro`, copies the log, asks Phase A2's reviewer and parses the reply; the model call is passed in. The pinned identity hashes the template with its ask, never a session's path or symptom |
| Cluster step | `scripts/phase-b/cluster.ts` | built: loop v2's prompt and partition check, moved unchanged |
| Proposal round | `scripts/phase-b/propose.ts` | built: screen → route → cluster → select. Candidates whose route is never measured (other files, checks, reviewer standards) are surfaced and never clustered; every candidate's fate is recorded, with the reason when nothing is admitted; an admitted group's form is its members' most common route |
| Base rate on real sessions | `scripts/phase-b-base-rate.ts` | built: labels a host's own OMP and Claude Code sessions by their last check, reviews the failed ones through the review step, and counts groups seen twice and shadow files written. Session text stays outside the repository. BR1 and BR2: `docs/lab/base-rate/` |
| Lab loop on the pipeline | `scripts/closed-loop-v2.ts` | its review and cluster calls now go through the review and cluster steps with the preregistered ask (`JSON_ASK`) and its own temporary-directory prefixes (the model sees them). A test runs the lab's `review` with a stub and pins its prompt, model, tools and parse; recorded reviews now also carry the reviewer identity, tagged with the family. Its admission is unchanged: the new gates are not in it, since adding them to a counted loop is a preregistration change |
| Shadow reflex, run report | `scripts/phase-b/shadow.ts` | built: an admitted group as a learned file in its routed form, `state: shadow` (the lab grid measures it active) and `once: session`, checked with the runtime's parser. An inject fires on the tool result showing its shared rule's field (`resultMatcher`, §3.3), else at the first prompt with the reason noted; a pointer fires at the first prompt; a scoped inject needs a matcher for its condition (`conditionMatcher` derives one from the reviewer's condition and the member sessions' tool calls, §3.3) and an activation inject the skill's terms, and without them none is written (a guessed matcher would leak, W8). Surfaced forms are never written. `proposalReport` lists every candidate's fate |

**Found while building.** The reviewer's layer says where a change would go, not whether its rule is conditional, and
§3.4's rows key on the latter. Loop v3's winning edit (rung 2 → `hold`) was tagged `inline-rewrite` but is
unconditional. The schema now asks for `condition`; a candidate is routed as conditional when it gives one or names the
`scoped` layer. Recorded reviews carry no condition, so their inline rewrites route as unconditional injects.

## 5. How to test Phase B before building it out: a closed-loop round

Run the loop on the release-train benchmark, starting from the leaking `compact.md`:
1. Run a grid (W-series harness).
2. Label the failures.
3. Haiku-`retro` reviews them.
4. Admit, route, and produce the next document or pack.
5. Run the next grid on fresh cases, and repeat for up to 3 rounds.

**Preregistered success:** within 3 rounds, the loop's document reaches non-inferiority to `compact-scoped` on strict
trains (margin 10) without losing carry trains. All of the following count, and the run report carries each:
- every candidate, admitted or not;
- every routed form;
- every measured verdict;
- every deletion.

This tests the loop end to end on a benchmark whose right answer is known. It costs about 3 W-sized grids plus
reviews: about $25.

## 6. Risks

- **One benchmark, one author.** Every routing row comes from the release train. A second task family (cc-tickets,
  or a new one built around conditional rules) should confirm the table before a user-facing release.
- **Wording.** W10 showed a fix's effect depends on its exact text. The loop measures texts, never fix classes. The
  cost is one measurement per candidate.
- **Labels may be scarce outside the lab.** Reflex's observable-success episodes are the fallback. Where there is no
  label, no review runs.
  Counted on one host's real sessions (`docs/lab/base-rate/PREREG-BR1.md`, 2026-11-10): 22 of 206 sessions ended on a
  failed check, about half of those labels were wrong, and the pipeline wrote 1 shadow file from them (bar 5): FAIL.
- **Reviewer drift.** The review's model and prompt are pinned, like the decompiler's, and every candidate records
  them.

## 7. Decisions (owner, 2026-11-06)

1. **The closed-loop round (§5) runs first.** The Claude Code session reader waits for its result. It is
   preregistered in `docs/lab/closed-loop/PREREG.md`.
2. **Admission in the lab needs ≥ 2 sessions *and* ≥ 2 distinct cases** sharing a cause signature. One grid produces
   many failing sessions of one case, and a single case is one piece of evidence.
3. **External-check suggestions (lint, hook, CI, reviewer standards) are surfaced** in the report, labelled
   "not measured by Reflex", and never applied automatically.
