# Conformance corpus

Language-neutral cases the Reflex runtime must pass byte-for-byte in outcome, replayed by `test/conformance.test.ts` (`packs.jsonl` in `test/packs/precision.test.ts`, `session-once.jsonl` in `test/omp/adapter.test.ts`). The Claude Code host shares the TypeScript core; `test/claude-code/conformance.test.ts` additionally replays `packs.jsonl`, `flows.jsonl` (a `turn` signal is `PostToolBatch`), `session-once.jsonl` and the `bind` cases of `work.jsonl` through its hook entry point, one simulated hook process per signal (SPEC §14). A behavior change lands here first; the runtime then follows. Never edit an expectation to make an implementation pass. The corpus was written for two runtimes; the Hermes Python port has been retired, and cases that pinned only its exporter (`result-text.jsonl`, `tool-alias.jsonl`) were removed with it.

| File | One row = | Driver asserts |
|---|---|---|
| `packs.jsonl` | one signal against the shipped `packs/` (project root holds `package.json` and `pyproject.toml`, inject budget unlimited) | exact sorted set of fired rule ids, and verdict `block`/`ask`/`none`; the Claude Code driver expects no `subagent-bind` fire on rows with an `outside` field, since that host never sets it (SPEC §14.3) |
| `parse.jsonl` | one file content, `kind` `reflex` or `flow` | `error: null` loads; otherwise the load error message contains `error`; optional `warnings` pins `flow.warnings` when `error: null`; optional `matches`/`nonMatches` assert the compiled matcher accepts/rejects each whole subject; optional `hash` pins the full-content sha256 (single-field identity stability); optional `signals` (list of `{fields, hit}`) assert the evaluator's regex gate `regexMatches` under the rule's own event over whole signal fields — the comma-AND `match:` form needs these, one field per condition; optional `body`/`stepBodies` pin the parsed body text after footer stripping. Fail-closed rule: patterns outside the dialect's boundaries (SPEC §2, kept from the two-runtime era) pin `error` and must be rejected — a backreferenced capture under variable-length repetition inside a lookbehind, a variable-length lookbehind body that is not fixed-width or one quantified atom/class/group, a case-insensitive class range whose exact canonical fold image cannot be enumerated (wide but image-empty or surrogate-bound ranges stay valid), a backreference to a capture that a repeated group may leave unset (`^(?:(a)\|b\1)+$`) or that sits in a repeated group able to match empty (`^(?:(b)?)*\1$`), a backreference inside a lookbehind to a capture defined in that same lookbehind (`(?<=(a)\1)b`), to an external capture that may be unset (`(a)?(?<=\1)b`, forward `^(?<=\1)(a)$`) or to a variable-width capture (`^(a+)(?<=\1)b$`), a referenced capture under a lookbehind unit repeated more than once (`(?<=(?:(a)){2})\1`), or a group name outside ASCII `[A-Za-z_][A-Za-z0-9_]*` (`(?<$x>a)\k<$x>`) — never pin one runtime's approximation. Comma-AND rows pin: structural recognition (every comma-separated part is `field~regex`, else the value is one regex), per-event field validity, duplicate-field and empty-source rejection, and llm exclusivity. |
| `facts.jsonl` | one tool output | trailing FACT block: `{facts}`, `{invalid}` or `null` |
| `args.jsonl` | one tool-call argument value (`input`) | `args`: the sorted top-level key names (`argKeys`), or `null` when unobservable |
| `bind.jsonl` | one `parse` row (dispatch text), `subagent` row (combined write/flow dispatch text), or `outside` row (a bound call: `roots`, `cwd`, `home`, `platform`, `call {tool, targets, command}`) | `parse`: `parseBinding(text, home, path.win32\|path.posix)` → `null` (unbound) or `.roots` equals `expect` (`[]` = bound to no root); `subagent`: `parseSubagentBinding(text, home, path.win32\|path.posix)` → `null` or `{roots, flows, invalid?}`; `outside`: `outsideOf({roots}, cwd, home, call, platform)` → the `\n`-joined `tool command\|path` lines, or `null` when nothing falls outside (SPEC §12.1) |
| `dispatch.jsonl` | one OMP `task` tool-call `input` value | `content`: the dispatch text (`dispatchText`) — the non-empty `context` then each non-empty `tasks[i].task`, in order, joined by a line holding only the ASCII record separator U+001E; `null` when no section survives (SPEC §12.1) |
| `scrub.jsonl` | one text/home pair (plus optional `rule` markdown with `probe`/`probeMiss`) | `expect`: `scrub(text, home)` (tokens → `[redacted]`, `Bearer [redacted]`, `NAME=[redacted]`, `home` → `~`), and `scrub(expect)` is idempotent; `expectRule`: `scrubRule(rule, home)` with regex-escaped `\[redacted\]` inside `match:` (stable on re-persist), the scrubbed rule parses, and its matcher accepts `probe` and rejects `probeMiss` |
| `offer.jsonl` | one final-message text with its `offer` verdict, or one generated stop-matcher `shape` with its exact `source` | text rows: `isOffer(text)` (JS semantics — `\b` is ASCII-word, `\r` is a line terminator) equals `offer`, and a learned `want-me-to` stop block's delivery fires exactly when the verdict is an offer; shape rows: `stopMatcherSource(shape)` equals `source` byte-for-byte, is ≤ 300 chars and recognized by `isLearnedStopSource` |
| `signature.jsonl` | one tool output | `expect`: `errorSignature` after path, extension-basename (a bare dotted token only with a `:line` suffix or a known file extension), hashline-tag, and anchor line-list folding; `expect: null` pins output with no admissible signature line |
| `targets.jsonl` | one OMP tool-call `input` value | `targets`: the plain target paths (`toolTargets`), in source order (`path`, `file_path`, `paths` entries, hashline `[PATH#TAG]` headers and `MV` destinations inside a string `input`), deduped keeping first — each candidate passed through `stripSelector`, so a trailing `#tag` or `:range`/`:raw` selector is gone while scheme targets (`://`) and Windows drives keep their colons |
| `outcome-state.jsonl` | one per-arm evidence pair (`treated`/`control` `{n, recovered}`, optional `followedOk`/`followedFail`, `min`, `rejected`) | `expect`: the `evidenceState` classification (collecting / not needed / helping / not helping) |
| `outcomes.jsonl` | one log `rows` array (episodes per hash) | `expect`: the exact `outcomesByHash` map — absent hashes must be absent |
| `project-key.jsonl` | one project `root` path | `expect`: the 12-hex `projectKey` |
| `flow-check.jsonl` | one flow (`file` under this directory, optional `removeSection`, or inline `content`) | `errors` = check error codes in order; `space`/`reachable`/`transitions` when given (exact); `errorMessages` = the exact check error messages, in `errors` order; a step's `ok:` lines contribute one act-edge transition each, plus the no-effect self-transition; `read:` steps contribute read edges (never act edges for E4); the 4,194,304-transition cap counts every explored edge — `sets:` combinations, `ok:` edges, no-effect self-transitions, read edges and free-fact edges alike — exploration stops at the bound (the 4,194,305th edge is never taken or recorded, so on E1 `transitions` is exactly 4,194,304 and `reachable` is the states stored at the bound) |
| `flows.jsonl` | one session against the flow runtime | per step, see below; optional `loadErrors` (sorted file basenames) when the load itself must reject files before the session runs, and `loadErrorMessages` (basename → exact loader message, temp `home`/`root` paths shown as `<home>`/`<root>`) |
| `harness.jsonl` | one isolated harness-scope load, replay, resource-budget, pooled lifecycle, delivery-time pool or dashboard-summary scenario (sibling worktrees share one log; a worktree's summary counts only its own rows) | exact ordered loaded/fired/injected sets, load gates, holdout identities, pooled outcome arms, verdict tombstone retirement, incremental verdict-cursor reads (appended-only bytes, re-read/forget on rewrite/remove, torn-line wait, fail-closed invalid rows), and the evidence-state summary lines |
| `session-once.jsonl` | a delivered rule copied byte-for-byte to another pack before adapter restart | OMP adapter tests restore the original path's spend, deliver the copy once, then suppress repeat delivery |
| `session-spend.jsonl` | one once: session allowance scenario (a step list over pack rules: deliver, redeploy under a new path, disable/enable, pause/resume, combined block delivery, judge-held call abandoned by a session switch, rebuild without spend entries, fresh session) | OMP adapter tests spend the allowance only on delivery: the asserted block appears exactly while the rule's own allowance is unspent, and a reload, rebuild or new session behaves per SPEC §1 |
| `work.jsonl` | `bind`: an optional `workPattern` and writer events (`prompt` text with optional `pad`/`padAfter` dots, `tool`, `result`, `switch`); `config`: a `workPattern` value; `row`: a log row | `bind`: each written row's `[thread, task]` or `null`, through the tracker the OMP adapter uses (`createWorkTracker`); `config`: the effective pattern after `loadConfig` (`""` = off); `row`: whether `checkRow` accepts it (SPEC §9 work correlation) |
| `compile.jsonl` | one D1 Skill-to-Flow compiler scenario (`segment`, `directive`, `lower-gate`, `gate-negative`, `shadow-safety`, or `g2-readiness`) | `segment`: CRLF/BOM normalization + 1-based line numbers; `directive`: declarative `<!-- reflex:... -->` parsing, fail-closed errors & upgrade diagnostics; `lower-gate` / `gate-negative`: R1–R5 lowering (`state: shadow`, `body-tokens`, thin pointer, `when: flow:`, comma-AND, `ttl:`, `fail:`, `start: parent`/`when: sub`) and gate rejections (uncited literal, machine path, secret, `cc-skill-lint`, budget overflow, dangling flow ref); `shadow-safety`: two-pass shadow non-interference and active-simulated false-block audit; `g2-readiness`: `schema: 1` compat and `schema: 2` multi-flow/`block`/`ask`/pointer checks |
| `providers.jsonl` | one `HostProvider` / `FlowRunSnapshot.ext` contract scenario (`omp` adapter replay, `hook-antigravity` hook-engine replay, or `snapshot-restore`) | `getClaim` for `key:` flows (including process-per-hook keyed start binding persistence), `exemptTool` sync exemptions & fail-closed throws, `beforeBlock` active-block-only gating, allow without spend, fail-closed deny/throw/timeout + mid-flight currency guard, bounded fail-open `enrichRefusal` preserving `\n— reflex <scope>/<id>`, `observeExternalFlow` generic projection (`released`, `externalOwned`, stale discard, terminal `done`, and `ctx.stdout === undefined` on omitted-stdout hosts), `onSignal`/`onRestore`/`onReset` branch & journal persistence, and `FlowRunSnapshot.ext` backward-compatible legacy `ledger*` restore (singleton, Director stack, malformed fields) |
| `grammar-v11.jsonl` | one Grammar v1.1 case (`reflex`, `flow`, or `flow-session`) | `unless:` negation on rules & flow `act:`/`read:` steps, argv-aware `cmd "..."` (env/`cd`/wrappers, `git -C`/`-c`, `|` alternation, quotes/comments/subshells, unclosed-quote fail-closed, cross-segment `unless: cmd`), `path_glob:` (`*`, `**`, `?`, Windows `\`, OMP `paths`, 20k deep path), `args.<dotpath>~<regex>` (nested lookup, scalar coercion, array/non-object/prototype safety, `INPUT_CAP`), and bounded ReDoS validator positive/negative cases across `match:`, `unless:`, `args.`, `when: remote~`, and flow matchers |
| `kinds-and-params.jsonl` | one T2.2 case (`when-parse`, `when-eval`, `bind`, `profile`, `param-check`, or `param-session`) | `when:` `kind:`/`model~`/`env:` parsing (cap 300, ReDoS, never `"unparsable when clause"`) and pure signal evaluation; `reflex-bind: kind=` parsing and fail-closed invariants; `profiles.json` loading, trust gating, user/project merge, and malformed/bad-root rejection; parameterized `run: scope/id(k=v)` static `E1`–`E7` verification (`params:`, depth cap 2, `E6` cycle, post-substitution ReDoS) and runtime execution |
| `pack-manifests.jsonl` | one T2.3 case (`manifest-parse` or `manifest-load`) | `pack.json` strict schema parsing (BOM/CRLF tolerant, duplicate/prototype/unknown key rejection, SemVer 2.0.0, `@<range>` and `@<sourceRef>` dependencies) and loader dependency validation (`reflexMin`, missing dep, version mismatch, unversioned dep, self-dep, cycle, invalid pack isolation, raw `.md` `packFiles` preservation, backward compatibility without `pack.json`) |
| `codex.jsonl` | one OpenAI Codex CLI hook lifecycle scenario (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`) | `runCodexHook` exit code (`0` vs `2`), `stdout` JSON (`hookSpecificOutput` / `systemMessage`), `stderr` blocking reason + provenance, tool aliasing (`shell`/`exec_command`→`bash`, `apply_patch`→`edit`, `cmd`/`command`), fail-closed `ask`, edit result stripping, no-`PostToolBatch` flow execution, deferred notices across exit-`2` blocks, unknown/malformed resilience, pause suppression, and `once: session` persistence |
| `antigravity.jsonl` | one Antigravity CLI hook lifecycle scenario (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`) | `runAntigravityHook` exit `0` JSON contracts (`injectSteps` with `systemMessage`/`ephemeralMessage`/`errorMessage` + `terminationBehavior: "terminate"`, `PreToolUse` `deny`/`ask`, `Stop` `continue`), camelCase protojson fields (`conversationId`, `workspacePaths`, `modelName`, `toolCall`, `stepIdx`, `lastUserInput`, `lastAssistantMessage`, `continuationActive`/`stopHookActive`), tool aliases (`run_command`, `read_file`/`view_file`, `write_file`/`write_to_file`, `edit_file`/`replace_file_content`, etc.), omitted `PostToolUse` stdout + `rejected`/`error` handling, deferred tool/flow injects flushed on `PostInvocation`/`PreInvocation`, subagent isolation, pause suppression, and malformed resilience |
| `hermes.jsonl` | one Hermes Agent plugin lifecycle scenario (`on_session_start`, `pre_llm_call`, `pre_tool_call`, `post_tool_call`, `post_llm_call`, `on_session_end`) | `runHermesHook` exit `0` JSON (`{ context }` on `pre_llm_call`, `{ action: "block", message }` on `pre_tool_call`, observer-only `{}`/`null` on `on_session_start`/`post_tool_call`/`post_llm_call`/`on_session_end`), tool aliases (`terminal`, `read_file`, `write_file`, `patch`, `search_files`, `delegate_task`), fail-closed `ask` -> block, `noticesOnPromptOnly` deferral across `on_session_start`, deferred tool/flow injects flushed on `pre_llm_call`, `post_llm_call` `stopTiming: "none"`, `once: session`, pause suppression, and malformed resilience |
| `openclaw.jsonl` | one OpenClaw in-process plugin hook scenario (`session_start`, `before_prompt_build`, `before_tool_call`, `after_tool_call`, `agent_end`, `session_end`) | `runOpenClawHook` return envelopes (`{ prependContext }` on `before_prompt_build`, `{ block: true, blockReason }` on `before_tool_call`, observer-only `undefined` on `session_start`/`after_tool_call`/`agent_end`/`session_end`), `sessionKey`/`workspaceDir` normalization, tool aliases (`exec`, `read`, `write`, `edit`, `apply_patch`, `grep`, `find`, `glob`), fail-closed `ask` -> block, deferred tool/flow injects flushed on `before_prompt_build`, explicit subagent gating (ignoring main `ctx.agentId`), `agent_end` `stopTiming: "none"`, pause suppression, and malformed resilience |

Inventory rows in `flow-check.jsonl` may instead provide `files`, a mapping from
fixture filenames to `{content}` or `{from, replace}` entries using the flow
session schema below. Optional `root` selects an exact flow key; otherwise the
first supplied flow key is checked. The driver structurally parses the complete
inventory with production `inspectFlow`, then runs `checkFlowInventory` for child
resolution and stack checking. Existing single-file rows remain unchanged.

## Pending corpora

`conformance/pending/` holds cases written ahead of their implementation. No driver replays them, and the registration guards cover top-level `*.jsonl` only; the LF guard still applies. A pending file moves to `conformance/` and gets its driver in the change that implements it. None at present.

## Flow session driver

Files under `files` are written into an empty Reflex home (`packs/<p>/x.md` = pack scope, `x.md` = user scope). An entry is `{content}` or `{from: "<path under conformance/>", replace: [[old, new], …]}` (first-occurrence string replace). `config` overrides `DEFAULT_CONFIG`. The project root is an empty directory; nothing is trusted; pause is off. A session tool-call counter starts at 0.
`loadErrors` (sorted file basenames, the harness `errors` convention) declares files the loader must reject before the session runs — duplicate flow identity, where two loadable flows share one (scope, id) and only the lexically first path survives; `loadErrorMessages` pins each rejection's exact message (the duplicate diagnostic names the id and the rejected home-relative path). The steps then assert the survivor alone. Each `prompt` step is also a turn boundary: a fact-producing call admitted in an earlier turn and never given a result is released there, so an abandoned producer cannot wedge the current turn's producers.

Per step, by `signal.event`:

1. `prompt`: `start("prompt", fields)`; `text` = steps named in `stepText()`.
2. `tool`: counter += 1; `start("tool", fields)`; `block` = `guardTool(fields, call)`; when not blocked, `text` = steps in `stepText()`.
3. `result`: `start("result", fields)`; `result(call, fields.text, isError)`; `text` = steps in `stepText()`, or none while `inFlight()` (another admitted call has not resulted: one step per batch, SPEC §13.6). The Claude Code driver instead fires `PostToolBatch` after a result that leaves no call in flight and counts its step text as the result's. A non-error result of an admitted act first applies its admission step's first matching `ok:` line (no `from:` needed).
4. `stop`: `stop` = `stop()`.
5. `turn`: `turn()` (host turn boundary; releases earlier-turn producer bindings). No `text`.
6. `restore`: rebuild from captured custom entries through `restore()` and sync the current inventory. Claude Code uses a fresh `SessionStart` hook. No instruction is requested.
7. `reload`: apply optional `signal.edit` file replacements (`null` removes a fixture), reload through the production loader and sync. Claude Code performs the same load in a fresh `SessionStart` hook. No instruction is requested.
8. `async-result`: `asyncResult(jobs)` with ordered normalized `{job, text, state}` entries (`running`, `completed`, `failed`, `cancelled`; optional `incomplete: true`). Never calls `start("result", …)`. Deliver at most one settled instruction after the entire batch, and none while foreground calls remain in flight. This normalized runtime corpus is separate from the real-host decoder fixtures; Claude Code does not support background completion intake.

`result` additionally passes optional `signal.phase` (`running` or `final`, default final) and `signal.job` (`{id, state}`). A running result settles its foreground batch slot without assignments; acknowledged pending jobs survive turns. Optional row-level `runIds` supplies deterministic generations in creation order; exhaustion fails the replay.

`expect.facts` is the ordered array of assignment objects from this signal's `facts` evidence rows. `expect.reject` is the ordered array of exact rejection reasons. `expect.pending` is the sorted job-id list from the latest persisted flow snapshots, including inactive runs only if the runtime actually retained them. These assertions never feed assignments or bindings into the runtime. Empty arrays explicitly pin zero evidence/pending jobs. The R1 rows cover running/final intake, duplicate and cross-generation completion, late admission routing, source ownership and atomic trailing markers, and both pending-cap boundaries.

Every step also records the `divergence` log rows the runtime emitted during it; `expect.divergence` (optional) is the exact ordered list of `"<step>|<reason>|<call>"` strings (`-` for an absent field). A row may set `paused: true` (the runtime's `paused()` returns true for the whole session). A shadow flow whose `from:` call collides with an in-flight producer emits `divergence` with reason `fact-producing call in flight` and returns no block; an active flow still blocks, and a paused active flow gets no such row.

`block`/`stop` compare the attribution after `— reflex ` (`null` = allowed). `reason` compares a tool block's text before that attribution. `text` compares the sorted step names from `Flow <id>, step "<name>"` lines; `bodies` maps each delivered step name to its delivered text (full body, or its `recap:` on a repeat visit). Keys absent from `expect` are not asserted.

### Lifecycle replay

`replay: true` routes the OMP row through the real extension factory (including
ordinary rule delivery), and Claude Code through `runHook` for every signal.
After **every** step, a separate read-only binding reduces the selected journal
under the same loaded files, deterministic clock and generation source. The
driver compares all serialized flow fields (including fact timestamps/call
baselines, generations, recap visits, brakes and error/sequence fields), all
session spends, tool-call count, ordered session tool lines and pause state.
Partial `expect.state` assertions supplement, never replace, this comparison.
An OMP replay `result` carries the input of the `tool` step with the same `call`,
as OMP's `tool_result` does, so ledger-CLI receipt rows exercise the adapter's
confirmed-claim parsing that `key:` flows read (SPEC §13.5). Keyed rows use
`hosts: ["omp"]`: Claude Code provides no session claim, so its keyed flows never start.
Failure output identifies the row, step and selected prefix.

`hosts` defaults to `["omp", "claude-code"]`; unknown or duplicate names and an
empty list are errors. Each declared host registers and counts its own executed
rows. Branch-local pause assertions use `hosts: ["omp"]`; Claude Code's pause is
still global, not journal state. Optional `actors` (`{ [name]: { sub?, id?, parentId?, task? } }`) and per-step `signal.actor` run isolated multi-actor sessions (main vs subagent, OMP `session_init.task` inheritance, and CC `<session>:<agent_id>` journals).

A step's optional unique `label` names its journal prefix after the step; `root`
names the initial empty prefix. Missing, forward or duplicate labels fail the
fixture. Lifecycle signals omit `fields`:

| Signal | Operation |
|---|---|
| `{"event":"branch","before":"label"}` | Drop that labelled step's entries and successors; emit OMP branch navigation. |
| `{"event":"fork","after":"label"}` | Copy through the labelled step into a new session identity, leaving the parent prefix intact. |
| `{"event":"compact"}` | OMP emits before/completion notifications and shrinks only fake model context; selected journal ancestors remain. Claude Code retains its journal and invokes `SessionStart`. |
| `{"event":"pause"}` | OMP invokes `/reflex pause`, checking its persisted pause entry; Claude Code creates its fixture global pause file with environment pause disabled. |
| `{"event":"resume"}` | Invoke the resume command or remove the Claude Code global pause file, without resetting durable flow or allowance state. |

`expect.state` accepts `spent` (sorted home-relative rule paths, or legacy
hashes), `toolCalls`, `sessionTools`, `paused`, and `flows` keyed by `scope/id`,
whose readable values are `{active, step, facts}`. Ordinary tool attempts,
including blocked calls, add representative assistant `toolCall` entries to the
OMP selected journal. The pure flow runner also collects persisted custom
entries rather than silently discarding them.

Claude Code branch/fork signals select/copy fixture journals; they do not claim
an upstream branch hook. Its read-only replay does not send messages, write
evidence or modify the selected journal.

Director rows additionally assert the latest persisted root snapshot: `disposition`
is its settled decision, `stack` is the ordered frame-key path, and `yieldOwner`
is the exact routing record or `null`. The drivers capture immutable `persist`
output, check that the outer root `key`/`run` equals `stack.frames[0]`, and never
assemble state from separate child snapshots. `root` selects the observed root
when a row activates independent roots.

`flowstuck` is the ordered list emitted during that signal only. Each expected
record matches the named fields, with exact list length; omitted optional fields
(such as an error hash) remain unconstrained. An empty list proves no delivered
machine failure. `forceStage` and `forceAttempts` inspect persisted escalation;
`nativeRequests` is the cumulative list delivered through the runtime test seam.
The optional `nativeToolChoice` supplies that seam's capability result. The one
`named` row runs only through the shared runtime driver: neither shipped adapter
offers free named-tool delivery. Both hosts replay the unknown/unsupported,
inject/block/Fail path without calling a provider or changing permissions.

`test/omp/director.test.ts` exercises actual adapter stop/tool output, selected
branch restoration, root-copy rejection, pause/resume, child reload/removal and
owner status. `test/claude-code/director.test.ts` starts a fresh CLI process for
each hook, checks journal-lock release and atomic root/leaf state, and verifies
the existing permission and Stop response shapes. Claude Code `status` reads
current-project session journals through the shared restore seam without
mutating them, including visible yield owner and saved force stage.

## Director shadow rollout

The opt-in pair `flows/director-shadow.md` and `flows/review-shadow-child.md`
starts in shadow and covers all three terminal outcomes. Copy both, preserving
their filenames, directly into the same Reflex home to retain their exact
`user/…` identities; a pack or project installation must update `run:` to the
matching exact scope. Neither file is installed or promoted automatically.
The fixture's `tool review` command and done/wait/user output are replay inputs,
not a command Reflex executes. Bind the same small interface to the existing
workflow's real review producer before a live trial.

1. Check the complete two-file inventory, not the root alone. Replay the
   `director-three-outcome-*` cases on both hosts, plus the adapter/hook tests.
2. Keep both files shadow during the live comparison. Compare the full frame
   path, child return, visible root yield owner, hypothetical refusal/conflict
   and brake evidence against the existing workflow. Shadow must deliver no
   tool/stop refusal or `flowstuck` needs_owner record.
3. Promote one pack explicitly only after clean replay and a reviewed live
   shadow trace. Remove shadow from both definitions together; a shadow child
   makes the entire stack observational. A wait/user owner is a routing label,
   not a scheduler, wake request or permission grant.
4. Roll back with the previous flow files and runtime pin. Changed/removed
   hashes discard the entire stack; never downgrade a live stack to a legacy
   parent or reconstruct children from another branch. A shared runtime-pin
   bump is separate from this rollout.

## Harness driver

`files` uses `root/` and `home/` prefixes under a temporary directory.
Project trust is off unless `trustProject` is set. Replay scenarios assert
failure-only, lane-less learned-result delivery, session allowances and holdout;
the holdout fixture selects a deterministic session at a valid share
of `0.5`, without changing the production clamp: `sessionArm` `control` is the first
session whose `sha256(session NUL hash)` fraction falls under the share, `treated`
the first at or over it; the hash is the first harness rule's, or the rule named by
`holdoutRule` (`scope/id`). `learnedInRepo` makes the project learned directory
`root/.reflex/learned` (SPEC §7) instead of `home/learned/<key>`; with `trustProject`
it holds project-scope learned rules. A signal's `expect.blocked` (optional) is the
delivered block — `[]` when none. A held-out or shadow learned project `on: stop`
block is never delivered; a hand-written `root/.reflex` stop block is never withheld.
Harness-scope rules stay lane-less learned `once: session` injects: harness stop
blocks are rejected at load (SPEC §7.1). A replay signal may carry `edit`
(file → first-occurrence replace pairs, or a full-content string that may add a
file): applied before the signal, then rules reload — pinning that a mid-session
content edit re-hashes a rule without re-arming its once:session allowance (#116).
The OMP adapter regressions also rebuild the runtime from persisted session
entries and verify that edited rules remain spent. `session-once.jsonl` pins path-key
precedence over content hash across restart; legacy-entry fixtures retain hash-only
compatibility. Fixture edits preserve raw UTF-8 bytes across platforms.

Lifecycle episodes are written to distinct project logs. Deliberately reused
session and invocation IDs must remain separate after pooling. Applying the
pooled verdict deletes the shared harness file and writes an ordinary tombstone
into the invoking log; another project's review must honor it. No test uses the
real Reflex home.

Pool rows drive the incremental verdict reader the runtime uses for delivery-time harness
eligibility: `logs` seed `home/log/*.jsonl` (objects serialize as one JSON row per line,
strings append verbatim), then each step may `append`, `write` (replace), `truncate` (extend
or cut to a byte size, simulating growth and torn tails) or `remove` logs before one pooled
read through a single shared cursor. Each step asserts sorted `identities` (when present) and
`errors`; `bytes` pins read economics — a number, or `"appended"` for exactly the bytes that
step appended. Delivery is uncapped by log size: no step may expect a size error, only
corruption-class ones (`invalid log row`, `log line exceeds … bytes`).

### hosts.jsonl

Host rulebook compiler and resolver cases across all 7 built-in hosts (`omp`, `pi`, `claude-code`, `codex`, `antigravity`, `hermes`, `openclaw`): `id`, optional `rules` (otherwise the bundled `data/hosts.json` source), and either `query: {host, version?}` plus partial `expect` capabilities (including `antigravity-contract`, `hermes-contract`, and `openclaw-contract`), or `error` (`HOST_KEY`, `HOST_VALUE`, `HOST_RANGE`, `HOST_AMBIGUOUS`). Injected evidence is synthetic. The counted driver is `test/conformance.test.ts`.
