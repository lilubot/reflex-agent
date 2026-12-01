# Subagent Write Binding Implementation Plan

> **Status 2026-11-17: Tasks 0–5 implemented on `feat/258-subagent-write-binding`; Task 6 (owner rollout and promotion) not started.** The pack ships in shadow, so nothing is refused yet. Implements #258. Hard prerequisites: #259, #260 (fixed in this branch). Related, not required: #261, #262, #263. Steps use checkbox (`- [ ]`) syntax; unchecked boxes in Tasks 1–5 are the original task list, the commits are the completion record.

**Goal:** a parent session can bind a dispatched subagent to a set of write roots, or to none, and the child's own Reflex runtime refuses writes outside that binding.

**Architecture:** the parent puts one `reflex-bind:` line in the child's task text. The child's runtime reads it from its own dispatch record, which the host wrote and the child cannot change. On every tool call in a bound session the adapter sets one derived tool field, `outside`, naming what falls outside the binding. Enforcement is ordinary rules that match `outside~`. The runtime supplies a fact; policy, wording and shadow/active state stay in rule files.

**Tech stack:** TypeScript (Bun tests, zero runtime dependencies), `pnpm`.

## What #258 gets, and what it does not

| #258 asks for | This plan |
|---|---|
| Contract attached at dispatch: `write_roots`, `mode: read-only` | One line: `reflex-bind: write=<abs>[,<abs>…]` or `reflex-bind: write=none`. Read-only is `write=none`. |
| `deny: [git worktree add, …]`, `ledger: none\|progress\|complete` | Not contract fields. Ordinary pack rules that match `outside~`, which is only set in a bound session. |
| Writes outside the roots refused | Yes, exactly, for path-carrying tools. |
| Relative paths resolved against the child's root | Not possible: a `tool_call` result can block or add context, never rewrite input. A relative path is resolved against the session cwd, as the tool does, and refused when that lands outside the roots. |
| State-changing shell calls refused | Tripwire only, and only under `write=none`. A regex cannot decide whether a command writes. SPEC text must say "tripwire, not sandbox". |
| Optional parent-started flow in the child | Rejected. OMP never fires `session_stop` for task/subagent sessions, and flows run in the main agent only (SPEC §13.9, §14.6). "Write the one report" is `write=<abs path of the report>`. |
| Violation surfaced to the parent | Deferred (see Non-goals). The refusal already writes a `fired` row under the child's writer id; #262 makes it attributable. |

## Host facts this plan rests on

| Fact | Evidence | Status |
|---|---|---|
| A child evaluates every tool and result rule | 158 delivered blocks in child writers in one day of a production project log | Verified |
| A non-isolated child's cwd is the parent's cwd | Child journal `session.cwd` equals the parent checkout; all but 11 of about 13,600 child tool rows carry the parent's `root` | Verified |
| The per-child `task` text is the child's first user message, verbatim | Child journal: `session_init.task` and the first user message are the same 1,618 characters | Verified |
| The host records the dispatch as `session_init.task` | OMP session docs (`session_init`, "cold-subagent revival contract") and the child journal | Verified |
| The shared `context` of a task batch goes into the child's system prompt, not its first message | Child journal: the context text is in `session_init.systemPrompt`, absent from the user message | Verified |
| The host has a hard read-only agent | `scout` children carry `readOnly: true` and mount only `read, find, grep, glob, web_search`; `task` children carry `readOnly: false` and the full tool set | Verified |
| `ctx.sessionManager.getBranch()` in the child returns the `session_init` entry by the first `tool_call` | Task 0 probe, OMP 18.22.2: the child's branch held one `session_init` with the full task text (bind line included) already at `session_start`, and at its first `tool_call`; the main session's branch held none | Verified |
| `before_agent_start` fires in the child for its first prompt with `event.prompt` equal to the task text | Task 0 probe, OMP 18.22.2: `reason: "prompt"`, prompt length equal to `session_init.task` | Verified (unused: source A chosen) |

Consequence of the read-only fact: read-only work that needs no shell should be dispatched as `scout`; the host removes the tools. The binding exists for the case the host cannot express: a child that needs a shell and must not write, or may write in one place only.

## The binding

- **Line.** A line of the dispatch text that is `reflex-bind:` after optional spaces or tabs, CRLF tolerated. The key is lowercase and exact.
- **Value.** `write=none`, or `write=` followed by 1 to 8 comma-separated paths. Each path is trimmed, at most 1,024 UTF-16 units, free of control characters, and absolute after a leading `~/` is expanded to the home directory.
- **Zero lines:** the session is unbound. Nothing in this plan applies to it.
- **Exactly one valid line:** bound to those roots (`write=none` is the empty list).
- **Two or more lines, or one invalid line:** bound to no roots. A parent that tried to bind and got it wrong must not get silent no-enforcement.
- **Who binds.** Only a session with `ctx.agent.kind === "sub"`, only from its dispatch text. A main session never binds, whatever its prompts contain. Later prompts, steering messages and revives never change a binding. The system prompt is never searched: it carries repository and skill text the parent did not write.
- **Lifetime.** One writer session. Nothing is inherited by a grandchild.

## The `outside` field

Set on `tool` signals in a bound session only; otherwise absent, so `outside~` rules never match unbound sessions.

Value: newline-joined lines in the existing `tool command|path` line format (`toolLine`).

1. For each target path of the call (the list #259 produces, selectors stripped per #260): skip a `scheme://` target; expand a leading `~/`; resolve a relative path against `ctx.cwd`; normalize as `normalizeRoot` does. The target is inside when it equals a root or sits under one. Each target that is not inside contributes `<tool> <target as given>`.
2. Under `write=none` only: a call with a `command` contributes `<tool> <command>`, and a call with neither path nor command contributes `<tool>`.
3. No contributed line: the field is absent.

Rule authors pick the tools. `read /etc/hosts` in a rooted child sets `outside`, and nothing blocks it unless a rule names `read`.

## Global constraints

- Conformance first. Cases go to `conformance/pending/` before any runtime change and move to `conformance/` with their driver in the change that implements them. Never edit an expectation to make the runtime pass.
- `src/types.ts` changes carry a reason in the commit message and SPEC changes land in the same commit.
- Handlers never throw into the host. An internal error in binding or field computation leaves `outside` absent (fail open), except that an active block still fails closed as today.
- Zero runtime dependencies. `node:path` for every path operation; cases cover `win32` and `posix`.
- No new log row kind and no new `LogRow` field in this plan.
- Off by default: with no `reflex-bind:` line and no `outside~` rule, behavior is byte-for-byte unchanged.
- `pnpm check` green before every PR.

## Review focus

1. A main session whose prompt contains a valid `reflex-bind:` line stays unbound. Task 2 case `main-never-binds`, Task 4 test.
2. Two bind lines, or `write=relative/path`, bind to no roots rather than to nothing. Task 2 cases `two-lines`, `relative-root`.
3. A root that is a prefix of a sibling directory name does not cover it: root `/w/app` must not cover `/w/app-old/x`. Task 2 case `sibling-prefix`.
4. `..` cannot escape: `<root>/../x` is outside. Task 2 case `dotdot`.
5. A multi-file edit with one target inside and one outside reports only the outside one. Task 2 case `mixed-targets`.
6. A rooted child's `bash` call never sets `outside`. Task 2 case `rooted-bash-absent`.
7. The fields the LLM judge sees (`FIELDS` in `src/core/judge.ts`) do not gain `outside`; canonical judge signals and their hashes stay unchanged.

---

### Task 0: Host probe (no product code)

Decides the binding source. Run on the pinned OMP version with a throwaway extension loaded by `-e`; nothing is committed except the result.

- [x] **Step 1:** In a dispatched `task` child, log at `session_start`, at `before_agent_start` and at the first `tool_call`: `ctx.agent`, `ctx.cwd`, `event.prompt` length and first line, and whether `ctx.sessionManager.getBranch()` holds an entry with `type === "session_init"` and a string `task`.
- [x] **Step 2:** Record the answers in the Host facts table above (replace **Task 0** with Verified or Refuted, and name the OMP version).
- [x] **Step 3: Gate.** Source A is `session_init.task` on the branch, read lazily at the first `tool_call`. Source B is `event.prompt` at the child's first `before_agent_start`, persisted with `pi.appendEntry("dev.reflex.bind", …)` and restored in `restoreBranch` the way `PAUSE_TYPE` is. Use A when Step 1 shows the entry; use B only if it does not. Never both. If neither holds, stop and report on #258. **Result: source A.**

The tasks below are written for source A. Source B changes Task 4 Step 2 only.

### Task 1: Prerequisites (their own issues and PRs)

- [ ] #259: every OMP `edit` argument shape yields its target paths.
- [ ] #260: target paths lose the host's `#tag` and `:range` selectors before matching.

**Interface this plan consumes:** one adapter function, `toolTargets(input: Record<string, unknown>): string[]`, returning the plain target paths of a call (empty when it has none). The existing `path` field stays the first target.

### Task 2: Conformance cases (pending)

**Files:**
- Create: `conformance/pending/bind.jsonl`
- Modify: `conformance/README.md` (one table row, and the "Pending corpora" line)

- [ ] **Step 1: `parse` rows** `{"id", "kind": "parse", "text", "home", "platform", "expect"}` where `expect` is `null` (unbound) or the root list. Cases: `none`, `one-root`, `two-roots`, `tilde-root`, `crlf`, `indented`, `no-line`, `two-lines` (→ `[]`), `relative-root` (→ `[]`), `empty-value` (→ `[]`), `nine-roots` (→ `[]`), `unknown-key` (`reflex-bind: mode=read-only` → `[]`), `win32-drive-root`, `win32-forward-slash-root`, `line-inside-word` (`xreflex-bind:` → `null`).
- [ ] **Step 2: `outside` rows** `{"id", "kind": "outside", "roots", "cwd", "home", "platform", "call": {"tool", "targets", "command"}, "expect"}` where `expect` is the field string or `null`. Cases: `inside-abs`, `outside-abs`, `relative-inside` (cwd under the root), `relative-outside` (cwd is another checkout; the #258 incident), `root-itself`, `file-root-exact`, `file-root-sibling`, `sibling-prefix`, `dotdot`, `tilde-target`, `url-target-skipped`, `mixed-targets`, `rooted-bash-absent`, `none-bash`, `none-write`, `none-task`, `none-read`, `win32-case-insensitive`, `win32-backslash`.
- [ ] **Step 3: `main-never-binds`** is an adapter case, listed here for traceability and asserted in Task 4.
- [ ] **Step 4: Commit** `test(conformance): subagent write binding cases (pending)`.

### Task 3: Core, types and SPEC

**Files:**
- Create: `src/core/bind.ts`
- Modify: `src/types.ts`, `src/core/index.ts`, `docs/SPEC.md`, `test/conformance.test.ts`, `conformance/README.md`
- Move: `conformance/pending/bind.jsonl` → `conformance/bind.jsonl`

**Interfaces produced:**

```ts
// src/types.ts
/** A subagent's dispatch-declared write roots (SPEC §12.1); empty = read-only. Normalized absolute paths. */
export interface WriteBinding { readonly roots: readonly string[] }

// src/core/bind.ts — pure, no I/O
import type { PlatformPath } from "node:path";
export function parseBinding(text: string, home: string, p?: PlatformPath): WriteBinding | undefined;
export function outsideOf(
  binding: WriteBinding, cwd: string, home: string,
  call: { tool: string; targets: readonly string[]; command?: string },
  p?: PlatformPath,
): string | undefined;
```

- [ ] **Step 1:** Implement both functions against the rules in "The binding" and "The `outside` field". `p` defaults to `node:path`; conformance passes `path.win32` or `path.posix` from the row's `platform`.
- [ ] **Step 2:** Register `bind.jsonl` in the driver map of `test/conformance.test.ts` and add its replay block.
- [ ] **Step 3: `src/types.ts`:** add `WriteBinding`; extend the `Signal` comment to `tool: tool, command?, path?, content?, outside?`.
- [ ] **Step 4: SPEC.** §2: add `outside` to the `tool` field list with one sentence pointing at the new section. New §12.1 "Subagent write binding": the line grammar, the three binding outcomes, who binds, the `outside` value rules, the sentence "a tripwire, not a sandbox: shell commands are matched as text and only under `write=none`", and "symbolic links are not resolved". §14: one sentence, "the Claude Code host never sets `outside`".
- [ ] **Step 5: Run** `bun test test/conformance.test.ts`. Expected: every `bind.jsonl` row passes.
- [ ] **Step 6: Commit** `feat(bind): subagent write binding and the outside tool field (#258)` with the `types.ts` reason line: "WriteBinding and the outside tool field: a child's dispatch-declared write roots, #258".

### Task 4: OMP adapter

**Files:**
- Modify: `src/omp/state.ts`, `src/omp/deliver.ts`
- Create: `test/omp/bind.test.ts` (uses `test/omp/fake-host.ts` and its `branch` option; keeps `test/omp/adapter.test.ts` untouched)

- [ ] **Step 1: State.** `binding: WriteBinding | undefined | null` on `SessionState`, where `null` means "not resolved yet"; `reset()` sets it back to `null`.
- [ ] **Step 2: Resolve once, lazily.** In `toolCall`, when `state.isSub` and `state.binding === null`: find the first branch entry with `type === "session_init"` and a string `task`, and set `state.binding = parseBinding(task, homedir())`. No such entry leaves it `undefined` (unbound) for this writer. A main session sets `undefined` without reading the branch.
- [ ] **Step 3: Field.** In `toolCall`, pass `outside: state.binding ? outsideOf(state.binding, ctx.cwd, homedir(), { tool, targets: toolTargets(event.input), command }) : undefined` in the signal fields. Both steps sit inside the existing `try`; any throw leaves the call unaffected.
- [ ] **Step 4: Tests** in `test/omp/bind.test.ts`, each with a user-scope rule `on: tool`, `match: outside~(?:^|\n)(?:edit|write)\s`, `do: block`:
  - bound child, cwd in another checkout, relative `edit` → blocked (the #258 incident);
  - same child, absolute path under the root → allowed;
  - `write=none` child, `write` anywhere → blocked;
  - unbound child → allowed;
  - `main-never-binds`: main session whose branch carries a `session_init` with a bind line → allowed;
  - a second `session_init` with a wider line does not widen the binding;
  - the `tool` log row is unchanged (no new key).
- [ ] **Step 5: Run** `bun test test/omp/bind.test.ts`, then `pnpm check`.
- [ ] **Step 6: Commit** `feat(omp): bind subagents from their dispatch record (#258)`.

### Task 5: Shipped pack, shadow

**Files:**
- Create: `packs/subagent-bind/block-outside-write.md`, `packs/subagent-bind/block-read-only-shell.md`, `packs/subagent-bind/block-read-only-spawn.md`
- Modify: `conformance/packs.jsonl`, `README.md` (one paragraph with the pack's ceilings, as `packs/kill-switch` has)

All three are `do: block`, `state: shadow`.

- [ ] **Step 1: `block-outside-write`** — `match: outside~(?:^|\n)(?:edit|write|ast_edit)\s`. Body: the write is outside the roots this task was bound to; use an absolute path inside a bound root; if the task needs this file, stop and report it to the agent that dispatched you.
- [ ] **Step 2: `block-read-only-shell`** — matches an `outside` line for a shell tool whose command has, after a command separator, `git` with `worktree add`, `commit`, `push`, `merge`, `rebase`, `reset`, `stash`, `branch <name>`, `checkout -b` or `switch -c`, or a redirect to anything but `/dev/null`. Written in the separator style of `packs/git-safety`. Body names the binding as read-only and says to report instead.
- [ ] **Step 3: `block-read-only-spawn`** — `match: outside~^task$`. A read-only child may not dispatch a child of its own, which would start unbound.
- [ ] **Step 4: `packs.jsonl` rows:** for each rule, signals that must fire and signals that must not (`git log`, `git worktree list`, `2>/dev/null`, a rooted child's in-root write, any signal without `outside`).
- [ ] **Step 5: Run** `bun test test/conformance.test.ts test/packs/precision.test.ts`, then `pnpm check`.
- [ ] **Step 6: Commit** `feat(packs): subagent-bind pack, shadow (#258)`.

### Task 6: Rollout and promotion (owner)

- [ ] **Step 1:** Install the runtime and the pack. Nothing changes until a dispatch carries a bind line.
- [ ] **Step 2:** Orchestrator dispatch instructions add the line per task. This lives with the orchestrator's own skills, outside this repository. Until #261 lands, no rule can require the line.
- [ ] **Step 3:** After 20 bound child sessions, read the `fired` rows of `pack/block-outside-write` and the two read-only rules. Promotion bar: no shadow fire on a write the dispatch intended. This number is a starting suggestion, not a measured threshold.
- [ ] **Step 4:** The owner sets the rules active, one file at a time. No automatic promotion.
- [ ] **Step 5:** Record on #258: sessions observed, fires, false fires, and the revision promoted.

## Non-goals, each with the trigger to revisit

| Not in this plan | Why | Revisit when |
|---|---|---|
| Confining shell commands in a rooted child | Not decidable from command text | The host offers a per-child sandbox or cwd; until then use `isolated: true` or `scout` |
| Live notification of a refusal to the parent | A refused write never lands, which was the cost in #258 | Shadow data shows children looping on refusals, or #262 lands and a report wants it |
| Claude Code host | Its subagents receive no prompt hook and hook processes share no dispatch record | Claude Code exposes the dispatch text to a subagent hook |
| A grandchild inheriting its parent's binding | Needs a cross-session channel | A rooted child is seen dispatching an unbound child; #261 covers it sooner by requiring the line on every dispatch |
| Batch-wide binding in the shared `context` | That text reaches the child only inside its system prompt | Dispatchers ask for it; repeating the line per task is the answer until then |
| Resolving symbolic links | One `realpath` per target on every call, and a missing target has none | A real escape through a link inside a root |
| Paths containing a comma in a root list | No quoting in the line grammar | Someone needs one |

## Known limits to state in the PR

- With the pack in shadow the binding refuses nothing. Enforcement starts at Task 6 Step 4.
- A child with shell access can still write anywhere through the shell unless bound `write=none`, and even then only the listed verbs trip.
- A child that edits its own session journal or the Reflex home can defeat any Reflex rule. That is unchanged by this plan.
