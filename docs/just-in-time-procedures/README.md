# Just-in-time procedures

Give the agent each procedure when it reaches that step, not at the start of the session.

A skill loaded at turn 1 is still in context at turn 200. It takes up space for the whole session, and by the time its last step matters it is buried under everything read since. Reflex can deliver the same instructions at the moment the agent needs them, so each instruction is the most recent thing it read. This document records how we got there, starting from a one-line "all PRs must be drafts" rule. It also covers what we learned, the patterns that generalize, and where the approach stops working.

Contract references: [SPEC §2](../SPEC.md) (events and fields), [§7](../SPEC.md) (scopes), [§13](../SPEC.md#13-flows) (flows).

---

## 1. The problem, stated generally

A procedural skill (steps 1…N, with references) is usually loaded or announced near the start of a session. That has three costs:

| Cost | Why |
|---|---|
| **Occupancy** | A skill of *S* tokens read at turn *t₀* stays in context for every later model call, including the turns where it is irrelevant. With prompt caching the dollar cost per call is lower, but the space is still used. |
| **Distance** | When step N finally matters, its text is tens of thousands of tokens back. Models use information in the middle of long contexts less reliably than information near the ends ([Liu et al., *Lost in the Middle*, 2023](https://arxiv.org/abs/2307.03172)). |
| **Never needed** | Many sessions never reach the concluding steps, but they paid for them anyway. |

Guards (block the wrong command) do not fix this. They are **reactive**: the agent has already written the wrong command before it is corrected, which costs a round trip per deviation. The question this document answers: **can each step deliver the next one, so the agent never deviates?**

## 2. How we got here (session record, 2026-10-24)

| # | Question | Finding | Result |
|---|---|---|---|
| 1 | Is there a global Reflex setting, not per project? | `<home>/*.md` is scope `user`, auto-trusted, loaded in every project (SPEC §7, `src/core/load.ts`). `home` = `REFLEX_HOME` or `~/.reflex`. | `~/.reflex/pr-create-draft-only.md` |
| 2 | Is a Reflex block the best enforcement? | No, not alone. It only covers Reflex-hosted agents using `gh` in bash. The GitHub UI, `gh api`, the MCP `create_pull_request` tool and other clients bypass it. | Two layers: a workstation reflex plus a server-side Action |
| 3 | What is the real process? | New PRs are drafts. Dedicated release triage batches them into feature branches, marks them ready, and merges group PRs to `main`. The merge queue drains any non-draft PR. So the second rule matters just as much: **only triage leaves draft**. | `pr-ready-triage-only.md`; server-side `pull_request_target` draft guard workflow with `PR_TRIAGE_USERS` |
| 4 | The block makes the agent rewrite the command. That wastes tokens. Can we prevent it instead? | A `tool` inject is delivered as `additionalContext` on the matched call (`src/omp/index.ts`). Attached to the **predecessor** step (`git push`), it arrives before `gh pr create` is written. | `pr-draft-hint.md`, later superseded by #6 |
| 5 | The procedure already exists in a skill. Shouldn't each step lead to the next? | Yes. Plain reflexes are stimulus→response and reactive by construction. **Flows** (§13) are the proactive primitive: a state machine that injects the current step's instruction when the step changes, blocks commands that match another step's `act:`, and refuses stop at non-terminal steps while the flow is active and unpaused, until the `flowStuckAfter` / `maxStopBlocks` escape thresholds. | Reflex vs flow comparison (§3 below) |
| 6 | *User's idea:* let the flow load the skill at the right moment. You don't need the conclusion procedure at the start of the work. | Correct, and it needs no runtime change. The `stop` event's `tools` field lists every call since the prompt began, so "committed, no PR yet" can be detected when the agent tries to stop. The procedure is delivered then and nowhere else. | `~/.reflex/ship-draft-pr.md`, and the chained flow in §5 |

## 3. Three primitives, three jobs

| | Skill | Reflex | Flow |
|---|---|---|---|
| Holds | the procedure (prose) | one stimulus → one response | the procedure's **state machine** |
| Proactive? | only if read at the right time | only via a predecessor trigger | yes: each step change injects the next step |
| Stops deviation | no | blocks the bad call afterward | blocks commands matching another step's `act:`; refuses stop while active, up to `flowStuckAfter` / `maxStopBlocks` |
| Knows where you are | no | no (stateless) | yes, from **facts** emitted by tools |

Division of labour: **skills instruct, flows route, tools compute, reflexes catch.** The flow design rule "tools compute, flows route" (SPEC §13.3) is why a flow never infers state from command text. A tool reports it as `FACT name=value` lines.

## 4. Pattern 1: conclusion procedure on stop (deployed)

The simplest just-in-time procedure needs one file. The agent finishes, tries to stop, and only then receives the "how to conclude" instructions:

```markdown
---
on: stop
match: tools~^(?![\s\S]*\bgh\s+pr\s+(?:create|new)\b)[\s\S]*\bgit(?:\s+-C\s+\S+)*\s+commit\b
do: block
once: session
---
Work committed; now ship it as a draft PR (this workstation never opens ready PRs; triage marks them ready):
1. `gh pr view --json number,isDraft`. A PR already exists for this branch: `git push` and stop.
2. Otherwise `git push -u origin HEAD`, then `gh pr create --draft --base main --fill` (edit the title and body to say what changed and how it was verified).
3. Report the PR URL. Never run `gh pr ready`.
```

- **Why stop, not commit:** agents commit partway through a task. Stop is the agent's own "I think I'm done" signal. `tools` covers the whole prompt, so one regex expresses "committed, and no PR opened".
- **`do: block` here is the delivery mechanism, not a punishment.** The stop is refused and the body becomes the agent's next instruction. It costs one extra model round, and only in sessions that reach this point.
- **`once: session`:** delivered at most once, so an agent that legitimately stops without a PR is not trapped.
- Stop-time packs and host extensions already use this pattern to collect structured session feedback or verify checklists before exit.

## 5. Pattern 2: chained skill loading with a flow (design, tested in a simulation)

For a multi-step procedure, each flow step's body (≤400 characters, §13.2) is a **pointer to that step's skill segment**. The agent reads only the segment it is about to execute, at the moment it executes it.

```mermaid
flowchart LR
  W[agent works<br/>no ship procedure in context] -->|git commit| C[census<br/>'run ship-state census']
  C -->|FACT tests=red| R[red: terminal user<br/>'read skill://diagnosing-bugs']
  C -->|FACT tests=green pushed=no| P[push<br/>'read skill://ship/push.md']
  P -->|FACT pushed=yes| O[open<br/>'read skill://ship/draft-pr.md']
  O -->|FACT pr=draft| D[shipped: done<br/>stop allowed]
  C -.->|ship-state open early| X[blocked with current step]
```

```markdown
---
flow: 1
start: tool command~(?:^|[\n;&|(]\s*)git(?:\s+-C\s+\S+)*\s+commit\b
ttl: 2h
---
## facts
from: command~\bship-state\s+(?:census|push|open)\b
tests: green | red         # full suite at HEAD
pushed: yes | no           # HEAD is on the remote branch
pr: none | draft | ready   # PR for this branch

## census
when: tests=?
act: command~\bship-state\s+census\b
sets: tests, pushed, pr
Work is committed. Run `ship-state census` to read branch state; every later step reads its facts.

## red
when: tests=red
terminal: user
Tests are red at HEAD. Read `skill://diagnosing-bugs` and fix before shipping; commit again to restart this flow.

## push
when: tests=green, pushed=no|?
act: command~\bship-state\s+push\b
sets: pushed
Read `skill://ship/push.md`, then run `ship-state push`.

## open
when: tests=green, pushed=yes, pr=none|?
act: command~\bship-state\s+open\b
sets: pr
Read `skill://ship/draft-pr.md` (title, body, verification evidence), then run `ship-state open`. It always opens a draft.

## shipped
when: pr=draft
terminal: done
Draft PR open. Report its URL and stop; triage marks it ready.

## ready
when: pr=ready
terminal: user
The PR is already out of draft. Triage owns that transition; report it and stop.

## never
open when tests!=green
open when pushed!=yes
```

Verified on 2026-10-24:
- `pnpm flow:check`: ok. State space 36, 13 reachable states, 21 transitions, every step reachable.
- A simulation through the real OMP adapter using the test fake host passed 8/8:
  - No flow before the commit; the commit injects `census`.
  - Running `ship-state open` early is **blocked**.
  - The census facts inject `push`, and stopping at `push` is **refused** with the push text.
  - The push fact injects `open`, and stopping at `open` is refused.
  - `pr=draft` reaches `shipped`, and the stop is allowed.

Not built yet: the `ship-state` tool (a small script that runs the checks and prints `FACT` lines) and the `skill://ship/*` segments. Gatekeeper's `gate census` is the same shape in production (`conformance/flows/pr-gate.md`).

**What this changes:** the agent does the whole task without the ship procedure in context. When it commits, it receives one sentence. Each later step adds about one paragraph and one skill segment, read immediately before use. A 50-step procedure costs the agent 50 just-in-time reads instead of one huge read at turn 1. The flow blocks commands that match another step's `act:` (here, the `ship-state` subcommands), and a `from:`-matching call while an earlier fact-producing call is still pending; a raw `git push` or `gh pr create` matches neither and passes, so pair the flow with tool guards on those commands if skipping must be impossible. Stop is refused at non-terminal steps until the `flowStuckAfter` / `maxStopBlocks` escape thresholds.

## 6. Triggers beyond PRs

Every Reflex event can open a just-in-time window. Treat these as **idea sketches, not deployed rules**:

| Trigger | Delivers | Example |
|---|---|---|
| `stop` + `tools~` (what was done) | conclusion procedures | ship, handoff note, ledger journaling, feedback, release notes after a tag |
| `tool` + `path~` (what is being touched) | domain rules for that area only | DB migration checklist when editing `migrations/`; `pull_request_target` safety notes when editing `.github/workflows/`; schema-gate instructions when a query touches a production database |
| `tool` + `command~` on a predecessor | the next step's contract | the `git push` → "PRs are drafts" hint from finding #4 |
| `result` + `when: failed` | recovery procedure, only on failure | read the debugging skill only when a test fails, instead of carrying it in every session |
| `prompt` + `text~` | routing by task type | a broad match costs tokens on false positives, so prefer the tool and stop triggers |
| flow step | the next skill segment | §5; stacked child flows (`run: <scope>/<id>(k=v)`) up to depth 2 (§13.2) |

This is a general rule for agent harnesses: **always-on context should hold only what applies on every turn.** Everything else belongs behind a trigger. Candidates are large conditional sections in `AGENTS.md` (deployment authority, schema gates, dispatch protocols) and long procedural skills that are always loaded but rarely reach their later steps.

## 7. Enforcement layers

Just-in-time delivery prevents most deviations, but it is not enforcement. For the draft-PR rule we ended up with four layers, cheapest first:

| Layer | Mechanism | Covers | Status |
|---|---|---|---|
| 1. Source | Skills/workflows say `gh pr create --draft` | agents that read them | scan of skill directories not finished |
| 2. Just-in-time | `ship-draft-pr.md` (stop) | Reflex-hosted agents at conclusion | deployed |
| 3. Guard | `pr-create-draft-only.md`, `pr-ready-triage-only.md` | Reflex-hosted agents' `gh` / GraphQL calls | deployed, 23/23 match cases |
| 4. Server | Branch protection / `pull_request_target` draft guard with `PR_TRIAGE_USERS` | every client, including humans | server-side CI enforcement |

Rule of thumb: **just-in-time delivery keeps agents on the path, guards catch slips, and the server is the only layer that holds for every client.**

## 8. Insights

1. **Trigger on the end of the previous step, not the start of the wrong one.** Reactive guards trigger on the deviation. Proactive delivery triggers on the step before it.
2. **`stop` is the best conclusion detector.** It is the agent declaring itself done, and `tools` shows what it did without any extra instrumentation.
3. **The most recent instruction is the one followed.** Delivery at the decision point turns "remember paragraph 40 of a skill read 80k tokens ago" into "follow the last thing you read".
4. **Keep state in tools, not in regexes.** A one-shot reflex can infer state from `tools`. A multi-step procedure should not; a tool emits facts, and the flow checker can then prove there are no dead ends.
5. **Pointers beat inlining.** Body limits (inject budget 1600 characters, flow step bodies 400) push toward "read `skill://x/step-3.md`". The pointer costs one read, paid only on the path actually taken.
6. **Matchers see data, not intent.** During this session, `pr-create-draft-only` blocked one of our own smoke-test shell commands because a heredoc *contained* the guarded command line. That proved the guard is live in the real host, and it is a real false-positive class: fixtures that mention guarded commands should be written to files, not inlined in commands.
7. **Some rules belong outside the agent.** "All PRs are drafts" is an organizational invariant. Agent-side layers lower its cost; only server-side enforcement makes it true.

## 9. Limits

- **Delivery happens only at hook points** (`prompt`, `tool_call`, `tool_result`, `stop`). Nothing can interrupt the model mid-generation. The earliest just-in-time moment is the end of the previous step.
- **Stop-time delivery costs one round trip**, by design. It pays off when the procedure is larger than one round or is often not needed.
- **Flows run in the main agent, and lightweight `when: sub` flows run in subagents** (§13.5). Parent-dispatched subagents can also inherit bound flows via `reflex-bind: flow=<scope>/<id>`; otherwise orchestrators put one-off context in the task brief or an ordinary reflex.
- **Flows need a fact-emitting tool.** Without one there is no state, and you are back to one-shot reflexes.
- **Measurement is not automatic for user rules.** Holdout and outcome scoring apply to learned project/harness injects, not user/pack rules (§10.2). Measuring the token and compliance effect of a just-in-time procedure requires an offline/lab A/B harness (such as `reflex-lab`); none has been run for this example.

## 10. Next steps

1. Finish scanning skill sources for non-draft `gh pr create` instructions (layer 1).
2. Build `ship-state` (`census` / `push` / `open`, printing `FACT` lines) and split the ship skill into `skill://ship/push.md` and `skill://ship/draft-pr.md`; deploy the §5 flow.
3. Pick one large always-on procedure (an `AGENTS.md` section or a governed skill), compile or guard it behind a trigger (`reflex compile`), and measure context size and compliance before and after in `reflex-lab`.
4. Enforce draft-only creation at the server layer so ready PRs opened by non-triage clients are returned to draft automatically.
