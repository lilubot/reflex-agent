# Reflex flows: one-file workflows with exhaustive offline checks

Status: F1 built (SPEC §13 is the contract; where this design and SPEC differ, SPEC wins). F2 Directors are approved and implemented under `2026-11-12-flow-directors-and-record-facts-design.md` §3; that contract supersedes this document's F2 exclusion and reserved `run:` status. F3 remains unapproved. Baseline of this historical design: `reflex` main `e066448`.
Companions: `2026-10-16-reflex-workflows-design.md` (reuses its §5.4 state rebuild, §5.5 `maxStopBlocks` and §10 sequence corpus), `2026-10-16-reflex-registry-design.md` (flows become part of the published pack unit, §11 here).

## 1. Intent

A real multi-step agent workflow should be enforceable by Reflex without being spread across dozens of rules that reference each other.

### 1.1 Motivating incident

The Gatekeeper seat gates pull requests in an external repository. It is driven by a skill near its size limit, several reference files, and helper scripts. On PR #2499 (head `2b63997d`, all times UTC):

- 20:23: Gatekeeper posted HOLD: the Linux job had been cancelled, and authoring provenance was not yet verified. The HOLD revoked an earlier loop-policy receipt, as designed.
- 21:03: Linux passed on retry.
- 21:21: Gatekeeper discharged provenance itself. Every independent blocker was now closed. The documented next step was a fresh receipt, then green policy, then PASS.
- Gatekeeper instead updated the HOLD to say "policy remained revoked" and stopped. It treated the revoked receipt as a blocker, even though its delegated authority to re-ratify still applied.
- 22:56: the PR merged without a Gatekeeper PASS.

The skill already described every correct step. The model failed to connect them. Every failure in that workflow is one of three kinds:

| Kind | #2499 instance |
|---|---|
| Stopping early | Stopped after updating the HOLD, while PASS was owed |
| Wrong step | Could have published another HOLD, edited an old verdict, or merged; only the prose forbade these |
| Stale belief | "Revoked" was carried forward as a blocker |

### 1.2 Why a flow, not chained reflexes

Workflows-design P1 can express sequences as rules that reference each other (`after:`, `since:`, `mark`). A gate workflow written that way needs roughly 30 files. Their order is implicit in the references, and one rule that fails to load silently disarms the chain. That is the "programming language in markdown" the workflows design lists as an anti-goal.

A **flow** is one file containing a decision list: named facts with closed value sets, and ordered steps, each guarded by those facts. The first step whose guard is true is the **current step**. The runtime derives every intervention from that one file. Because the structure is finite and ordered, a checker can explore every reachable state offline and prove the flow has no dead ends before it ever runs.

## 2. Goals

1. One file describes a whole workflow: facts, steps, terminal states and invariants.
2. While a flow is active, the agent cannot stop at a non-terminal step, cannot run another step's action, and sees only the current step's instruction.
3. Facts come only from bound tool output and are re-derived at every wake, so the system of record stays authoritative.
4. Every flow is checked exhaustively at load, in CI and in the registry. A flow that can deadlock, dead-end or violate an invariant does not load.
5. Flows compose (sub-flows, parallel flows, cross-seat pipelines) without the checking cost multiplying.

## 3. Non-goals

- Judging the quality of the work done inside a step. A flow guarantees that review happens and routes its result; it cannot make the review correct.
- Computing facts. Tools compute facts; flows route on them (§5.4).
- Waking an idle agent. Wakes come from the seat's scheduler (an orchestrator, OMP cron, webhooks); Reflex has no clock.
- Replacing single reflexes. Letters and two-rule words stay P1 rules.

## 4. Anti-goals

- **A general-purpose language.** The guard grammar is closed (§10.7).
- **Unchecked flows running.** Load fails if the check fails.
- **Facts from untrusted text.** A fact typed in prose, quoted from a file, or injected into tool output by third-party content must not be accepted (§6.2).
- **Confident wrong routing reinforced as habit.** A flow that routes wrongly must be visible in logs and divergence review before it ever goes active (§6.7).

## 5. Grammar

A flow is a `.md` file in any reflex directory (project, user, pack; SPEC §7) whose frontmatter has `flow:` instead of `on:`. The file stem is the flow id. Same per-file and per-domain loader caps, same trust rules (SPEC §8): project flows are trust-gated by hash, user and pack flows are auto-trusted, registry installs are rewritten to `state: shadow`.

### 5.1 Frontmatter

| Key | Required | Value |
|---|---|---|
| `flow` | yes | `1` (format version) |
| `start` | yes | `<event> <matcher>`, event `prompt`, `tool` or `result`; matcher in SPEC §2 form for that event |
| `ttl` | no | Duration (`s`, `m`, `h`, or `t` = tool calls, as workflows §5.1). Facts older than this read as `?` |
| `state` | no | `active` (default) or `shadow` |
| `when` | no | `has:` / `remote~` load gates for user/pack flows (SPEC §3) |

### 5.2 Sections

Sections are `## <name>` headings, in this order:

1. `## facts`: one required `from: <tool matcher>` line (without it no fact could ever be accepted), then one line per fact: `<name>: <v1> | <v2> | …` with an optional ` # definition`. `?` is reserved for "unknown" and may not be declared.
2. One section per step, in priority order. Key lines first, then the body:
   - `when:` comma-separated AND of `fact=v`, `fact!=v`, `fact=v1|v2`. **Required on every step.**
   - `act:` a matcher over `on: tool` fields (SPEC §2). Required on non-terminal steps.
   - `sets:` the facts the act's result must emit. Required on non-terminal steps.
   - `terminal:` `done`, `wait` or `user`. Excludes `act:` and `sets:`.
   - `run:` a sub-flow id (phase F2, §9.1). Replaces `act:` and `sets:`.
   - Body: 1–400 characters of instruction.
3. Optional `## never`: lines `<step> when <guard>`.

### 5.3 Load rules (each failure is a `ReflexError`)

| Rule | Why |
|---|---|
| Every step has `when:` | A guardless terminal step at the bottom absorbs every unhandled state as "done" and hides gaps. With explicit guards, gaps become deadlocks the checker reports. |
| Guards name only declared facts and values | The checker enumerates exactly the declared values. |
| A fact appears in some step's `sets:`, or it is **free** (in no `sets:`) | Free facts are the escape-hatch class (§6.2). |
| Step names are unique; `never` names existing steps | Log ids and invariants refer to steps by name. |
| ≤ 32 steps, ≤ 16 facts, ≤ 16 values per fact, and ∏(\|values\|+1) over all facts ≤ 262,144 | Keeps the load-time check exhaustive and fast; larger workflows are split (§10.6). |
| The check (§7) reports no errors | No unchecked flow runs. |

### 5.4 The routing rule

Tools do the arithmetic; flows only route. A guard never compares two facts, counts, or computes. "Is the journal current for the latest verdict" is computed by a tool, which emits `journal=current` or `journal=stale`. This keeps the guard language decidable and the state space finite.

## 6. Runtime semantics

### 6.1 Activation, re-entry, deactivation

1. A signal matching `start` activates the flow: all facts are set to `?`, and the current step is computed and injected.
2. A `start` match while the flow is already active is a **re-entry**: facts reset to `?`. Why: every wake re-derives state from the system of record, so a belief from an earlier wake (#2499's "revoked") cannot outlive it.
3. When a `done` step becomes current, its body is injected and the flow deactivates. `wait` and `user` steps leave the flow active, so act guards still apply while the agent waits.
4. If the flow file's hash changes while the flow is active, its session state is discarded and it stays inactive until the next `start`. Why: step and fact names may no longer match.

### 6.2 Fact intake

A tool result yields facts only if all of the following hold:

1. **Bound call.** The result's `toolCallId` maps to a tool call whose fields matched `from:`. The adapter keeps that map from `tool_call` (result signals carry only `tool` and `text` today; `src/omp/index.ts` already records `call` on both rows).
2. **Not an error.** Results with the host error flag yield no facts. Tools print facts only for effects that actually happened; a `--dry-run` prints none.
3. **Trailing block.** Only the final contiguous run of lines matching `^FACT <name>=<value>$` at the end of the output counts. Why: a census that echoes a PR body containing `FACT ci=green` mid-output must not be able to set that fact.
4. **Step binding.** A non-free fact is accepted only from a call that matched the **current** step's `act:` and appears in that step's `sets:`. Free facts are accepted from any bound call.
5. **Atomic and complete.** Either every fact in `sets:` is present with a declared value and all of them apply together, or none apply. A rejection logs a `flow` row with `reject` and the missing or invalid names.

`ttl`: a fact set longer ago than `ttl` reads as `?`. Facts are always set together (rule 5), so they expire together, and the start state's first step (typically census) becomes current again.

### 6.3 What the runtime does per signal

| Signal | Behavior |
|---|---|
| any | If facts changed and the current step differs from the last injected step, inject `Flow <id>, step "<step>": <body>`, appended after reflex injects. Outside `injectBudget` (SPEC §6): dropping a step instruction would disarm the flow. |
| `tool` | If the call matches the `act:` of any step other than the current one, block: `Flow <id> is at step "<current>": <current body>`. A call matching the current step's act, or no act at all, passes. |
| `stop` | If the current step is non-terminal, block with the current step's body. |

Out-of-turn act blocks are what enforce "no second matrix-open verdict while CI runs" and "no HOLD when PASS is owed" without prose.

Precedence: a delivered reflex block wins; a flow block outranks reflex `ask` and `inject`. Flow stop blocks are evaluated after reflex stop blocks and before stop asks/injects. Block reasons carry the SPEC §5.1 provenance suffix with id `<scope>/<flow>#<step>`.

### 6.4 Brakes

- `maxStopBlocks` (workflows §5.5) counts flow stop blocks. Whichever of the two features ships first adds the config key.
- **Stuck brake**: new config `flowStuckAfter` (default 3, integer 1–20). After that many consecutive delivered stop blocks at the same step with no accepted fact in between, the runtime logs `stuck`, deactivates the flow, allows the stop and notifies the user. Why: a flow that cannot make progress must hand control back, not loop until the session-wide brake trips.

### 6.5 Multiple active flows

Every loaded flow is evaluated independently. A stop is allowed only if every active flow is at a terminal step. If one flow allows a command and another blocks it, the block wins and a `conflict` row is logged.

### 6.6 State persistence

Activation, accepted facts, injected step and stuck counter live in host session custom entries (`dev.reflex.flow`), the mechanism `once: session` uses (`dev.reflex.spent`). They are rebuilt from the selected branch on start, switch, branch and tree navigation (workflows §5.4), so abandoned work cannot satisfy a flow. The JSONL log is evidence only.

### 6.7 Shadow

A `state: shadow` flow evaluates identically but delivers nothing. Each would-be block is logged as a `divergence` row (stop at a non-terminal step, or an out-of-turn act). `/reflex review` shows per-flow sessions, divergences by step and stuck counts. Promotion to active happens only on explicit user selection, never by `autonomy`. Why: a flow blocks stops and actions, which is the guard class the registry design already refuses to auto-promote.

### 6.8 Log rows

New `LogRow` kind:

```ts
{ ts; kind: "flow"; flow: string; hash: string;
  event: "start" | "reentry" | "facts" | "reject" | "step" | "block" | "stuck" | "brake" | "conflict" | "divergence" | "done" | "discard";
  step?: string; facts?: Record<string, string>; reason?: string; call?: string; session?: string; root?: string }
```

Flows write no `fired` rows: mining, outcome scoring (which counts delivered stop blocks), holdout and lifecycle review must never see them. Flows are never held out, scored, promoted by idle rules or pruned.

## 7. The checker

### 7.1 Model

- A **state** assigns each declared fact a declared value or `?`. The initial state is all `?`.
- From a state whose current step `k` is non-terminal, the act transition sets every fact in `sets(k)` to every combination of declared values (unchanged combinations included).
- From any state where the flow is active (non-terminal, `wait`, `user`), each free fact may take any declared value.
- `ttl` expiry and re-entry return to the initial state, so they add no states.

The checker explores reachable states breadth-first.

### 7.2 Errors (any error fails load and CI)

| Code | Condition | Why |
|---|---|---|
| E1 | Any §5.3 rule | Structural soundness |
| E2 deadlock | A reachable state where no step's guard holds | The agent would have no instruction and no legal stop |
| E3 unreachable | A step that is never current in any reachable state | Dead text, or a step shadowed by an earlier one |
| E4 no way out | A reachable state from which no terminal step is reachable **using act transitions only** | An infinite loop. Free facts are excluded so an escape hatch cannot mask a dead end |
| E5 invariant | A `never` line whose step is current while its guard holds | Policy encoded as a theorem; protects against step reordering |

Warnings: no `user` terminal; a declared fact read by no guard.

### 7.3 Output

State-space size, reachable count, reachable-state count per step, and for each error one counterexample: the state and the shortest step path from the initial state (from the BFS parents). Exploration is capped at 4,194,304 transitions. Exceeding the cap is an E1 error: "flow too large to check; split it (§9)".

### 7.4 Where it runs

At every load (pure function, no I/O), as `/reflex check [flow]`, as `pnpm flow:check <path>` for CI, and in registry CI.

## 8. Worked example: the Gatekeeper gate

### 8.1 The flow

`~/.reflex/packs/gatekeeper/pr-gate.md`:

```markdown
---
flow: 1
start: prompt text~\b(github-pr-gate|pr-gate-due)\b
ttl: 30m
---
## facts
from: command~(~|/Users/example)/\.hermes/profiles/gatekeeper/(bin/gate|scripts/post_verdict\.py)\b
escalate: yes                          # agent ran `gate escalate "<reason>"`
pr: open | closed | draft              # live PR state
ci: green | pending | red              # required exact-head checks
findings: current | stale              # findings.json submitted for the live head
blocker: none | code_defect | other    # from findings plus census
verdict: none | PASS | HOLD | FAIL     # latest Gatekeeper verdict at the live head
doorbell: sent | none                  # Notification doorbell for the latest FAIL comment
journal: current | stale               # ledger holds the latest verdict at this head

## escalated
when: escalate=yes
terminal: user
Escalated. Report the reason you gave and stop.

## census
when: pr=?
act: command~/gatekeeper/bin/gate census\b
sets: pr, ci, findings, blocker, verdict, doorbell, journal
Run `gate census <repo> <pr>`. Every later step reads its facts.

## closed
when: pr=closed
terminal: done
Closed or merged. No retrospective clearance.

## draft
when: pr=draft
terminal: user
Draft PR. The draft path is not encoded in this flow; report the draft state and stop.

## wait
when: ci=pending
terminal: wait
Required checks are still running. Stop; the backstop wakes you.

## review
when: findings=stale
act: command~/gatekeeper/bin/gate findings\b
sets: findings, blocker
Review base...head. Classify every finding in findings.json, then run `gate findings <file>`.

## red-check
when: ci=red, blocker=none
terminal: user
A required check is red and no finding blocks it. No rule covers this; report it and stop.

## fail
when: blocker=code_defect, verdict!=FAIL
act: command~/post_verdict\.py\b.*--verdict FAIL\b
sets: verdict, doorbell, journal
Publish FAIL with post_verdict.py.

## doorbell
when: blocker=code_defect, doorbell=none
act: command~/gatekeeper/bin/gate doorbell\b
sets: doorbell
Send the one notification doorbell for this FAIL with `gate doorbell`.

## hold
when: blocker=other, verdict!=HOLD
act: command~/post_verdict\.py\b.*--verdict HOLD\b
sets: verdict, journal
Publish HOLD naming each open blocker.

## pass
when: blocker=none, ci=green, verdict!=PASS
act: command~/post_verdict\.py\b.*--verdict PASS\b
sets: verdict, journal
Publish PASS. post_verdict re-ratifies loop-policy itself.

## journal
when: journal=stale
act: command~/gatekeeper/bin/gate journal\b
sets: journal
Journal the latest verdict with `gate journal`.

## passed
when: verdict=PASS, journal=current
terminal: done
PASS published and journaled. The PASS comment hands off to the landing step.

## held
when: verdict=HOLD, journal=current
terminal: done
HOLD published and journaled.

## failed
when: verdict=FAIL, doorbell=sent, journal=current
terminal: done
FAIL published, maintainer notified, journaled.

## never
pass when ci!=green
pass when blocker!=none
journal when verdict=none
passed when blocker!=none
held when blocker!=other
failed when blocker!=code_defect
```

No step names a loop-policy fact. That is the #2499 fix written as data: a revoked receipt cannot block the gate, because no guard reads it, and `post_verdict.py` already re-ratifies on PASS.

### 8.2 Tool contract (Gatekeeper side, outside this repo)

| Command | Prints (trailing block) | Notes |
|---|---|---|
| `gate census <repo> <pr>` | all seven non-free facts | Reuses `post_verdict.py`'s fencing, receipt and dedupe code. Computes `blocker` from the stored findings plus required-check state. |
| `gate findings <file>` | `findings`, `blocker` | Validates the Stage E classifications |
| `post_verdict.py --verdict W` | `verdict=W`, `journal=stale`, plus `doorbell=none` for FAIL | A new verdict is unjournaled by definition. Prints nothing on `--dry-run` or rejection. |
| `gate doorbell` | `doorbell=sent` | Wraps notification sender |
| `gate journal` | `journal=current` | define, dispatched, complete, read-back |
| `gate escalate "<reason>"` | `escalate=yes` | The free fact |

The skill shrinks to Stage E (how to review and classify) plus "follow the flow".

### 8.3 Check result

Reproduced by the F1 checker (`test/core/flow.test.ts`, fixture `conformance/flows/pr-gate.md`). E5 counts violated `never` lines; the prototype counted 5 violating states over the same 3 lines.

| Case | State space | Reachable | E2 states | E4 states | E5 lines |
|---|---|---|---|---|---|
| §8.1 as written | 17,280 | 1,434 | 0 | 0 | 0 |
| `red-check` step removed | 17,280 | 1,426 | 3 | 3 | 3 |

The second row is the kind of gap that today surfaces only after an incident: a red required check that no finding classifies. E2 reports it as a deadlock, and E5 shows that the bottom terminal steps would otherwise call it done.

### 8.4 #2499 replayed

At 21:21 the census emits `pr=open ci=green findings=current blocker=none verdict=HOLD doorbell=none journal=current`. The current step is `pass`. Stopping is blocked with "Publish PASS…". Publishing another HOLD is blocked as out of turn. Running `post_verdict.py --verdict PASS` passes; its result moves the flow to `journal`, then `passed`, which deactivates it.

## 9. Composition

How workflows larger than §5.3's caps stay checkable. The cost of checking adds per flow; it never multiplies across flows.

### 9.1 Sub-flows (phase F2)

A step with `run: <flow>` activates the child when the parent step becomes current. The child's frontmatter has `start: parent` and is never activated by signals. When the child reaches a terminal step, the parent's implicit fact `<child-id>` is set to `done`, `wait` or `user`, and the parent's guards read it. The parent checker treats the `run:` step as an act that sets that one fact. The child is checked on its own. Depth ≤ 2, no cycles (E1).

### 9.2 Parallel flows (phase F1)

§6.5. Independent concerns (gate, ledger debt, doorbell retries) are separate small flows active in the same session, each checked on its own.

### 9.3 Cross-seat pipelines (phase F3)

A flow may declare `## emits` lines, `<terminal-step>: <fact>=<value>`: facts it guarantees the system of record holds when that step is reached. The checker proves each line from the step's own guard (for example, `passed: verdict=PASS`).

A pipeline file (`pipeline: 1` frontmatter) lists seat flows and links: `gate.verdict -> land.verdict`. Its `## never` lines are checked as E5 against the consuming flow, for example `land#merge when verdict!=PASS`. Pipeline checks are: per-flow checks, linked value sets compatible (emitter ⊆ consumer), and pipeline invariants on consumers. The merge-without-PASS becomes a load error in the landing flow.

Ceiling: a pipeline proves the contracts line up. It does not prove that seat A's comment reaches seat B's census; that path is the system of record.

## 10. Known costs and failure modes

Each subsection gives the problem, the proposed solution, and what remains.

### 10.1 Upfront build

**Problem.** A runtime and checker in Reflex, plus a Gatekeeper-side census split out of `post_verdict.py`.

**Solution.** F1 is one pure core module (parse, check, step) plus adapter wiring that reuses existing machinery: session entries, `fired` rows, budget, precedence, trust, loader caps. F1 does not depend on workflows P1 clauses (`after:`, `since:`, `mark`). On the Gatekeeper side, `gate` reuses `post_verdict.py`'s existing functions. The flow runs in shadow (§6.7) while the current skill keeps working, so nothing is cut over until divergence review is clean.

**Residual.** Two systems run side by side during shadow.

### 10.2 One extra tool call per wake

**Problem.** The census is a mandatory first call.

**Solution.** It replaces the model's own paginated reads (PR, check runs, comments, reviews, threads, ledger) with one call that returns facts plus a compact evidence summary. `findings=current` and atomic fact sets mean the census does not repeat within a wake unless `ttl` expires. The net reduction in calls and tokens is `[INFERENCE]` until measured: the lab records tool calls and tokens per wake for the shadow and active arms.

**Residual.** None, if the measurement confirms it; otherwise tighten the census output.

### 10.3 Rigidity

**Problem.** A situation the flow did not anticipate either routes to a wrong step or loops.

**Solution.**

1. Explicit guards plus E2 force unencoded situations into named `user` terminals (`draft`, `red-check`) instead of letting them fall through.
2. Escape hatch: a free `escalate` fact, always settable, logged with its reason, ending at a `user` terminal. It costs human attention, so overuse shows up in the log. The checker warns when a flow has no `user` terminal.
3. Stuck brake (§6.4) returns control after `flowStuckAfter` refused stops at one step.
4. Shadow divergence review (§6.7) finds gaps on real sessions before the flow can block anything.
5. Counterexample paths (§7.3) make closing a gap a one-step edit.

**Residual.** Wrong but valid facts route confidently wrong; see §10.4.

### 10.4 The census can be wrong

**Problem.** If the census miscomputes `blocker`, the flow drives the agent firmly to the wrong step. Reflex cannot detect a wrong value that is still a legal one.

**Solution.**

1. **Fixture tests in the tool's own suite**: recorded system-of-record snapshots mapped to expected fact blocks, starting with #2499 at 21:21. The flow pack ships these fixtures (§11).
2. **Atomic, complete fact sets** (§6.2 rule 5): a census that stops emitting a fact is rejected and logged, not half-applied.
3. **Traceability**: every accepted fact set is logged with its `call`, so a wrong route traces to one tool output.
4. **External backstop for irreversible decisions**: the system of record enforces the critical invariant independently. For Gatekeeper, `post_verdict.py` sets a `gatekeeper/verdict` commit status on the exact head and branch protection requires it, so a merge without PASS fails regardless of any agent.

**Residual.** A wrong but legal value from a passing census is caught only by the backstop or by human review.

### 10.5 Fact forgery

**Problem.** An agent with a shell can print `FACT ci=green`.

**Solution.** The §6.2 rules. Binding by `toolCallId` to `from:`, step binding, trailing block only, error results ignored. Anchor `from:` and `act:` to absolute tool paths. Protect the tool directory with an existing-grammar reflex: `on: tool`, `match: path~/gatekeeper/(bin|scripts)/`, `do: block`.

**Residual.** A shell command that writes into the tool directory (`cp`, redirection) is caught only as far as `command~` regexes reach. Same ceiling as the recoverable pack (workflows §7).

### 10.6 State explosion

**Problem.** The state space is the product of value-set sizes. 7 facts × 3 values is about 2,000 states; 20 facts is about 3.5 × 10⁹.

**Solution.**

1. Explore reachable states only. §8.1 has 17,280 possible states and 1,434 reachable, because fact sets change atomically per step.
2. Hard caps (§5.3, §7.3) turn "too big" into a load error with a split instruction, never a slow load.
3. Compose (§9): sub-flows expose one three-valued fact to the parent, parallel flows are checked separately, and pipelines check interfaces. Total cost is the sum of per-flow costs.
4. Rule of thumb for authors: ≤ 10 facts per flow. A step that needs more facts is a sub-flow.

**Residual.** Properties that span flows are proven only through declared interfaces (§9.3).

### 10.7 Grammar creep

**Problem.** Each new operator makes flows more like a language, until the checker is undecidable or slow.

**Solution.** The guard grammar is closed: equality, inequality and set membership over enumerated facts, AND only, first match wins. Requests go elsewhere:

| Request | Goes to |
|---|---|
| Arithmetic, thresholds, counts | The tool emits an enumerated fact (`retries: under \| over`) |
| Comparing two facts | The tool computes it (`journal: current \| stale`) |
| Time since an event | `ttl`, or a tool-emitted fact |
| OR across facts | Two steps with the same body |
| Loops | Already expressible as a step that routes back; bounded by brakes |
| Variables, assignment in bodies, branching bodies | Not admitted |

Change control: a new guard operator requires a SPEC entry that shows the state model stays finite and the §7 checks stay exhaustive within the §5.3 caps.

**Residual.** Fact definitions can grow complex inside tools. That complexity is ordinary code with ordinary tests, outside the flow file.

## 11. Effect on the companion specs

- **Workflows.** Sentences (three or more ordered steps) are flows. P1 keeps `count`, `every`, `since`, `mark` and short `after:` references for letters and words. Flows reuse §5.4 (snapshot-before-signal, branch rebuild) and §5.5 (`maxStopBlocks`). Inside an active flow, a stop at a non-terminal step is an unneeded stop by definition. That gives §8 mining an exact signal wherever a flow exists.
- **Registry.** A pack may contain flows. CI runs `pnpm flow:check` (zero errors to merge) and publishes the §7.3 report on the listing. Flow corpus rows use the §10 sequence format. Flows install in shadow, are promoted only by explicit selection, and always get the two-reviewer review the registry applies to `on: stop` blocks. A **flow pack** ships the skill (why, plus judgement steps), the flow, the tool fact contract (§8.2 shape), tool fixtures (§10.4) and incident corpus rows.

## 12. Phases

| Phase | Content | Contract changes |
|---|---|---|
| F1 | Grammar §5, runtime §6 (including parallel flows, `ttl`, brakes, shadow), checker §7 with `never`, log rows, `/reflex check`, `pnpm flow:check`, sequence-corpus support. Adds `maxStopBlocks` if workflows P1 has not shipped. | `Flow`/`FlowStep`/`FactSpec` types, `LoadResult.flows`, `LogRow` `flow` kind, `Config.flowStuckAfter`; SPEC new §13, plus §5, §7, §9, §10 |
| F2 | Sub-flows §9.1 | `FlowStep.run`; SPEC §13 |
| F3 | `emits` and pipeline files §9.3 | Pipeline type; SPEC §13 |
| G (Gatekeeper profile, outside this repo) | 1. `gate` commands and FACT output (§8.2). 2. `gatekeeper/verdict` required status (§10.4). 3. §8.1 in shadow on live wakes. 4. Promote after a clean divergence review. | none in Reflex |

F1 alone covers #2499. F2 starts when a flow hits the §5.3 caps. F3 starts when two seats run active flows.

Per `AGENTS.md`, each `types.ts` change lands with its `docs/SPEC.md` change in the same commit, with the reason in the commit message.

## 13. Testing and acceptance

All rows replay through the adapter with the fake host (`test/omp/fake-host.ts`), as `test/omp/adapter.test.ts` does, so session entries, budget, pause and precedence apply as in production.

1. **Checker.** §8.1 reproduces the §8.3 table. Each error code has a minimal failing fixture with the expected counterexample path.
2. **#2499 row** (sequence corpus, workflows §10):

```json
{"id":"gate-2499-hold-to-pass","project":{"files":[]},
 "signals":[
  {"event":"prompt","fields":{"text":"github-pr-gate example/repo#2499 2b63997d"}},
  {"event":"tool","fields":{"tool":"bash","command":"/Users/example/.hermes/profiles/gatekeeper/bin/gate census example/repo 2499"}},
  {"event":"result","fields":{"tool":"bash","text":"census ok\nFACT pr=open\nFACT ci=green\nFACT findings=current\nFACT blocker=none\nFACT verdict=HOLD\nFACT doorbell=none\nFACT journal=current"}},
  {"event":"stop","fields":{"text":"HOLD updated: required policy remains revoked.","tools":"bash /Users/example/.hermes/profiles/gatekeeper/bin/gate census example/repo 2499","tool_calls":"1"}},
  {"event":"tool","fields":{"tool":"bash","command":"python3 ~/.hermes/profiles/gatekeeper/scripts/post_verdict.py --repo example/repo --pr 2499 --verdict HOLD"}},
  {"event":"tool","fields":{"tool":"bash","command":"python3 ~/.hermes/profiles/gatekeeper/scripts/post_verdict.py --repo example/repo --pr 2499 --verdict PASS"}},
  {"event":"result","fields":{"tool":"bash","text":"published\nFACT verdict=PASS\nFACT journal=stale"}},
  {"event":"tool","fields":{"tool":"bash","command":"/Users/example/.hermes/profiles/gatekeeper/bin/gate journal"}},
  {"event":"result","fields":{"tool":"bash","text":"journaled\nFACT journal=current"}},
  {"event":"stop","fields":{"text":"PASS published.","tools":"","tool_calls":"5"}}],
 "expectedPerSignal":[["pack/gatekeeper/pr-gate#census"],[],["pack/gatekeeper/pr-gate#pass"],["pack/gatekeeper/pr-gate#pass"],["pack/gatekeeper/pr-gate#pass"],[],["pack/gatekeeper/pr-gate#journal"],[],["pack/gatekeeper/pr-gate#passed"],[]],
 "source":"Gatekeeper incident report, example/repo#2499"}
```

   Signal 4 is the blocked stop; signal 5 is the blocked out-of-turn HOLD.
3. **Forgery.** No facts accepted from: an unbound command (`echo FACT ci=green`), a FACT line that is not in the trailing block, an error result, a fact outside the current step's `sets:`. A census missing one fact is rejected with a `reject` row.
4. **ttl.** Signals with `atMs` past `ttl`: `census` becomes current again, and `post_verdict.py` is blocked until it reruns.
5. **Re-entry.** A second `start` resets facts.
6. **Branch navigation.** Facts accepted on an abandoned branch do not count.
7. **Stuck brake.** `flowStuckAfter` refused stops at one step: the next stop is allowed, a `stuck` row is logged, the flow is inactive.
8. **Shadow.** Rows 2–7 with `state: shadow`: nothing delivered, `divergence` rows where blocks would have been.
9. **Parallel.** With two flows, a stop is refused while either is non-terminal; a conflicting act is blocked with a `conflict` row.

Live evaluation runs on the external Reflex lab after F1 lands, with these endpoints: user turns per completed gate, stops at non-terminal steps, tool calls and tokens per wake (§10.2), and gates ended in `user` or `stuck`.

## 14. Left to the builder

- The parser's internal representation and module boundaries, as long as parse and check stay pure and I/O-free.
- Counterexample formatting and the `/reflex status` layout for active flows.
- Whether `/reflex check` and `pnpm flow:check` share one entry point.
- Exact notify wording for the stuck brake and conflicts.

Next action: Gatekeeper-side phase G step 1 — add `FACT` output to `post_verdict.py` and the `gate` commands (§8.2), then install `conformance/flows/pr-gate.md` with `state: shadow` and review divergence rows.
