# Host rulebook and replay conformance (design)

Status 2026-11-12: proposed contracts, not implemented. R5 implements P1-6 in one
PR; R7 implements P2-8a in a second PR. SPEC remains authoritative until each
implementation lands. Baseline: Reflex `383d202`, supplied by the program context.
Scope: OMP and Claude Code only; Hermes was removed in #193.

Program: owner ruling 2026-11-12. No changes to packs,
Director semantics, background-result fact intake, or orchestrator implementation here.

## Evidence and constraints

- SPEC §13.9 describes immediate main-agent stop enforcement on both hosts;
  §14.5 records Claude Code's eight-consecutive-continuation cap and
  `stop_hook_active`. The cap is a host limit, not Reflex's `maxStopBlocks` brake
  (#211), and must never be used to reset that brake.
- `src/claude-code/tools.ts` owns `CLAUDE_CODE_TOOL_ALIASES` and result-shape
  translation. `src/omp/tool-output.ts` strips only metadata-corroborated Bash
  suffixes for flow fact intake; raw logs and ordinary matching remain unchanged.
- `src/omp/session.ts:restoreSpent` reads one selected branch, restores path-key
  spends and flow snapshots, and counts assistant `toolCall` blocks.
  `src/omp/index.ts` handles start/switch/branch/tree, but no compaction events.
  Pause is currently only `SessionState.paused` (`src/omp/state.ts`).
- SPEC §14.1 and `src/claude-code/hook.ts` rebuild Claude Code state from its
  journal on **every hook**, not just session start. SPEC §14.7's pause file is
  global to all Claude Code sessions, with `REFLEX_PAUSED` as a process override.
- `test/omp/flow.test.ts` already pins branch fact rollback, one-read restoration,
  fresh-binding restoration and per-run brakes. `test/omp/model.test.ts` currently
  resets pause on factory rebuild; R7 must change that expectation.
- `conformance/README.md` and `test/conformance.test.ts` require every top-level
  corpus to have an executing, counted driver. Pending examples are not coverage.
- Readable host references: `omp://extensions.md` (session lifecycle and prompt
  lifecycle) and `omp://session.md` (tree/leaf semantics, compaction, custom entries).
  OMP compaction changes model context, not the selected journal's historical
  entries. `session_before_compact` can return `{cancel?: boolean, compaction?:
  CompactionResult}`; `session_compact` is the completion notification. Branch
  reason `branch` drops the target user message; reason `fork` retains the target
  entry. No undocumented compaction event payload is assumed below.

## R5 — host rulebook (P1-6)

### Contract and data

Add **one authored data file**, `data/hosts.json`. JSON uses `JSON.parse`, survives
export without a Markdown parser, and can be consumed without TypeScript. There
are no runtime dependencies or expressions in the file. It is bundled with the
runtime, never loaded from a project's rule directory.

The root is `{schemaVersion: 1, rules: HostRule[]}`. A rule has exactly `host`,
`range`, `capabilities`, and `evidence`. `host` is `omp` or `claude-code`.
`range` is `"*"` or `{min: "M.m.p", max?: "M.m.p"}`: inclusive lower bound,
exclusive upper bound; absent `max` means unbounded. Components are nonnegative
safe integers without leading zeroes. No prerelease, build suffix, caret, tilde,
union or coercion syntax. `min >= max` is invalid. This small range grammar is
intentional: do not introduce a semver dependency.

`capabilities` is a nonempty partial map of the keys below. Each value may also be
`"unknown"`. Missing keys are unresolved, not false. `evidence` is a nonempty list
of source paths, SPEC sections, PR numbers or source SHAs; it is provenance, not an
executable condition. Evidence must state whether a range is a tested host range
or a version-independent adapter contract. Do not invent release ranges from a
single observation.

| Key | Known value syntax and meaning |
|---|---|
| `toolAliases` | Object of exact, case-sensitive host name → canonical tool name. `{}` explicitly means identity translation; unknown also passes names through but does not claim a verified identity mapping. Own keys only; `toString` and `__proto__` never alias through object inheritance. |
| `errorFlags` | `"omp-is-error"`: only `event.isError === true` is a failed result; false/absent is the adapter's existing nonfailure path. `"claude-code-hook"`: `PostToolUseFailure` is failure, `PostToolUse` is nonfailure. Never infer failure from words in output. |
| `stopTiming` | `"main-final"`: evaluate every main-agent final response, before completion; subagent stops excluded. `"none"` is verified absence, not an unknown host. |
| `promptVeto` | `"omp-ingress"`: external `input` may return `handled: true`; queued/programmatic dispatch has no retroactive veto. `"claude-code-submit"`: `UserPromptSubmit` may return `decision: "block"`. `"none"` is verified absence. |
| `backgroundResults` | `"omp-async-message"`: completion arrives as a custom message, not an ordinary `tool_result`; this says nothing about its payload. `"tool-result"` requires a verified correlated ordinary result. `"none"` is verified absence. |
| `nativeToolChoice` | `"named"` only when the adapter can force one named tool on the next model request, or `"none"` for verified absence. Merely setting active tools is not named tool choice. |
| `continuationCaps` | `{advisory: N | "unknown", refusal: N | "unknown"}`; positive safe integers, consecutive host continuations, not Reflex allowance spends. A refusal limit and an advisory limit are separate. |
| `transcriptUsage` | `"omp-branch"`: assistant-message usage is readable from session entries; `"claude-code-transcript-path"`: usage may be read offline from `transcript_path`. Neither means a usage value is available on every event. `"none"` means verified absence. |
| `compactionEvents` | `"omp-session-events"`: before/completion notifications exist; `"none"` means verified absence. This reports the host surface, not whether Reflex has registered its handlers. |
| `flowResultNormalization` | `"omp-bash-metadata-v1"` enables the existing corroborated suffix normalizer; `"none"` leaves raw text unchanged. Needed to remove the existing hard-coded host quirk without putting parsing functions into data. |

`flowResultNormalization` is the only capability beyond the requested inventory;
its implementation stays in `src/omp/tool-output.ts`, with its existing metadata,
overlap, exit-status and timeout checks. Do not move suffix removal into the
shared matcher or weaken corroboration because the profile says OMP.

Initial entries preserve documented adapter behavior. Use `"*"` only for the
version-independent supported-adapter contracts stated in SPEC and the source
above. Start OMP with its identity aliases, strict error mode, main-final stops,
ingress-only veto, async-message delivery, branch usage, session compaction
events, and metadata normalizer. Its advisory cap is 8 per `omp://extensions.md`;
its refusal cap remains `"unknown"` (explicit refusals do not consume that advisory
allowance). Start Claude Code with the eight existing aliases, hook error mode,
main-final stops, submit veto, transcript-path usage, no OMP normalizer, and
`{advisory: 8, refusal: 8}` per SPEC §14.5. Claude Code background-result delivery
and compaction notifications remain `"unknown"` until evidenced.

**Both hosts' native tool choice is `"unknown"`**, per program context, not
`"none"`. OMP's async completion payload is [UNVERIFIED]; R5 must not invent a
binding or advertise working background fact intake. Version-specific host
observations belong in bounded ranges only after their endpoints are evidenced.

Example authored rule (adapter-contract baseline, not a claim about every
upstream release):

```json
{"host":"claude-code","range":"*","capabilities":{"toolAliases":{"Bash":"bash","Read":"read","Write":"write","Edit":"edit","MultiEdit":"edit","NotebookEdit":"edit","Grep":"grep","Glob":"find"},"errorFlags":"claude-code-hook","stopTiming":"main-final","promptVeto":"claude-code-submit","continuationCaps":{"advisory":8,"refusal":8},"nativeToolChoice":"unknown","transcriptUsage":"claude-code-transcript-path"},"evidence":["docs/SPEC.md §14.2–§14.5","src/claude-code/tools.ts","383d202"]}
```

### Compiler, resolution and interface

`src/core/hosts.ts` is the seam for both adapters and the exporter:

```ts
compileHosts(input: unknown): HostRulebook; // validates, throws a descriptive error
resolveHost(book: HostRulebook, host: string, version?: string): HostCapabilities;
```

`HostCapabilities` always has every capability key. Resolution is per key:

1. Consider rules for the exact host. For a valid numeric version, include its
   matching intervals and `"*"`. Missing/malformed versions match `"*"` only.
2. A strict subinterval is more specific than its containing interval; every
   numeric interval is more specific than `"*"`.
3. Two matching rules assigning the same key at equal specificity are an error,
   **even if values agree**. Overlapping incomparable intervals for that key are
   also an error. Validate these conflicts at compile time, even when another
   narrower rule would mask the overlap at today's version. Different keys may
   share a host/range. File order is never a tie-breaker.
4. The most specific assignment wins as a whole value: alias maps and cap objects
   do not merge. Explicit `"unknown"` may mask an older known rule.
5. No assignment, unknown host, or no matching range yields `"unknown"`, never
   false, zero, `{}` or `"none"`.

Reject unknown root/rule/range/capability/cap-object keys, invalid enums, negative
or fractional caps, wrong alias value types, and malformed ranges. Alias names
are arbitrary nonempty own string keys, not capability names. Parse with ordinary
`JSON.parse`; do not build a second JSON parser. Ambiguity between rule records
is checked after parsing. Compile failure fails CI/export;
in a host handler it is caught once, reports a diagnostic, and yields an all-
unknown profile rather than throwing into the host. No second default table.

Version input is the launcher-supplied `REFLEX_HOST_VERSION`, when present.
Missing or invalid input stays unknown; do not shell out, infer it from a model
name or use the Reflex revision as the host version. Pin this input in tests.
This PR defines no new host-version-discovery protocol.

### `src/types.ts`, SPEC and diagnostics

Add `HostName`, `HostRange`, `HostCapabilities`, `HostRule`, `HostRulebook`, and the
compiled-artifact type to `src/types.ts`; the closed value unions in the table
are the contract. The compiler returns immutable normalized data, not functions.
Add optional `hostVersion?: string` and `hostRulebook?: string` to the existing
`LogRow` session member; `hostRulebook` is the full lowercase SHA-256 described
below. Set existing `host` explicitly for new OMP session rows too. Omit invalid
or absent `hostVersion`. No new evidence row kind and no `dev.reflex.flow` fields.

Extend SPEC §13.9 with resolution/unknown semantics and the host capability
inventory; reference it from §14.2–§14.5 rather than maintain competing tables.
Update §9 session-row fields and §14.1's host diagnostics. Unknown capabilities
must display as unknown in status; callers test known values explicitly, never
truthiness. Existing observed `result.error` remains a boolean, not capability
telemetry. On unknown error semantics, ordinary raw-result logging continues,
but no success-derived FACT/`ok:` mutation is authorized solely by absent flags.
Likewise unknown native choice never attempts escalation to a nonexistent host
API. Unknown prompt/stop support never fabricates a delivery receipt.

### Migration and orchestrator artifact

In the R5 PR:

- Remove `CLAUDE_CODE_TOOL_ALIASES`; `toolName` reads resolved `toolAliases` with
  own-key/Map lookup. Migrate every import of the deleted constant and pin all
  eight aliases plus pass-through names in tests. Leave result text extraction
  (`stdout` versus `stderr`, write/edit privacy) executable adapter code.
- Route OMP/Claude Code failure classification and capability-dependent
  prompt/stop decisions through the resolved profile. Preserve the OMP ingress
  versus dispatch distinction and Claude Code `stop_hook_active` logic; the
  rulebook describes them, it is not a hook interpreter.
- Gate the existing OMP suffix normalizer on `flowResultNormalization`; retain
  all of its corroboration tests. Select usage, async and compaction surfaces
  from capabilities where used; R5 does not implement R1 or R7.
- Delete migrated host-name conditionals/defaults, not aliases kept as a shim.
  Assertions about actual event payloads remain in each adapter.

Add `scripts/hosts.ts`: `pnpm exec bun scripts/hosts.ts --out dist/hosts.json`
strictly parses/compiles the authored file and writes a deterministic JSON
artifact. Wire it into existing build/check scripts. The artifact is derived,
not a second authored rulebook, and must accompany published runtime bundles.
Its shape is:

```ts
{
  schemaVersion: 1;
  rulebookHash: string;
  hosts: Array<{
    host: HostName;
    unknownVersion: HostCapabilities;
    ranges: Array<{ min: string; max?: string; capabilities: HostCapabilities }>;
  }>;
}
```

Compile intervals into sorted disjoint segments covering `0.0.0` upward,
including all-unknown gaps. `unknownVersion` resolves only `"*"` rules. Coalesce
adjacent equal profiles. Sort hosts and object keys lexically; preserve array
order except normalized rules, which sort by host/range/key. Hash canonical UTF-8
JSON of the validated normalized source (including evidence), no timestamp or
machine path. Emit canonical artifact JSON plus one LF. The orchestrator needs only exact
host lookup and a numeric interval search; it must not duplicate precedence or
translate unknown to false. Unknown artifact schema/hash mismatch fails consumer
validation; no download or hub dependency in the Reflex runtime.

### Conformance, tests and acceptance

Add `conformance/hosts.jsonl`; register and count it in
`test/conformance.test.ts:CORPORA`, and document its schema in the README.
A row has `id`, optional `rules` (absent = shipped source), and either
`query` + `expect` (partial capability assertions) or `error` (stable compiler
error code). Injected rules use the same shape; fixture evidence is explicitly
synthetic. Concrete initial rows:

```jsonl
{"id":"cc-existing-aliases-and-cap","query":{"host":"claude-code"},"expect":{"toolAliases":{"Bash":"bash","Read":"read","Write":"write","Edit":"edit","MultiEdit":"edit","NotebookEdit":"edit","Grep":"grep","Glob":"find"},"continuationCaps":{"advisory":8,"refusal":8},"nativeToolChoice":"unknown"}}
{"id":"unknown-host-is-not-disabled","query":{"host":"other","version":"1.2.3"},"expect":{"promptVeto":"unknown","stopTiming":"unknown","nativeToolChoice":"unknown"}}
{"id":"no-range-match","rules":[{"host":"omp","range":{"min":"1.0.0","max":"2.0.0"},"capabilities":{"promptVeto":"none"},"evidence":["synthetic fixture"]}],"query":{"host":"omp","version":"2.0.0"},"expect":{"promptVeto":"unknown"}}
{"id":"narrow-explicit-unknown-wins","rules":[{"host":"omp","range":"*","capabilities":{"nativeToolChoice":"none"},"evidence":["synthetic fixture"]},{"host":"omp","range":{"min":"1.0.0","max":"2.0.0"},"capabilities":{"nativeToolChoice":"unknown"},"evidence":["synthetic fixture"]}],"query":{"host":"omp","version":"1.5.0"},"expect":{"nativeToolChoice":"unknown"}}
{"id":"unknown-key-fails","rules":[{"host":"omp","range":"*","capabilities":{"promptVetoo":"none"},"evidence":["synthetic fixture"]}],"error":"HOST_KEY"}
{"id":"equal-rules-fail-even-if-equal","rules":[{"host":"omp","range":"*","capabilities":{"promptVeto":"none"},"evidence":["synthetic fixture"]},{"host":"omp","range":"*","capabilities":{"promptVeto":"none"},"evidence":["synthetic fixture"]}],"error":"HOST_AMBIGUOUS"}
```

Compiler error codes are `HOST_KEY`, `HOST_VALUE`, `HOST_RANGE`,
`HOST_AMBIGUOUS`. Also add rows for inclusive minimum/exclusive maximum,
unbounded ranges, unknown/malformed version, disjoint and nested intervals,
incomparable overlaps, per-key rather than per-rule precedence, and independent
hosts.

Adapter tests must pin `PowerShell`, MCP and inherited-key pass-through; true
versus absent/false error flags; OMP ingress veto versus nonvetoable dispatch;
Claude Code active-stop suppression; separate advisory/refusal caps; and exact
existing suffix behavior. Artifact tests resolve every segment endpoint and one
interior point against `resolveHost`, compare repeated exports byte-for-byte,
and verify the digest and all-unknown gaps. Orchestrator consumption is accepted by a
JSON-only fixture test, not by adding an orchestrator runtime dependency here.

Rollout: land corpus, compiler, both adapter migrations, SPEC/types and export
in one PR; no behavior pack changes. Acceptance is unchanged existing host
behavior on documented profiles, explicit unknown on misses, compile rejection
of every malformed/ambiguous fixture, matching artifact resolution and existing
zero-runtime-dependency guards. The orchestrator runs `pnpm check` and the actual
export command after implementation. Fleet adoption requires a later Reflex
pin bump; the deployed pin `5de902d` is not evidence that R5 is live.

## R7 — branch, fork, compaction and pause replay (P2-8a)

### State invariant and journal authority

After each successful lifecycle signal, the **durable projection** of the live
binding must equal a fresh rebuild from exactly the selected branch's journal,
under the same loaded files, config and clock. Compare:

- every flow run's persisted state: key/hash, activation, generation, facts with
  original `ts`/`calls`, `injected`, `seen`, `stuck`, `blocks`, `braked`, `err`, and
  legacy `seq` when present;
- `once: session` path-key spends (and legacy hash-only spends);
- admitted session tool-call count and ordered `session_tools` lines;
- branch pause state.

This is not replay of the evidence log. Flow state comes only from
`dev.reflex.flow` snapshots, and brakes from each run's snapshot, never by counting
`dev.reflex.flowstop` audit entries. Last valid snapshot per flow key wins;
loaded-file reconciliation still discards changed/vanished flows once. Preserve
unknown additive snapshot fields when passing snapshots through; R7 neither
requires Directors nor changes their additive contract.

The invariant covers successful readable journals. A host persistence failure
cannot be turned into a claim of crash durability. Continue the existing
never-throw host policy, retain live safety state on failed reads, and diagnose
observable persistence errors. Never substitute another branch or an empty
history because a read failed. One lifecycle restoration reads `getBranch()`
**once**, then feeds that same array to all reducers.

Ephemeral state is explicitly separate: prepared prompt deliveries, ingress
consent/retry caches, shell overlap tracking, in-flight producer bindings,
`once: turn` inject spends and stop-inject allowance are not part of the durable
projection. Navigation/restart starts a fresh host turn epoch and clears them,
as current restart semantics do. **Compaction is not a turn boundary**: on the
live binding it must preserve turn spends, admitted-call bindings and overlap
tracking. A fresh process still uses the existing restart turn-epoch semantics;
R7 does not promise persistence of half-delivered prompts or mid-execution calls.
An eventual background-result binding contract belongs to R1, not this PR.

### Persistence and OMP handlers

Add `dev.reflex.pause` with data `{version: 1, paused: boolean}`. Write a session
custom entry, not a custom message sent to the model. `/reflex pause` appends
`true`; `/reflex resume` appends `false`; repeated requests at the current value
are idempotent. Last valid entry on the selected branch wins; absent means false.
Invalid data is ignored without overriding the last valid entry. Rewinding before
a pause removes it; forking after it inherits it. A different session's empty
branch starts unpaused, regardless of the previous binding's state.

Persist before acknowledging the command, then clear prepared delivery/retry
state on a successful flip. If append throws, a requested pause still takes
effect live and reports that it was not persisted; a requested resume stays
paused and reports failure. Do not report durable success from `appendEntry`'s
lack of a disk-flush receipt: OMP's documented in-memory/lazy persistence rules
still apply. No new global OMP pause file or cross-session broadcast.

Across both hosts, paused means **no delivery, but logging and fact/step
advancement continue** (SPEC §13.6). Resume does not reset flow facts, run brakes,
spent allowances or tool counts, and does not retroactively deliver missed
injections. This matches Claude Code's bypass semantics, not its global scope.
Keep Claude Code's global file and environment override unchanged; never copy a
local OMP pause entry into that file or let branch replay clear an environment
pause. In shared pause/resume corpus cases the Claude Code driver toggles its
fixture file, with environment override off.

Refactor `SessionRuntime.restoreSpent` into one branch reader plus one durable
reducer and a separate navigation transient reset. Start/switch/branch/tree use
both. Register in `src/omp/index.ts`:

| Event | Required action |
|---|---|
| `session_before_compact` | Capture the current selected branch once and its durable projection for diagnostics/tests. Do not call the navigation reset, spend an allowance, inject context, replace the summary, or cancel compaction. Return `undefined`, even when Reflex is paused. |
| `session_compact` | Read the now-selected branch once and restore durable state from it, retaining the live turn's ephemeral state. Reconcile loaded flows exactly as on ordinary restoration. Discard the diagnostic preimage; never use it to overwrite a changed branch. Return `undefined`. |

No redundant aggregate checkpoint is needed: OMP keeps custom entries and
assistant tool-call blocks in its selected journal across model compaction
(`omp://session.md`). Persist flow mutations and delivered session spends when
they happen, not only before compaction. Re-derive tool count/lines from the
full branch, **not the compacted model messages or summary text**. Compaction
must not refresh fact TTL timestamps/call baselines, re-inject full step bodies,
re-arm a brake, or make a delivered session allowance available again.

Avoid using `flowRt.restore` directly in the compact path because it currently
clears `#bound`. Add an internal restoration option preserving live bindings for
unchanged run generations, and reattach them to rebuilt run objects by generation
(using the existing export/import binding semantics). Drop a binding whose run
was discarded or whose generation changed. Preserve the live shell tracker and
turn allowance sets. The common durable reducer, not a second compaction-specific
interpretation of snapshots, owns the result.

If compaction is cancelled/fails and no completion event arrives, the before
handler has made no behavioral mutation and needs no rollback. A completed
compaction's model summary is never interpreted as FACT text. No use of
`session.compacting` or `preserveData` is needed for current journal retention;
those hooks must not replace native provider compaction metadata.

### `src/types.ts` and SPEC changes

Add `PauseSnapshot = {version: 1; paused: boolean}` in `src/types.ts` and use it
at the custom-entry write/read seam. Move existing serialized flow fact/run
shapes from private declarations into named `FlowFactSnapshot` and
`FlowRunSnapshot` types without changing field names or old-entry defaults.
`gen`, `blocks`, `braked`, `err`, `seq`, and `seen` remain optional for old journals.
`FlowSnapshot = {key: string; run: FlowRunSnapshot}` documents the existing entry.
No new flow snapshot field, config flag, evidence `kind` or `FlowLogEvent`.

Extend SPEC §1 session allowances and pause persistence, §9 branch tool-count
reconstruction, §13.8 lifecycle restoration, and §13.9's compaction capability
reference. Update §14.1 to distinguish per-hook journal replay from transcript
compaction; §14.7 must retain global-file/environment pause scope. Update the OMP
ambient event declarations in `src/omp/pi-api.d.ts` with only the notification
surface actually used; no guessed required event payload fields.

### Conformance driver signals

Extend `conformance/flows.jsonl`, its core driver, and the real OMP/Claude Code
adapter drivers with these signals. Add top-level `replay: true` to opt into
cross-binding equality checks. Existing cases retain their expectations.
A step may have `label`, naming its journal prefix **after** that step; the
initial empty prefix is `root`. Duplicate/missing labels are fixture errors.

| Signal syntax | Driver behavior |
|---|---|
| `{"event":"branch","before":"label"}` | Select the prefix before that labelled step's entries; drop that step and its successors. OMP emits `session_branch` with reason `branch`; the test models the target as the rewound user-message boundary. |
| `{"event":"fork","after":"label"}` | Copy through the labelled step to a new session identity. OMP uses reason `fork` and fresh-binding start as appropriate; parent history stays unchanged. |
| `{"event":"compact"}` | Emit before/after compaction around a synthetic host compaction entry; shrink only the fake model context, never delete selected journal ancestors. |
| `{"event":"pause"}` | Invoke the real pause command, asserting the new pause entry on OMP. |
| `{"event":"resume"}` | Invoke the real resume command; this is unpausing, not opening an old session. |

Ordinary signal `fields` are optional only for these five lifecycle signals.
Existing `prompt`/`tool`/`result`/`stop`/`turn` behavior remains as documented.
The core driver's `persist` callback must now collect custom entries rather than
ignore them; tool steps add representative assistant `toolCall` entries, including
blocked attempts, so the branch reducer and live counter see the same admissions.

At every step of a replay row, reduce the selected journal into a separate fresh
binding without sending messages, logging evidence or mutating the branch;
compare the entire durable projection. Do not compare fresh random writer ids,
wall-clock execution durations or notification text. Inject one deterministic
clock and generation source into both views; do not normalize away actual flow
facts, run generation differences or stop-block counts. Report row id, step and
selected prefix on failure. Optional `expect.state` assertions below compare
named projection fields as well; the automatic full-state equality is mandatory,
not replaced by partial expectations. `spent` uses sorted home-relative paths;
`toolCalls`, `sessionTools` and `paused` name the other projections. `flows` maps
flow key → `{active, step, facts}` where `facts` exposes values for readable
expectations; automatic equality additionally checks timestamps and call counts.

The Claude Code driver still invokes `runHook` as a new process-equivalent for
every ordinary signal. For synthetic branch/fork it supplies a selected/copied
fixture journal; this tests Reflex's replay, **not an undocumented Claude Code
branch hook**. Compact keeps that journal unchanged and processes a fresh
`SessionStart` to represent resume after transcript compaction. Pause/resume
changes the fixture global file. Because Claude Code's pause is global, rows that
assert branch-local pause inheritance target OMP only (`hosts: ["omp"]`);
shared pause rows assert only bypass/resume behavior. A host filter must reject
unknown names and register the row in every declared host's executed-row count.

### Concrete conformance rows and regression coverage

The following are new `flows.jsonl` rows, not pseudocode. `label` is a step
boundary as defined above. Fixtures are isolated temporary homes.

```jsonl
{"id":"pause-is-branch-state","hosts":["omp"],"replay":true,"files":{},"steps":[{"label":"p","signal":{"event":"prompt","fields":{"text":"work"}}},{"label":"paused","signal":{"event":"pause"},"expect":{"state":{"paused":true,"toolCalls":0}}},{"signal":{"event":"fork","after":"paused"},"expect":{"state":{"paused":true}}},{"signal":{"event":"compact"},"expect":{"state":{"paused":true}}},{"signal":{"event":"resume"},"expect":{"state":{"paused":false}}},{"signal":{"event":"branch","before":"paused"},"expect":{"state":{"paused":false,"toolCalls":0}}}]}
{"id":"compact-retains-session-spend-and-count","replay":true,"files":{"once.md":{"content":"---\non: result\nmatch: text~READY\ndo: inject\nonce: session\n---\nRemember READY.\n"}},"steps":[{"signal":{"event":"prompt","fields":{"text":"work"}}},{"signal":{"event":"tool","fields":{"tool":"bash","command":"echo READY"},"call":"c1"}},{"signal":{"event":"result","fields":{"tool":"bash","text":"READY"},"call":"c1"},"expect":{"state":{"spent":["once.md"],"toolCalls":1,"sessionTools":["bash echo READY"]}}},{"signal":{"event":"compact"},"expect":{"state":{"spent":["once.md"],"toolCalls":1,"sessionTools":["bash echo READY"]}}},{"signal":{"event":"pause"}},{"signal":{"event":"resume"},"expect":{"state":{"spent":["once.md"],"toolCalls":1}}}]}
{"id":"branch-drops-facts-fork-keeps-them","replay":true,"files":{"f.md":{"content":"---\nflow: 1\nstart: prompt text~START\n---\n## facts\nfrom: command~^probe$\nready: yes\n\n## probe\nwhen: ready=?\nact: command~^probe$\nsets: ready\nRun probe.\n\n## done\nwhen: ready=yes\nterminal: done\nDone.\n"}},"steps":[{"label":"start","signal":{"event":"prompt","fields":{"text":"START"}}},{"signal":{"event":"tool","fields":{"tool":"bash","command":"probe"},"call":"c1"}},{"label":"facts","signal":{"event":"result","fields":{"tool":"bash","text":"FACT ready=yes"},"call":"c1"}},{"signal":{"event":"fork","after":"facts"},"expect":{"state":{"toolCalls":1,"flows":{"user/f":{"active":false,"step":"done","facts":{"ready":"yes"}}}}}},{"signal":{"event":"compact"},"expect":{"state":{"toolCalls":1,"flows":{"user/f":{"active":false,"step":"done","facts":{"ready":"yes"}}}}}},{"signal":{"event":"branch","before":"start"},"expect":{"state":{"toolCalls":0,"sessionTools":[],"flows":{}}}}]}
```

Use these assertions only through a driver that also exercises ordinary rules:
the present bare core flow runner does not deliver `once.md`. Share its fixture
materialization and pure flow driver, but add the real-adapter replay path for
`replay: true`; do not claim the old flow-only runner covers once/pause delivery.

Additional required rows/tests:

- Branch before versus fork after a delivery: session spend and blocked-call count
  disappear or survive respectively; branch to another limb must not union spends.
- Flow completion, `seen`/recap, fact time/tool TTL expiry, two restored stop blocks,
  exhausted brake, last error digest and old `seq` survive compaction exactly.
  Do not add new `shared:`/`@seq` language features.
- Repeated compact is idempotent; paused compact keeps logging; compact after a
  local pause survives a fresh factory; empty session switch clears local pause.
- A once-turn inject and stop inject do not rearm during live compaction. An
  in-flight producer still binds its post-compaction result to its original run;
  a changed-generation result cannot satisfy the new run. Overlapping Bash calls
  retain normalization corroboration. An aborted before-compact is a no-op.
- One changing `getBranch()` double proves one-read restoration. Throwing reads
  preserve current state; malformed pause entries preserve the last valid value;
  append failures cannot escape handlers or acknowledge a durable resume.
- Update `test/omp/fake-host.ts` with ids/parent paths, branch/fork reason and a
  separate compacted-model-context view. Retain `useBranch` for existing tests;
  do not let compact silently erase history and then add a Reflex checkpoint to
  compensate for a fake-host bug.
- Extend `test/omp/flow.test.ts` and the seeded `test/omp/model.test.ts` generator
  with all five signals and invariant I8 (durable equality). Remove its current
  `paused = false` assumption on same-branch rebuild; keep fresh-turn semantics
  explicit. Extend `test/claude-code/conformance.test.ts` with the synthetic
  journal operations and scope-aware pause cases above.

### Rollout and acceptance

Land the corpus/driver extension, durable reducer, pause command persistence,
compaction handlers, SPEC/types and adapter/model regressions in one R7 PR.
R5's rulebook is the capability source, not a second implementation prerequisite
for the reducer's tests. Existing journals need no migration: absent pause is
false and existing flow/spend entries keep their defaults. No aggregate snapshot
or transcript rewrite, no model call, and no new runtime dependency.

Acceptance: all declared-host replay rows execute; durable equality holds after
every generated signal; live compaction preserves turn-level safeguards; pause
survives same-branch factory rebuild and rewinds correctly; Claude Code retains
per-hook replay and global-pause semantics; existing flow/once tests remain
unchanged except the intentionally fixed OMP pause-rebuild expectation. The
orchestrator runs `pnpm check` after implementation. Publish through the normal
bundle and later fleet pin bump; do not call either design deployed at `5de902d`.
