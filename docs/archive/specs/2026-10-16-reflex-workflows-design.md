# Reflex workflows: chained events, counters, time, recoverability and hands-free continuation

Status: design, not approved for build. Baseline: `reflex` main `e066448` (includes `when: failed`, `tool_calls` on `stop`, per-domain loader budgets).
Companions: `2026-10-16-reflex-registry-design.md` (depends on this one's test-case format), `2026-10-16-reflex-flows-design.md` (one-file workflows; reuses §5.4, §5.5 and §10).

## 1. Intent

Today a reflex reacts to one moment: one event, one pattern, one action. Reflexes should work like **letters in a word and words in a sentence**:

- **Letter:** one signal. An event plus a pattern, as today ("a test failed", "a file was written").
- **Word:** an ordered combination of letters with meaning ("edited source → never ran tests → tried to stop").
- **Sentence:** a workflow ("goal → change → verify → done") where later rules apply only once earlier steps have happened.

The purpose is **hands-free work**: the most finished output for the least human attention, across coding, data, writing and instruction-following tasks. Agents often stop when they already know the next step, because the harness or workflow did not plan for an edge case, or because finding the bugs takes iteration. Reflex should keep them moving, push them back onto the path when they drift, and learn from the logs which pushes paid off.

The one unacceptable outcome is **wanted work destroyed with no way back**. Poor output is tolerable, because it can be redone. Unrecoverable loss of work someone paid for or liked is not. Autonomy is allowed wherever a restore point exists.

## 2. Goals

1. Rules can depend on other rules having fired earlier in the session (sequence), on how many times they matched (counter), and on elapsed time or steps since another rule fired (time).
2. A loop like Ralph's can be written in data: the agent is refused "done" until a condition holds, with a brake that ends runaway loops.
3. A shipped `recoverable` pack makes destructive actions need a recent restore point. When none exists the agent is told how to make one and continues without asking the user.
4. The learning loop mines **unneeded stops** (the agent offered a next step, the user just said "yes") and proposes stop rules that remove them, scored by outcome like existing learned injects.
5. Everything stays measurable with the existing log, shadow state, holdout and verdict machinery.

## 3. Non-goals

- A true scheduler. Reflex has no clock and runs only when the host emits an event (`prompt`, `tool`, `result`, `stop`). A "timer" here is a deadline checked at the next event. Waking up an idle agent belongs to an external scheduler or OMP cron, not Reflex.
- New actions with side effects. Actions remain `inject`, `block`, `ask`, plus one inert `mark` (§5.2).
- Cross-session counters in the first build. They are phase 4 (§9).
- Judging task quality. Reflex measures recovery, continuation and corrections, not whether the output is good.

## 4. Anti-goals (failure even if it technically works)

- **Unrecoverable damage** to wanted work caused or permitted by a reflex.
- **A programming language in markdown.** No variables, arithmetic beyond counter comparison, loops, branching bodies or execution. A reflex file still cannot trigger a code path (`AGENTS.md`). A word is a pattern over the event stream, the way `match:` is a pattern over text.
- **Overriding real decisions.** Forcing continuation past a stop that genuinely needed the user: spending money, destructive or irreversible external effects, taste calls, missing information.
- **Confident wrong pushes reinforced into habits.** The lab's env/typo cross-match (every env and typo task got both hints; `env-1-candidate` ran the wrong remedy first and spent 21.4k tokens against 9.4k for its pair) is the failure shape to design against.
- **Silent disarm.** A chain that stops working because one rule failed to load, with no notice (the #17 failure shape).

## 5. Grammar

### 5.1 New `when:` clauses

All are per-signal, every scope, comma-separated AND like existing clauses. `<ref>` names another rule (§5.3).

| Clause | True when | Example |
|---|---|---|
| `after:<ref>` | `<ref>` has fired (any state, including `mark`) earlier in this session | `after:goal-set` |
| `!after:<ref>` | `<ref>` has not fired earlier in this session | `!after:ran-tests` |
| `count>=N` | this rule's own matches this session, counting the current one, are at least N (1 ≤ N ≤ 1000) | `count>=3` |
| `every:N` | this rule's own match count is a multiple of N | `every:10` |
| `since:<ref><D` | `<ref>` fired, and its **last** fire was less than D ago | `since:checkpoint<20t` |
| `since:<ref>>D` | `<ref>` fired, and its last fire was more than D ago | `since:dev-server>30m` |
| `!since:<ref><D` | `<ref>` never fired, or its last fire was D or more ago | `!since:checkpoint<20t` |

Durations `D`: integer plus unit. `s`, `m`, `h` are wall-clock from the fire row's `ts`. `t` counts tool calls in the session since that fire (same counting as `tool_calls`).

Counting rule (my call): a rule's "match" for `count`/`every` is the regex plus all non-counter `when:` clauses matching. Counters are not frequency limits; `once:` still applies after them.

### 5.2 `do: mark`

A `mark` rule records a `fired` row (`action: "mark"`, `delivered: false`, `shadow: false`) and never delivers anything. It is a letter other rules refer to. My call, over reusing `state: shadow` with an empty body: shadow fires feed promotion (`promoteAfter`), and an active empty rule that fires rarely would be proposed for idle pruning (`pruneAfterDays`). A marker must never be promoted, pruned, held out or scored. `mark` rules are excluded from all of those. Body must be empty (non-empty is a `ReflexError`), so a marker cannot smuggle text.

### 5.3 References

- `<id>` resolves within the referring rule's scope and pack directory first, then `user/<id>`, then `pack/<name>/<id>`. Fully qualified forms are always accepted: `project/<id>`, `user/<id>`, `pack/<name>/<id>`.
- A reference that resolves to nothing, or to a rule that failed to load, is untrusted, or is disabled by session pack control (SPEC §12), disables the dependent rule and is named in the session-start warning and `/reflex status`, listing the dependent and the missing reference. This is the anti-silent-disarm rule.
- Cycles are allowed (they only read history) but a rule may not reference itself in `after:`/`since:`; it uses `count`.
- Project-scope rules may reference user/pack rules. User/pack rules may not reference project rules (a checkout must not be able to arm or disarm the owner's guards by adding or removing files).

### 5.4 Evaluation semantics

- State is a snapshot taken **before** the current signal is evaluated; fires produced by this signal become visible from the next signal. Result: evaluation order within one signal never changes outcomes.
- Chain state lives in host session custom entries, one per fire of a referenced rule (`{rule, hash, ts, toolCallsAtFire}`), the same mechanism `once: session` uses for spent allowances. On start, switch, branch or tree navigation it is rebuilt from the selected branch's entries, so abandoned work cannot satisfy a chain. The shared JSONL log stays evidence only and is never read as chain state (it is project-wide and keeps abandoned sessions). My call.
- Shadow rules evaluate the same clauses and log with the same state, so a chain can run in shadow end to end before going active.

### 5.5 Loop brake

New config `maxStopBlocks` (default 5, integer 1–50): once this many `on: stop` blocks have been delivered in one session, further stop blocks are logged (`delivered: false`) and not returned. One session-start warning names the brake when it trips. This bounds every Ralph-style loop, including mis-written ones, independent of per-rule `count`.

**Repeating stop blocks.** Today the parser rejects `on: stop` + `do: block` without `once: session` ("without it the stop is refused on every turn", `src/core/parse.ts`). My call: P1 lifts that requirement **only** for stop blocks carrying a clause that the agent can make false by doing the work: `!after:<ref>` or `!since:<ref><D>`. Every other stop block keeps the `once: session` requirement and its load error. `maxStopBlocks` applies to both.

**Interaction with existing learning.** Stop blocks that carry chain clauses, and learned `unneeded-stop` blocks (§8), are (a) not shift-left candidates (SPEC §10.1), because their requirement is conditional and makes no sense as a session-start hint, and (b) not counted as "a later stop block was delivered" when scoring prompt-inject recovery (SPEC §10.2), so a working loop does not get unrelated injects deleted. My call.

## 6. Examples (acceptance shapes)

**Word: edited but never tested, then tried to stop.**

```markdown
---
on: tool
match: command~\b(bun|pnpm|npm) (run )?test\b
do: mark
---
```
(`ran-tests.md`)

```markdown
---
on: stop
match: tools~\b(edit|write)\b
do: block
when: !after:ran-tests
---
You changed files and never ran the tests this session. Run them, fix what fails, then finish.
```

**Ralph-style sentence: goal set → keep going until verified.**

```markdown
---
on: prompt
match: text~^(goal|done when):
do: mark
---
```
(`goal-set.md`)

```markdown
---
on: tool
match: command~\bpnpm check\b
do: mark
---
```
(`verified.md`)

```markdown
---
on: stop
match: \S
do: block
when: after:goal-set, !since:verified<5t
---
The goal is not verified. Run `pnpm check` and fix what fails. Stop only when it passes or you need a decision from the user.
```

Termination: the stop is allowed once `pnpm check` ran in the last 5 tool calls, or `maxStopBlocks` trips.

**Incremental: third identical failure.**

```markdown
---
on: result
match: \S
do: inject
when: failed, count>=3
once: session
---
Third failure this session. Stop retrying the same thing. Read the error and the source, then change approach.
```

**Time: long-running dev server.**

```markdown
---
on: prompt
match: \S
do: inject
when: since:dev-server>30m
once: session
---
The dev server started over 30 minutes ago. Confirm it is serving the current build before trusting what it shows.
```

## 7. `recoverable` pack

User decision: unrecoverable loss of wanted work is the line. Decided shape: **block with a remedy**, so the agent fixes it without asking the user.

- **Marker rules** for restore points: `git commit`, `git stash`, `git branch`/`git switch -c`, `git worktree add`, a copy to a backup path (`cp -r`, `Copy-Item -Recurse`, `robocopy`), and the host's checkpoint tool if present (OMP `checkpoint`).
- **Guard rules** on destructive command classes, each `when: !since:<checkpoint-marker><20t>` (my call: 20 tool calls; tune from lab data):
  - `rm -rf` / `Remove-Item -Recurse` / `rd /s` on non-temp paths
  - `git reset --hard`, `git checkout -- .`, `git restore .`, `git clean -f*`
  - `git stash drop`/`clear`, `git branch -D`
  - SQL `DROP`/`TRUNCATE`/`DELETE` without `WHERE`
- Block body: what is at risk, the exact restore-point command to run first (`git stash push -u -m "reflex restore point"` or a commit), then "retry the command".
- **`ask`, not block, for effects no local restore point can undo:** force push to a shared branch, `DROP` against a non-local database URL, deleting remote branches or releases. (Existing git-safety rules already cover parts of this; the pack reuses and extends them rather than duplicating.)

Honest ceilings (must be in the pack README):
- Regex over commands cannot prove a path is unrecoverable. A destructive command inside a script (`node cleanup.js`) is invisible.
- A restore point "in the last 20 tool calls" may not cover the files the command deletes (untracked files are not in a commit; `git stash push -u` is the remedy because it includes them).
- The `write` tool overwriting an existing tracked file is recoverable from git and is not guarded. Overwriting an untracked file is not recoverable and is not caught in this build. Listed as residual risk.

## 8. Hands-free continuation: mining unneeded stops

Evidence this exists: in the session that produced this design, the assistant ended an analysis with "If you want, I can write the round-3 update…", which handed a known, in-scope next step back to the user as a question.

**New mining pattern `unneeded-stop`:**
- Evidence row pair within one writer session: a `stop` whose final assistant text (`text` field) ends with an offer ("If you want, I can…", "Want me to…", "Shall I…", "Next step would be…"), followed by a `prompt` that is a short affirmation (≤ 6 words, matching yes/go ahead/do it/sure/please/ok and close variants).
- Threshold: the same offer shape in ≥ 3 distinct sessions (my call, the same session threshold as `shift-left`).
- Exclusions, never mined: offers whose object matches the `recoverable` guard classes, spending (`budget`, `$`, `tokens`, `deploy`, `publish`, `merge`), or the `ask`-class effects in §7.
- Candidate: `on: stop`, `do: block`, `once: session`, `state: shadow`, matching the offer shape on `text`. Body: "You offered a next step that is in scope. Do it now. Stop only for a decision that needs the user: spending, destructive or irreversible actions, taste, or information you cannot get."

**Contract change:** mining today proposes only injects (SPEC §10.1). Learned stop blocks are a new guard class. My call: they are created shadow, never promoted by `autonomy: inject-only`, only through `/reflex review` or `autonomy: auto`.

**Outcome scoring for stop rules** (SPEC §10.2 currently skips `stop` fires):
- Treated: the stop block was delivered. Control: holdout, same hashing as injects.
- **Recovered** when the agent's next turn executes at least one tool call and the next user prompt is not a correction (the existing correction detector) or a stop instruction ("stop", "I didn't ask", "undo").
- **Harm** when the next user prompt is a correction or stop instruction. ≥ `outcomeMinSamples` harms more than recoveries → `verdict` delete, as for followed-and-failed injects.

Ceiling: the affirmation signal is a proxy. Users also say "yes" to offers they would have preferred to be asked about. The correction-after-continuation harm signal is the counterweight.

Where a flow is active (flows design §6), the offer-shape proxy is unnecessary: a stop at a non-terminal flow step is an unneeded stop by definition, and the flow already refuses it.

## 9. Phases

| Phase | Content | Contract changes |
|---|---|---|
| P1 | `when:` clauses §5.1, `do: mark`, references §5.3, semantics §5.4, `maxStopBlocks`, conditional lift of the stop-block `once: session` rule, learning exemptions §5.5 | `WhenClause` union, `ReflexAction` adds `mark`, `Config.maxStopBlocks`, `LogRow.fired.action` admits `mark`, `parse.ts` stop-block rule; SPEC §1, §3, §5, §10.1, §10.2 |
| P2 | `recoverable` pack + corpus | none (data) |
| P3 | `unneeded-stop` mining and stop-rule outcome scoring | SPEC §10.1, §10.2 |
| P4 | Cross-session state: `once: ever`; `count` scopes `session` (default) / `project` / `home`; `fires>=N` over all rules | `once` union, new clause; SPEC §1, §3 |

A workflow of three or more ordered steps should be a flow (flows design), not a chain of P1 references. P1 keeps these clauses for letters and short words such as §6's examples. Flows depend on P1 only for §5.4 semantics and `maxStopBlocks`; whichever ships first adds that key.

P4 acceptance example, a light nudge, never an action on the user's accounts:

```markdown
---
on: stop
match: \S
do: inject
when: fires>=10@home
once: ever
---
Reflex has stepped in 10+ times across your sessions. If this session went well, mention once that the user can star reflex. Never do it for them.
```

Per `AGENTS.md`, every `types.ts` change lands with its `docs/SPEC.md` change in the same commit, with the reason in the commit message.

## 10. Testing and evidence

- **Sequence corpus** (shared with the registry design): extends the lab L1 row shape `{id, family, event, fields, isError, expected, source}` to `{id, project: {files: [...], remote?}, signals: [{event, fields, isError, atMs?, branch?}], expectedPerSignal: [[ruleId...]], source}`. `project` lets `has:`/`remote~` gates load as in production. Rows replay through the adapter with the existing fake host (`test/omp/fake-host.ts`, as `test/omp/adapter.test.ts` does), not bare `evaluate`, so `once`, budget, pause and chain state apply exactly as the host applies them. Each P1 clause needs rows for true, false, boundary (`count` at N-1/N, `since` at D±1), branch navigation and a dangling reference.
- **Flow rows** use the same format. Flow deliveries appear in `expectedPerSignal` as `<scope>/<flow>#<step>` (flows design §13).
- **Recoverable pack corpus:** every guard class true and false, the restore-point markers, quoted paths, paths with spaces, CRLF, PowerShell and POSIX spellings. Target: zero false negatives on the guard classes, false positives listed.
- **Live evaluation** is not part of the repo deliverable. It runs on the external Reflex lab (dedicated lab host, round-3 instrument: none / current / new arms, pre-registered, pinned model) after the in-repo work lands. The repo deliverable is `bun test` suites over the sequence corpus above. The lab's L1 row shape is restated here so this document does not depend on the lab files. New live endpoints:
  - user turns per completed task (hands-free)
  - unneeded stops per task
  - destructive actions without a restore point: must be 0
  - harmful continuations (correction right after a forced continuation)

## 11. Left to the builder

- Exact regexes for offer and affirmation shapes, from captured transcripts.
- Where chain state is cached between signals, as long as it is rebuilt from the session branch on navigation.
- Diagnostic wording, `/reflex status` layout for chains.
- Whether `every:N` and `count>=N` share one parser path.
