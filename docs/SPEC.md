# Reflex Spec

## Lifecycle identity, trust transactions and bounded evidence

Runtime-applied promote/demote transitions mint a fresh UUIDv4 in optional `lifecycle:` frontmatter, exposed as `Reflex.lifecycleEpoch`. It is metadata, never injected body text. Full-content hashing changes each cycle, so prior shadow/active outcome evidence cannot be reused by a runtime state round trip. Delivery spending is separately keyed by stable file identity (§1): editing or transitioning the same file does not replenish its session allowance. Existing files without the field remain valid. Manual restoration of historical bytes restores that historical evidence identity; do not remove/reuse epochs when seeking fresh evaluation. Unknown, duplicate or malformed lifecycle values are rejected. This extension requires an updated runtime to load transitioned files.

Trust updates serialize the entire read/merge/atomic-replace under `trust.lock` in REFLEX_HOME. Acquisition is bounded at two seconds: on Windows a released lock directory still pending deletion can fail `mkdir` with EPERM, which is waited out within that deadline instead of failing the write, while unrelated mkdir errors still propagate. Transient Windows replace errors are retried for at most 500 ms. A timed-out acquisition names that lock path, the recorded `owner.json` pid and startedAt when those fields are numbers, and the recovery below. Missing or unreadable owner metadata does not replace the timeout, and a recorded pid is not proof the owner is stale. Failures remain explicit; existing trust bytes are not truncated. A crashed owner can leave the lock: inspect `owner.json`, confirm that no writer is alive and remove only that lock before retrying. Locks are never stolen automatically. Applied-but-not-approved reports include that failure text (`Application.trustError`).

Free-text log fields retain their existing 300 UTF-16-code-unit cap. A truncated field adds `truncated.<field>.originalLength` and `omittedChars` to its row. This metadata makes omitted diagnostics explicit; it does not recover omitted text or make a partial excerpt complete evidence. Short fields and legacy rows remain compatible. Retain original bounded test artifacts separately when diagnosing a failure, and do not infer absence of a diagnostic from a truncated excerpt.

This document is normative. `src/types.ts` is the shared contract; this spec describes the on-disk form and runtime semantics. Edits to one must show up in the other.

## 0. Principles

Design rules every change must keep. Each one names what enforces it; a gap names its open issue. A change that breaks a principle needs a SPEC edit and a stated reason, as for `src/types.ts`.

| Principle | Rule | Enforced by |
|---|---|---|
| Measure before trusting | Active learned project/harness injects and learned project stop blocks participate in session holdout (§10.2); below the sample bar the rule is *collecting*, not proven helpful — unless a verdict/tombstone already establishes *not helping* or the control arm alone establishes *not needed*. | `test/loop/outcome.test.ts`, `test/omp/harness.test.ts`, `test/loop/unneeded-stop.test.ts`, `conformance/outcome-state.jsonl` |
| Count sessions, not fires | One outcome sample per (hash, session, arm). Admission needs evidence in ≥2 distinct sessions (`ADMIT_SESSIONS`) to mint a candidate; promotion needs `promoteAfter` distinct sessions with a shadow fire (§10; default 3, configurable) — one stuck session is one vote. | `test/loop/outcome.test.ts`, `test/loop/admission.test.ts` |
| Concrete success | Episodes use observable correlated success, signature recurrence or the stop endpoint (§10.2), never sentiment. | `test/loop/outcome.test.ts`, `conformance/outcomes.jsonl` |
| Deleting is the feature | Idle rules are pruned, `maxActive` caps active rules, and every verdict delete leaves a tombstone that mining, distillation and promotion skip. | `test/loop/lifecycle.test.ts`, `test/loop/harness.test.ts`, `test/loop/learn.test.ts` |
| Narrow and portable | Learned matchers and bodies must pass machine-path, whole-log precision and tool-scope gates. Raw log lane metadata is a local ownership field, not a portable rule (§9). | `src/loop/learn/`, `test/loop/learn.test.ts`, `test/core/parse.test.ts`, `test/loop/distill-global.test.ts` |
| Hint before block | Ordinary mining/distillation creates shadow injects. G4-admitted unneeded-stop mining is the sole learned-block exception: shadow, capped, never created/promoted under inject-only, and harm-verdict deletable (§10.1/§10.2). Interactive global publication remains an active pack inject. | `test/loop/unneeded-stop.test.ts`, `test/loop/distill-global.test.ts` |
| Fail open, except a block | Handlers never throw into the host and return `undefined` on internal error. A deliberate block fails closed (the host treats a `tool_call` exception as a refusal), and so does an unresolved `ask`: no UI, a dismissed dialog or a dialog that throws all mean no. | `test/prop/*.prop.test.ts`, `test/loop/campaign-regressions.test.ts` |
| Deterministic first | Mining and distillation validation remain deterministic. Owner-approved exception (2026-11-12): an explicitly opted-in, bounded local runtime predicate may call a model (§2/§10); defaults never call one. | `test/loop/distill-global.test.ts`, `test/core/judge.test.ts` |
| Mined text is untrusted | Free-text fields and learned rules are heuristically scrubbed and capped; project content remains hash-trusted, home-owned scopes auto-trusted. Scrubbing is not a secret-free guarantee; `root` stays local lane metadata (§9/§10). | `test/core/load.test.ts`, `test/omp/adapter.test.ts`, `conformance/scrub.jsonl` |
| Visible results | Status/report expose per-arm evidence, deletions, flow activity and explicit missing trace stages; measured session usage exposures are separate from counterfactual token estimates, neither claims causal savings. | §10.2.1/§10.2.2, `test/omp/report.test.ts`, `test/loop/flow-report.test.ts` |

## 1. File anatomy

One reflex = one markdown file with YAML-like frontmatter. Three segments, in order:

```
---
<key>: <value>
<key>: <value>
---
<body text>
```

- Frontmatter is fenced by `---` on its own line, opening and closing.
- Within frontmatter, exactly one `key: value` per line. No nested keys. No lists, no anchors, no tags. Each key appears at most once; a repeated key is a `ReflexError`, never a silent override.
- Body is the rest of the file, trimmed. Empty body is allowed.

Allowed frontmatter keys:

| Key     | Required | Type                                            | Notes                                                  |
|---------|----------|-------------------------------------------------|--------------------------------------------------------|
| `on`     | yes      | `prompt` \| `tool` \| `result` \| `stop`        | The event this reflex listens on.                      |
| `match`  | yes      | deterministic `FlowMatcher` \| `llm:"..."`      | See §2 (`field~regex`, bare regex, `cmd "..."`, `path_glob:`, `args.<dotpath>~`, `,` AND, `\|` OR, or `llm:"..."`). |
| `unless` | no       | deterministic `FlowMatcher`                     | Optional negation in §2 (`llm:` forbidden). When `match` or `unless` uses `cmd` and `Signal.fields.command` is present, exclusion uses two-phase per-segment and residual-command evaluation; when `Signal.paths` is non-empty and `unless` uses a path matcher, exclusion is evaluated per path (including `llm:` rules). |
| `do`     | yes      | `inject` \| `block` \| `ask`                    | What to do on match. `block`/`ask` are unsupported on `on: result` (the host cannot stop a finished tool call) — the file is rejected at load with a diagnostic. |
| `state` | no       | `shadow` \| `active`                            | Default `active`. Learned files always start `shadow`. |
| `when`  | no       | comma-separated clauses                          | `has:`/`remote~`: user/pack/harness load gates. `failed`/`sub`/`flow:`/`!flow:`: per-signal, every scope (ordinary reflexes; `sub` also on lightweight flows). `kind:`/`model~`/`env:`: per-signal, every scope (reflexes and flows). See §3. |
| `once`  | no       | `turn` \| `session`                              | Default `turn`. `turn`: one delivered `inject` per host turn — repeat matches in the same turn are suppressed (nothing delivered, nothing logged) and the allowance rearms on `turn_start`; `block`/`ask` are NOT frequency-limited by `turn` (a one-shot guard is not continuous enforcement). `session`: the reflex acts at most once per session (any action, guards included); allowances are spent only on delivery. The allowance is keyed by the rule's stable file-path identity, not its content hash (#116): editing a delivered rule mid-session re-hashes it (trust and log identity) but does not re-arm it — the next match is an ordinary shadow fire. Later session matches still log shadow fires (`delivered=false`) but never act. Newly learned files always render `once: session`. Session allowances persist in host session entries (`{key, hash}`; legacy `{hash}`-only entries still suppress the matching loaded content), survive extension reload, and re-arm when the session branch no longer contains the delivery. Required for any `on: stop` + `do: block` — otherwise the stop is refused on every turn. |

A persisted string `key` takes precedence over `hash`: restoring `{key, hash}` spends
only that file's allowance, not another file with identical content. Content-hash
 fallback applies only when no string path key is available.

On the live OMP binding, a delivered once:session `tool` rule also spends its content
hash (#6005): a pack redeploy under a new path is the same guard, not a fresh allowance.
A branch restore seeds the hash leg from all loaded reflexes — disabled packs included,
so re-enabling a rule does not re-arm it — and rejoins, per content hash, the delivered
`tool`-event fired log rows of exactly the writer sessions the branch's
`dev.reflex.writer` entries (`{session}`, journaled with the branch's tool calls, once
per writer) record: the project log is shared by every session, so another branch's
writer can never spend this branch's allowance. A rebuild that lost its
`dev.reflex.spent` entries still does not re-arm a delivered tool guard; losing the
writer entries too re-arms it, which fails safe;
prompt/result/stop rules restore from spend entries alone.

A host provider's thread reminder (for example an orchestrator's attach gate on OMP) has its own confirmation, separate from a rule's
spend, mediated through the generic `HostProvider` seam (§12.2: `onSignal`,
`onRestore`, `onReset`, `exemptTool`, `beforeBlock`, `enrichRefusal`). A journal
receipt stays confirmed across tree navigation in the same live host session:
navigation cannot roll back a ledger write. Restore accepts persisted
confirmation only for the current host session ID.

OMP `/reflex pause` and `/reflex resume` append a session custom entry
`dev.reflex.pause` with `PauseSnapshot = {version: 1, paused: boolean}` (not a
model message). Last valid entry on the selected branch wins; malformed entries
do not override it and absence means unpaused. Repeated current-value requests
are idempotent once persisted; retrying a live-only pause retries its append. Rewind
before pause removes it, fork after pause inherits it, and
an empty session starts unpaused. Append precedes acknowledgement; append failure
keeps a requested pause live with a warning, but a requested resume stays paused.
Append success is not a disk-flush receipt. Successful flips clear prepared
delivery and ingress/retry caches, not facts, brakes, spends or tool counts.
Pause suppresses delivery, not logging or fact/step advancement; resume never
retroactively delivers missed injections. Claude Code keeps its global scope (§14.7).

A reflex whose `state` is `shadow` fires (recorded in the log and surfaced in `Verdict.fired`) but never returns an `inject`/`block`/`ask`. Hand-written files default to `active`; learned files default to `shadow`.

`hash` is computed by the loader as `sha256` of the full file content. It is not a key in the file.

Learned files carry a data-only provenance footer as the last body line:

```
<!-- reflex: learned 2026-10-15T12:00:00.000Z · project=<project.key> · tool=<tool> · sig=<signature> · lane=<digest> -->
```

The loader strips that line from `body` — it is metadata for humans (when/where/why the file exists), never injected text, and not part of the dedupe identity. It is not a frontmatter key. The loader also marks the parsed rule `learned: true` and, when present, carries `lane` into `learnedLane` (§11, Example 6).

Compiled files (rules or flows produced from a skill) may carry a second data-only footer as the **last non-blank line of the file**:

```
<!-- reflex: compiled skill=<name> sha256=<64 hex> body-tokens=<n> -->
```

`skill` is `[A-Za-z0-9._-]+`; `sha256` is the digest of the source skill, 64 lowercase hex; `body-tokens` is optional, decimal digits only, the size of the skill body the compiled form displaced. A footer anywhere else — quoted in the body, in a code fence (backtick or tilde, matched by CommonMark fence rules, so a closer must repeat the marker at least as many times as its opener), block-quoted, prefixed on its line, followed by further content — or with a malformed digest or size is **not** provenance and stays in the body. Both loaders strip a provenance footer (the file's final non-blank line) from the injected reflex body, from flow step bodies and from a final `## never` section exactly as they strip the learned footer; for flows the strip applies only at the whole file's trailing boundary, so a lookalike ending a mid-file step's body remains step text. A footer that is a body's only content is content, not metadata. The footer is read only by `/reflex report` (§10.2.2); it is reporting metadata and never an admission credential: it changes neither trust (§8), lane binding nor load order, and an untrusted file that carries it stays unadmitted.

## 2. `match:` grammar

Four forms (the first two retain their exact regex semantics):

1. `match: <source>` — bare regex. The runtime applies it to the default field for that event:
   - `prompt` → `text`
   - `tool`   → `command`
   - `result` → `text`
   - `stop`   → `text`
2. `match: <field>~<source>` — pinned field. Fields per event:
   - `prompt`: `text`
   - `tool`:   `tool`, `command`, `path`, `content`, `outside` (set only in a bound OMP subagent session, §12.1)
   - `result`: `tool`, `text` (the `error` flag cannot be combined with a text regex in `match:`; gate on it with `when: failed`, §3)
   - `stop`:   `text` (final assistant text), `tools` (newline-joined `tool command|path` lines for the whole user prompt: every model round since the prompt began, not only the last one), `session_tools` (the same lines for the whole session — never reset per prompt, rebuilt from the branch on restore; past the 20k-character match cap the OLDEST lines are dropped, so the newest calls stay matchable and a "never did X" gate only sees roughly the last 20k characters of calls; gate "this session never did X" with it, e.g. `session_tools~^(?![\s\S]*\bacme orch\b)`, where per-prompt `tools` re-fires on a later turn); `session_tools` and `tools` are also the fields of the `count>=`/`repeat>=` line matchers (form 5), `tool_calls` (decimal count of tool calls so far this session — gate "did real work" with e.g. `tool_calls~^(?:[5-9]|[1-9]\d+)$`)
   On `tool`, the OMP adapter derives `path` as the first plain target of the call: `input.path`, `input.file_path`, a `paths` array entry, or a hashline `[PATH#TAG]` header / `MV` destination inside a string `input`, with any trailing `#tag` or `:range`/`:raw` selector stripped, so an end-anchored rule always sees the bare path.
   On OMP, a `task` tool call whose `input.content` is not a string fills `content` with the dispatch text instead: the non-empty `input.context` string (if any) followed by each non-empty `input.tasks[i].task` string in order, the sections joined by `"\n\u001e\n"` — a line holding only the ASCII record separator, so a regex can tell tasks apart. With no section the field stays absent; `content` is never logged on rows.
3. `match: <field>~<source>[,<field>~<source>…]` — comma-AND across fields: the rule fires only when every condition hits its own field (e.g. `match: tool~^edit|write$,path~^/etc/` — "a mutating tool AND the path is under /etc"). Conditions reuse the `ok:` condition grammar (comma-AND of `field~regex`, same splitter): each part must carry a `field~` prefix, the field must be one of this event's §2.2 fields (`error` excluded), no field may repeat, and no part may be empty — a violation is a `ReflexError` at load, as is any attempt to combine an `llm:` predicate (form 4 stays exclusive: `match-regex:` remains llm-only too). A condition whose field is absent from the signal simply does not hit. Recognition is structural: the AND form applies only when the value contains a top-level comma (outside regex escapes `\x`, character classes `[...]`, parenthesized groups `(...)`, and bounded quantifiers `{m,n}` or `{m,}`) and **every** top-level comma-separated part is `field~regex`; any other value is one regex of forms 1/2. Commas inside `\x` escapes (`\,`), `[...]` classes, `(...)` groups, or `{m,n}`/`{m,}` quantifiers never split a condition, while an unescaped top-level comma whose segment lacks `field~` silently collapses the value back to one regex (to include a literal comma inside a multi-field condition, write `\,`, `[,]`, or `(?:a,b)`).
4. `match: llm:"A permissions failure, not a quoted example."` — exactly one JSON double-quoted predicate, including JSON escapes and no trailing tokens. Decoded length is 1–300 UTF-16 units; whitespace-only predicates, control characters and newlines are invalid. One optional `match-regex: text~permission|denied` supplies an AND prefilter using the existing regex grammar. It is invalid on a regex rule. Duplicate keys and unknown keys remain errors; no `&&` language is added. Literal leading `llm:` must be regex-escaped. LLM predicates are forbidden in `unless:`, flow matchers (`start`, `from`, `shared`, `act`, `read`, `unless`, `ok`, `fail`), and `when: remote~`.
5. **Grammar v1.1 deterministic matchers** (valid in `match:`, `unless:`, and flow matchers `start:`, `from:`, `shared:`, `act:`, `read:`, `unless:`):
   - `cmd "<pattern>"` (`on: tool` only) — argv-aware shell command matcher. Parses the command string into segments on unquoted `&&`, `||`, `|`, `|&`, `;`, `&`, and newlines; ignores quoted text (`'...'`, `"..."`) inside arguments while still unquoting shell argv tokens (only tracking unquoted `=` for leading `VAR=val` assignments) and `#` comments; strips leading `VAR=val` assignments, `cd <dir>` segments, redirections (including no-space redirections like `>/dev/null`, `&>/dev/null`, `>&/dev/null`, and spaced `&` redirects like `>& /dev/null`, `1>& /dev/null`, `&> /dev/null` without misreading `> &&`), and wrappers (`env` including `-S`/`--split-string` and bundled short-option clusters scanned left-to-right such as `-iS`, `-0S`, `-ivS`, `-iu`, `-uS`, `sudo`, `nohup`, `time`, `builtin`, leading unquoted shell control-flow keywords (`if`, `then`, `elif`, `else`, `do`, `while`, `until`, `!`, `{`; exact lowercase tokens in program position only, so `echo then ...` and a quoted `"then"` are not stripped), `command` except `-v`/`-V`, `rtk [bypass]`, and `sh`/`bash`/`zsh`/`dash`/`ksh` `-c`/`-lc` skipping shell options and `--`); recurses into `$(...)` / `` `...` `` / `(...)` subshells; lexes heredocs (`<<`/`<<-`, not `<<<`): the body, from the line after the operator line to the first line equal to the delimiter (leading tabs stripped for `<<-` only; unterminated runs to end of input), is data, never a segment, and a quoted delimiter (`<<'EOF'`, `<<"EOF"`, `<<\EOF`) keeps it fully opaque while an unquoted body still parses `$(...)` / backtick substitutions (`\$(`/`` \` `` ignored), and `unless:` residuals re-emit a surviving body verbatim and drop it with an exempted command; normalizes executable basename (`/` or `\`, case-insensitive, stripping `.exe`/`.cmd`/`.bat` unless explicit in pattern); skips `git` global options (`-C`, `-c`, `--git-dir`, `--work-tree`, `--namespace`, `--config-env`, `-p`, `-P`, `--no-pager`, `--paginate`, `--no-optional-locks`, `--bare`); supports `|` alternation inside pattern tokens (`cmd "gh pr create|merge|ready"`), positional prefix matching (including explicit `--` end-of-options positional), and flag matching (including short-flag bundling, stopping option parsing at `--`). Malformed/unclosed-quote segments fail closed (`false` for `cmd` and never exempt `unless: cmd`), while preceding complete segments remain matchable; never throws. Pattern must be non-empty and ≤ 300 chars.
   - `path_glob:<pattern>` (`on: tool` only) — linear-time non-backtracking path glob over `Signal.paths` (when present) or `path` field. Normalizes `\` → `/`, collapses `//`, resolves `.` and `..` segments, strips trailing `/`, caps matched target paths at `INPUT_CAP` (20,000 UTF-16 units), and matches ASCII case-insensitively. `*` matches zero or more non-`/` characters within one segment; `**` matches zero or more path segments; `?` matches one non-`/` character; character classes `[...]` match one non-`/` character. Empty patterns, `> 300` chars, control characters, `***`, and unclosed `[` are rejected at load.
   - `args.<dotpath>~<regex>` (`on: tool` only) — traverses `Signal.args` using own-property lookup (`Object.hasOwn`) along dot-separated segments (`[A-Za-z0-9_-]{1,64}`, 1–16 segments; `__proto__`, `constructor`, and `prototype` always return `false` at evaluation). Missing keys, `null`, `undefined`, non-object `args`, object leaves, and array intermediates return `false`; primitive scalars (`string`, `number`, `boolean`, `bigint`) coerce via `String(...)`; arrays of primitive scalars hit if any scalar element matches; `INPUT_CAP` (20,000 UTF-16 units) and end-anchor `$` fail-closed apply. Duplicate `args.<dotpath>` in one comma-AND is rejected while distinct dotpaths are allowed.
   - `count>=<N>:<field>~<regex>` / `repeat>=<N>:<field>~<regex>` (`on: stop` only; `<field>` is `session_tools` or `tools`) — deterministic line matchers. Lines are the field split on `\n`, empty lines ignored; `<regex>` (case-insensitive, same `MAX_REGEX` cap and ambiguity gate as `field~regex`) is tested against ONE line at a time, so no `[\s\S]*` chain is needed. `count>=N` is true iff at least N lines match; `repeat>=N` is true iff some single line string (exact, case-sensitive, whole-line equality) occurs at least N times among the matching lines. `<N>` is an integer 2..1000; the threshold comes first so a regex containing `>=` stays unambiguous. The field goes through the same `INPUT_CAP` handling as other matchers (an over-cap value is truncated to its first 20,000 characters; `session_tools` is already newest-lines-capped). Evaluation is one O(lines + chars) pass. A non-stop event, a field outside the set, a missing or out-of-range N, an empty/too-long/invalid/ambiguous regex, or a malformed `count>=`/`repeat>=` head is a `ReflexError` at load. Valid wherever `field~regex` is: `match:`, `unless:`, `,` AND, `|` OR, flow matchers; the no-repeated-field rule does not apply to them. Example: `match: count>=6:session_tools~^bash gh (pr|run) checks` fires after six status polls, `repeat>=3:session_tools~^bash gh pr checks` after three identical ones.
   - `|` OR and `,` AND — top-level `|` (outside `"..."`, `[...]`, `(...)`, `\x`) joins `,`-AND terms when every branch starts with an explicit condition prefix (`field~`, `cmd `, `path_glob:`, `args.`, `count>=`, `repeat>=`). `,` binds tighter than `|`. Bare regexes with `|` or non-explicit `,` collapse unchanged.
   - `unless: <FlowMatcher>` — optional negation key on ordinary rules and flow `act:`/`read:` steps (`llm:` forbidden). When `match`/`act` (including non-command matchers and `llm:` rules with or without `match-regex:`) or `unless` uses `cmd` and `Signal.fields.command` is present (yielding at least one parsed segment), exclusion uses a two-phase model: (1) if any `(segment, path)` matches `match`/`act` (or is eligible for `llm:`) without matching `unless`, it hits immediately (with subshell bodies stripped from outer leaf segment text so e.g. `echo $(git push --dry-run)` is not misattributed to `echo`); (2) otherwise, all segments exempted by `unless` are stripped (collapsing `sh`/`bash`/`zsh`/`dash`/`ksh` `-c`, `env -S`, `(...)`, and `$(...)`/`` `...` `` wrappers whose inner segments were all exempted, without leaking `#` comments into residual separators) to build a `residualCommand`; if non-empty, `match`/`act` is re-evaluated against `residualCommand` (re-attaching `command.slice(20_000)` unless the tail node itself collapsed under exemption, keeping `$` end-anchors fail-closed); if completely exempted (`residualCommand === ""`), it returns `false` without falling back to whole-signal `unless` matching. Whole-signal matching still applies when parsing yields zero complete segments (e.g. a single malformed unclosed-quote segment). When `Signal.paths` is non-empty and `unless` contains a path matcher (`path_glob:` or `path~`), exclusion is evaluated per `(segment, path)` (or per `path` for non-command and `llm:` matchers) regardless of whether `match`/`act` itself contains a path matcher, so a safe sibling path never exempts an unsafe path. Local judge prefiltering and signal resolution (`resolveJudges`, `resolveSignal`) apply the exact same `unless:` exclusion semantics before invoking the local model.

`Matcher` is discriminated by `kind`: `regex` retains `field/regex/source`, `cmd` carries `pattern/tokens`, `glob` carries `pattern/segments`, `args` carries `path/regex/source`, `and` carries `{kind: "and", matchers}` (`AtomMatcher[]`), `or` carries `{kind: "or", matchers}` (`FlowMatcher[]`), and `llm` retains `predicate/prefilter?`. A value with no comma/pipe, or whose parts are not all explicit condition prefixes, still parses to a single `regex` member — existing single-field rules keep their bytes, hash and canonical learned identity unchanged. Full file hashes cover all predicate/prefilter/unless bytes. Canonical learned identity distinguishes kinds and prefilters while preserving historical regex identities; an `and` identity is `[on, "and", [[field, source]…], body]`.

Rules:

- Regex source is **case-insensitive** (compiled with flag `i`). There is no `m` flag: `^`/`$` anchor the whole field, not a line. To anchor an error line inside multi-line output, write `(?:^|\n)` — e.g. `text~(?:^|\n)Error: ENV_SLOT_MISSING\b` matches the thrown line but not a source excerpt that merely contains the token.
- Source must not be empty, including after a recognized `field~` prefix; empty patterns are rejected instead of matching every signal.
- Source is capped at 300 characters. Over the cap the file is rejected with `match regex is <N> chars, cap 300` (`remote regex is <N> chars, cap 300` for `when: remote~`, `model regex is <N> chars, cap 300` for `when: model~`); the error carries the file path, so the rule and its measured length are both named.

**Dialect.** `match:`/`remote~` sources are legacy JavaScript `RegExp` under flag `i`, evaluated over UTF-16 code units: classes and quantifiers count code units (an astral character is its surrogate pair), `\d`/`\w`/`\b`/`\s` use the JavaScript definitions, and `/i` folds by single-unit uppercase that never crosses the ASCII boundary (`K` U+212A and `ſ` U+017F never match `k`/`s`). The runtime compiles the source natively. The restrictions below were set while a Python port (Hermes, since retired) had to reproduce every accepted pattern exactly; they are kept unchanged until a separate change relaxes them.

One deliberate, ratified restriction: a capturing group under variable-length repetition inside a lookbehind **whose capture is backreferenced** is rejected at load (`invalid match regex`). "Under" is exact: the capture's own quantifier or that of an enclosing group inside the same lookbehind, never a quantifier that binds a sibling atom, and the reference must name that very capture (by number or `\k<name>`). So `(?<=(a)b{2})\1` is valid (the `{2}` binds `b`), `(?<=(?<x>a)+|(?<y>b))\k<y>` is valid (only `x` is repeated), while `(?<=(a)+b)\1`, `(?<=(?<x>a)+|(?<y>b))\k<x>` and `(?<=(?:(a)b){2})\1` are rejected. JS lookbehind executes right-to-left, binding a repeated capture to the leftmost repetition of a backtracked window — a binding the retired Python port's fixed-width engine could not observe, so the pattern fails closed. Unreferenced variable captures (`(?<=(a|b)+)b`) and fixed-width referenced captures (`(?<=(a))\1?`) remain valid. A positive lookbehind alternation `(?<=X|Y)` commits to the first branch whose assertion matches (JavaScript semantics).

Two further shared boundaries, both fail-closed. A **variable-length lookbehind is valid only when its whole body is one quantified atom, class or group** (`(?<=a+)b`, `(?<=[ab]+)c`), **or an alternation whose every branch is such a unit or fixed-width** (`(?<=a|bc)d`); fixed-width and anchored fixed-width bodies (`(?<=^ab)c`) are always valid, while concatenated or anchored variable bodies (`(?<=a+b)c`, `(?<=^a+b)c`) are rejected. A **group inside a lookbehind whose alternatives differ in width is rejected** (`(?<=(a|bc)+)d`, `(?<=x(a|bc))d`) because the retired Python port's lookbehind was fixed-width; equal-width alternations (`(?<=(a|b)+)d`) and unit-reduced empty windows (`(?<=(a|bc)*)d`) stay valid. And a **case-insensitive class range must fold exactly**: every range in a class (negated, multi-member, escaped endpoints such as `\x61-\ue000`) has its canonical fold image derived from the range's own code units (at most 65,536, no assumed script inventory — `[ꜣ-ꜣ]` gains `Ꜣ`); a range wider than 4096 units that ends past the surrogate block is valid only when that image is empty — the bound is the fold *expansion*, never the raw interval width, so `[\u0000-\uffff]`, `[a-😀]` and in-bound `[a-z0-9\u00c0-\u07ff]` stay valid while `[a-\ue000]` fails closed. Ranges within the bound enumerate exactly (`[a-\u1fff]` gains only `A-Z`, never `[`).

One more shared fail-closed boundary concerns captures in repeated groups. JS resets a repeated group's captures at the start of every iteration; the retired Python port's engine kept the previous iteration's value, so a backreference to a capture that may be **unset in the iteration that reaches the reference** would silently match differently. Reflex rejects such a source at load (`invalid match regex`) when a repeated group (`*`, `+`, `{m,n}` with more than one iteration) contains the captured group and the capture is not certain to be set before the reference: an untaken alternative (`^(?:(a)|b\1)+$`, `^(?:(a)|b)+\1$`), an optional or negated-lookahead capture (`^(?:(a)?b\1)+$`), or a reference that follows the loop while the final iteration may skip the capture. These stay valid: references where the capture is set first on every iteration (`^(?:(a)\1)+$`), references outside any repetition (`^(?:(a)|b)\1$`, where an unset capture matches empty), forward/self/open references (always empty), and captures that are themselves the repeated atom (`^(a)*\1b$`).

A last shared fail-closed boundary: **a backreference inside a lookbehind to a capture defined in that same lookbehind is rejected** (`(?<=(a)\1)b`, `(?<=\1(a))b`, `(?<=(?<n>a)\k<n>)b`, `(?<=(a)|b\1)c`). JS evaluates the lookbehind right to left, so its meaning depends on evaluation order; the retired Python port's fixed-width engine refused the form outright ("cannot refer to group defined in the same lookbehind"). References to a capture outside the lookbehind (`(a)(?<=\1)b`) and references from outside to a lookbehind capture (`(?<=(a))\1?c`, `^(a(?<=(a)))\2$`) stay valid and identical.

And **a backreference inside a lookbehind to an external capture that may be unset is rejected** (`^(?<=\1)(a)$`, `^(?<=\k<x>)(?<x>a)$`, `(a)?(?<=\1)b`, `(?:(a)|x)(?<=\1)b`, `(a(?<=\1))b`, `(?!(a))(?<=\1)b`, and any such capture inside a repeated group per the reset rule). JS treats the unset capture as the empty string; the retired Python port's fixed-width lookbehind could not express "reference or empty" without widening, so Reflex fails closed. A forward or open reference counts as unset. Always-set backward references stay valid and identical (`(a)(?<=\1)b`, `(?:(a)b)(?<=\1)`, `^(?:(a)(?<=\1)x)+$`, `^(a)(?:b|c(?<=\1))$`).

Further shared fail-closed rules found by differential fuzzing against Node: **a lookbehind reference to a variable-width capture** (`^(a+)(?<=\1)b$`, `^(a|bc)(?<=\1)d$`; fixed-width targets such as `^(a{2})(?<=\1)b$` stay valid); **a lookbehind branch is valid when its width is fixed** (zero-width repeats of lookarounds or zero-width captures included) **or it is exactly one quantified atom** under the reduction rules above, with alternations compared by their true widths (a backreference counts as its capture's width); **a referenced capture inside a lookbehind unit repeated more than once** (`(?<=(?:(a)){2})\1`, `(?<=(?:(a)){1,2})\1`, previously only variable counts), because JS binds the leftmost iteration and the retired Python port bound the rightmost; **a reference to a capture inside a quantified group whose body can match empty** (`^(?:(b)?)*\1$`, `(?:(?<=(.)b))?(?!\1)`), because JS discards an empty optional iteration with its captures and the retired Python port kept them; and captures inside a negative lookbehind `(?<!…)` are treated like negative-lookahead captures (never set afterwards) by the unset and reset rules.

Boundary refinements. A bounded lookbehind repetition expands to at most 33 window variants: `(?<=a{0,32})b` is valid, `(?<=a{0,33})b` (a range wider than 32) is rejected at load; zero-width repeats stay valid (the retired Python port accepted them natively). `{1}` and `{1,1}` run their atom exactly once and are never treated as repeated or optional; only a quantifier that can run its atom more than once (`* + {m,}`, `{m,n}` with n > 1, `{n}` with n > 1) or leave it optional (`?`, `{0,1}`) triggers the repeated-capture rules. A backreference counts as empty-capable for the nullable-iteration rule only when its capture may be unset at that point or its own body can match empty, so `^(a)(\1)?\2$` is valid while `^(?:(a)|b)(\1)?\2$` and `^(a?)(\1)?\2$` are rejected; a reference above the capture count is a literal octal/identity character and never empty. Named references are resolved to their actual capture: `(?<=(?<x>a)+)(?<y>b)\k<y>$` is valid (the repeated lookbehind capture `x` is never read), `(?<=(?<x>a)+)\k<x>` is rejected.

Names, `\k` and astral text. **Named groups are restricted to ASCII identifiers** `[A-Za-z_][A-Za-z0-9_]*`: a name containing `$`, a non-ASCII letter or an escape (`(?<$x>a)`, `(?<é>a)`, `(?<a\u0062>a)`) is valid JavaScript but is rejected at load (kept from the retired Python port, whose engine could not spell it). With **any** named group present `\k` is strict in JS and in Reflex (`\k<name>` for a defined name, also inside classes; `(?<n>a)\k<x>`, `(?<n>a)\k`, `(?<n>a)[\k]` are rejected); with **no** named group `\k` is the identity escape, so `\k<x>+` is the literal text `k<x>` with the `+` applying to `>` (and `\k<x>{2}` matches `k<x>>`). Matching works on UTF-16 code units: a quantifier after an astral character binds its low surrogate only, so `^😀{2}$` matches `😀\ude00`. Pattern analysis (backreference and lookbehind widths) uses the same units, so `^(😀{0})?\1$` and `^(😀{0}|a)(?<=\1)b$` are analysed on that unit view, and astral alternatives of different widths in a lookbehind (`^(😀|a)(?<=\1)b$`) are rejected like any unequal-width alternation. A backreference's width inside a lookbehind is defined at its own position: a forward/open/self reference is empty (width 0), a capture that may be unset or is reset by a loop and is referenced outside the lookbehind makes any enclosing capture variable-width unless that capture is itself empty (`^(a)?(\1|b)(?<=\2)c$` is rejected, `^(a\1)(?<=\1)b$` and `^(\1)(?<=\1)b$` are accepted), and legacy decimal escapes are classified by the total capture count (`^(\101)(?<=\1)b$` is a literal `A`, not a reference); an exact `{0}` repeat annihilates any atom width.
- Reflex and flow regex matchers (`match:`, `unless:`, `args.<dotpath>~`, `when: remote~`, `when: model~`, and flow matchers) are validated at load by a bounded ReDoS-safe validator built on the shared Thompson NFA / Product-NFA ($G^2$) Tarjan SCC engine. Backreferences are resolved using forward definite-assignment provenance (`definitelySet`, intersected across alternation branches and cleared on `min === 0` quantifiers; numbered captures inside closed negative lookarounds `(?!)`/`(?<!)` are recorded in `deadCaptures` and resolve to empty, duplicate named capturing groups across alternation branches merge into an alternation of all defining branches while negative-lookaround named definitions remain scoped inside that lookaround, closed but not-definitely-set captures resolve to `(target|)`, and self/forward/open references resolve to empty within `MAX_REF_WEIGHT = 2048`). Each sub-AST (top-level AST and each lookaround body) is checked for `^`-anchoring (`isTopLevelAnchored`) and collapsed $G$-SCC IDA chain length, rejecting nested nullable repeats, parallel-edge EDA, cyclic EDA, polynomial IDA (`chain >= 3` when anchored; `chain >= 2` when unanchored unless `maxChain === 2`, no intra-SCC IDA exists, and every `G`-path between each cross-SCC IDA pair traverses a state disjoint from all states in the target $G$-SCC), acyclic $G^2$ DAG ambiguity (`AMBIG_PATH_CAP = 4_096` normally, tightened to `AMBIG_PATH_CAP_WITH_IDA = 48` when `idaEdges` is non-empty and `AMBIG_PATH_CAP_UNANCHORED_CYCLE = 8` for unanchored cyclic sub-ASTs; exempting only the 7 frozen learned-stop sources), and over-budget analysis while preserving all `conformance/parse.jsonl` dialect expectations.
- Reflex and flow matchers see at most 20,000 UTF-16 code units per field. When a field exceeds the cap, a regex containing an unescaped `$` outside a character class does not match: the clipped prefix is not proof of the field's end. Other regexes continue to match the bounded prefix.

Shipped `packs/python-uv` and `packs/node-pnpm` command rules match a token after a separator, not only at the start of the string. Separators are the start of the text, `&&`, `||`, `|`, `&`, `;`, and newline, then optional whitespace. This is still that case-insensitive regex. It is not a shell parser.

Not treated as that token's own command: quotes, `$()` and backticks, env assignments (`FOO=bar pip install`), line-continuation backslashes, subshells, path prefixes (`/usr/bin/npm`), and wrappers (`sudo`, `uv run`, `env`). `uv` in another command does not exempt a separator-bounded `python` or `python3`. `uv run python` and `uv pip install` miss only because those names are arguments of `uv`. A `.` is a word boundary, so `npm.cmd` and `python3.11` match the shorter token; that is not extension or version parsing. `pnpm` and `pnpm dlx` are different tokens from `npm` and `npx`.

## 3. `when:` grammar

AND across comma-separated clauses. `has:` and `remote~` gate user/pack/harness files at load (project files ignore them); `failed`, `sub`, `flow:`, `!flow:`, `kind:`, `model~`, and `env:` are checked on every signal at every scope (`project`, `user`, `pack`, `harness`):

- `has:<file-at-repo-root>` — true iff that path exists relative to the project root. Example: `when: has:pyproject.toml`. Absolute paths and `..` components are rejected at parse time, so the clause can never probe outside the repo.
- `remote~<regex>` — case-insensitive regex against the normalized git remote URL (backslashes → slashes, trailing `.git` stripped).
- `failed` — `on: result` only (any other event is a `ReflexError`). The rule evaluates only when the host flagged the tool result as an error. Use it for remedies that must never fire on success output that quotes the error. The flag reflects the host's view of the whole command: a failure piped through `tail` or `grep` usually exits 0 and does not count. Rules that must also catch piped failures should rely on an anchored error-line pattern instead.
- `sub` — `on: tool` and `on: result` only on ordinary reflexes (any other event is a `ReflexError`), and allowed on lightweight flows (`start: tool` or `start: result`, `terminal: done` only, no `run:` or `start: parent`). On ordinary rules, the adapter sets the signal's `sub` field to `"1"` on every tool and result signal of a subagent session, never in a main session, and eligibility requires it (#263). On flows, `when: sub` restricts activation and execution exclusively to subagent sessions (both OMP and Claude Code), while main sessions skip `when: sub` flows. Like `failed`, `sub` is not a `match:` field, load-time `has:`/`remote~` gating ignores it, and it is allowed at every scope. Flows continue to reject `failed` and `flow:`/`!flow:` at load.
- `flow:<scope>/<id>[#<step>]` and `!flow:<scope>/<id>[#<step>]` — ordinary reflexes only (`inject`, `block`, `ask` subject to §1), across all events (`prompt`, `tool`, `result`, `stop`) and all scopes (`project`, `user`, `pack`, `harness`); load-time `has:`/`remote~` gating ignores it (`project` scope still evaluates it per signal). `scope` must be `project`, `user`, or `pack`; `id` matches `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`; optional `#<step>` matches `[a-z][a-z0-9_-]{0,47}`. At signal time the host passes the settled `ActiveFlowRef[]` (`{ key, step }[]`) of active, unpaused, non-shadow flow frames (excluding `terminal: done`, excluding any stack containing a `state: shadow` flow, and exposing both suspended parent and active leaf child frames in a Director stack). `!flow:` is the logical negation (shadow, paused, and `done` flows count as inactive). Adapters advance/settle flows before rule resolution (using a non-mutating `"prompt"` preview so refused prompts never start flows or disturb `work` correlation) so a flow started or transitioned on a signal gates `when: flow:` on that same signal. Flows reject it at load (`when: flow does not apply to flows`).
- `kind:<role>` — runtime role gate across all events and all scopes on both reflexes and flows (`role` matches `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`; empty or invalid role emits a specific clause diagnostic, never `"unparsable when clause"`). Effective role resolves in precedence: OMP `reflex-bind: kind=<role>` > `REFLEX_KIND` > non-`"main"` `ctx.agent.name` (on OMP). Absent or unknown role evaluates to `false` cleanly without spending `once: session`.
- `model~<regex>` — case-insensitive regex against the runtime model identifier across all events and all scopes on both reflexes and flows (`INPUT_CAP` bounded; `llm:` rejected, 300-char cap with `model regex is <N> chars, cap 300`, ReDoS-safe validator). Model resolves from host event metadata (`input.model` on Claude Code, `TurnEndEvent.message.model` on OMP) or `REFLEX_MODEL` (`REFLEX_MODEL` overrides `state.model` on OMP; `input.model` overrides `REFLEX_MODEL` on Claude Code). Absent model evaluates to `false` without spending `once: session`.
- `env:<name>` — runtime environment gate across all events and all scopes on both reflexes and flows (`name` matches `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`; empty or invalid name emits a specific clause diagnostic), matched against `REFLEX_ENV`. Absent environment evaluates to `false` without spending `once: session`.

A pack marked `when: has:package.json,remote~github\.com/acme/` activates only for repos under that org.

## 4. Defaults

If a key is omitted the runtime fills in:

- `state` → `active`
- `match.field` → `DEFAULT_FIELD[on]`
- `when` → `[]`
- `body` → `""`
- All other frontmatter keys must be present; an absent `on`, `match`, or `do` is a `ReflexError`.

## 5. Precedence

Among active matches in one evaluation:

1. `block` wins. OMP tool refusals report all matching active blocks in load order and spend each delivered once-per-session allowance. Other adapters and events use the first block.
2. `ask` wins next. The first matching ask reflex prompts the user yes/no.
3. `inject` accumulates. Selected bodies are concatenated in load order (project, user, pack, harness; then by id within scope) until `injectBudget` characters are spent; an oversized body is skipped (not truncated) and later, smaller ones may still fit. Selection carries reflex identities (`Verdict.inject` is `Fired[]`), so delivery accounting never infers which rule produced which text.

Shadow reflexes never contribute to the action; they only appear in `Verdict.fired`.

Eligibility (event, load gates, pause, failed flag, root/lane and learned-stop gates) precedes matching. Regex rules and all LLM prefilters are evaluated first. A deterministic block/ask prevents all judge calls. Forecast gates run before judging; eligible LLM candidates are resolved in load order and only validated true decisions enter the ordinary verdict, holdout, once and delivery-confirmation path. Missing, false or unavailable decisions create no fire. Pure `evaluate` receives decisions as inputs and performs no I/O; both hosts and offline tools share the bounded async resolver. Shadow/holdout decisions may supply evidence, never delivery.

### 5.1 Provenance suffix

Every host-visible `block`/`ask` reason the adapter returns or shows — the `tool_call` block/ask refusal reason, the `session_stop` block reason, the input block notify, and the ask confirm dialog body — ends with `\n— reflex <scope>/<id>` (`scope` = `reflex.scope`, `id` = `reflex.id`). The body stays the first line(s), byte-unchanged, so downstream consumers matching the reason's first line keep working. Inject text carries no suffix; it is already delivered with customType `reflex`.

OMP notification failures do not cancel an already-selected prompt block or ask refusal,
their delivery accounting, or the remaining stop evaluation after a flow brake.

## 6. Budget rule

Per event: no more than `injectBudget` characters (~400 tokens at default 1600) of injected body in one verdict. When the budget is exceeded, the runtime keeps a `fired` record but skips adding the body. This prevents a runaway pack from burying the model in its own hints.

With local judging, first reserve selected regex inject bodies. Before request **or cache lookup**, charge the decoded predicate length plus canonical capped/scrubbed signal JSON length and reserve the prospective inject body against the remaining budget. Skip oversized candidates and continue in load order. False/error/timeout still spend judge input, releasing only undelivered body reservations; cache hits cost exactly the same. Explicitly permitted block/ask candidates charge input only, not their reason body. A deterministic guard suppresses judge work entirely. Ordinary regex-only runs keep their original selection and byte-identical evidence.

## 7. Scopes and load order

Four scopes:

- `project` — `<repo>/.reflex/*.md` plus the learned directory (below). Trust-gated.
- `user` — `<home>/*.md` (excluding any `packs/` subdirectory). Auto-trusted.
- `pack` — `<home>/packs/<name>/*.md`. Auto-trusted, gated by `when:`.
- `harness` — `<home>/learned/_harness/*.md`. Auto-trusted learned injects, gated by `when:`, measured across projects (§7.1).

The learned directory is where the runtime writes learned files: `<home>/learned/<project.key>/` by default — outside any repo, so a session never dirties the source worktree. `learnedInRepo: true` (§10) moves it to `<repo>/.reflex/learned/` for repos that want learned rules checked in. Learned files load with `project` scope from whichever location is configured.

`<home>` resolves `$REFLEX_HOME` then `~/.reflex`.

Loading is bounded before content trust is evaluated: one rule file may contribute at most 64 KiB (bytes actually read, not `stat` size). Each trust domain reads at most 4 MiB of rule bytes and visits at most 1,024 directory entries per reload. There are two domains: **project** (the repo `.reflex` and the project learned directory) and **home** (the user directory, packs and harness learned directory). On any excess that domain stops with a visible error, and its later entries are not loaded; rules it read before the cap stay loaded. The other domain is unaffected: a checkout cannot exhaust a budget that unloads the owner's user/pack guards. `LoadResult.stopped` names the stopped domains. The adapter raises a session-start warning (in main and subagent sessions) and lists the stop under `/reflex status`, which also prints the first five load errors verbatim. Non-regular entries (symlinks, FIFOs) and linked project rule directories are rejected with errors; the owner-selected `<home>` itself may legitimately live behind links. `remote~` input is capped at 20,000 characters like any matched field. Regex complexity is bounded at load by the ReDoS-safe AST/NFA validator (§2), and match inputs are bounded by `INPUT_CAP` (20,000 UTF-16 units); concurrent filesystem races remain unresolved.

Pack status digests cover raw deployed files, before parsing or project-specific `when:` filtering: sha256 over sorted, newline-terminated `<filename> <raw-file-sha256>` lines (empty packs hash the empty string). Invalid rules and packs whose clauses all fail still contribute to inventory. If a pack file cannot be safely read or the home-domain scan is incomplete, pack inventory is unavailable for that reload; no partial digest is exposed. Project-domain stops do not affect it. Metadata comes from the existing bounded loader reads, without a second filesystem scan, and failed reloads cannot retain a stale digest.

### 7.1 Harness learned scope

`harness` is `<home>/learned/_harness/*.md`: home-owned learned `once: session`
injects, shadow on creation. Load order is project, user, pack, harness, then id
within each scope. Existing action precedence and injection budgets are unchanged;
curated rules consume budget before pooled lessons. Harness files use the home
resource budget and the same `has:` / `remote~` load gates as user/pack files.

Harness files are auto-trusted because publication is into the owner's home,
not a checkout, matching home-owned user files and published learned packs.
They must still parse as learned injects without machine-specific paths or usernames (`harnessProblem`, #80); flows and guards are not harness lessons.
Publication and mutations retain the existing exclusive-create, reviewed-hash,
canonical-parser and linked-destination protections.

Evidence is pooled in memory from every `<home>/log/<project.key>.jsonl` and its
chronological rotated segments `<home>/log/<project.key>.<ts>-<seq>.jsonl` plus
`<home>/tombstones.json`; raw rows are never copied to another log or directory.
Invocation/session identities stay distinct across logical projects. Root filters
do not apply and harness files carry no lane: learned result hints remain
failure-only but can run in every worktree. Project mining gates and lane
isolation are unchanged.

The pool reader accepts regular project-log files only, groups rotated and
active segments chronologically by logical `project.key` (counting each project
once and keeping a continuous legacy session sequence across segments), caps each
file at 64 MiB and the aggregate at 256 MiB using actual bytes read, and
namespaces explicit and legacy writer sessions by logical `project.key` before
correlating calls (the same grouping applies to `exportHome`). Descriptor reads
stop at the remaining budget plus one sentinel byte. Missing log storage is an
empty pool; an unreadable, oversized or malformed log—or a symlinked, oversized,
malformed or unreadable `<home>/tombstones.json`—makes it incomplete.
These byte caps bound that materialized read only (mining, review, dashboards);
delivery-time verdict reading is chunked and uncapped (below), so harness
delivery never depends on the materialization succeeding. The
incremental verdict reader detects an in-place rewrite through the cursor's stored mtime (a
no-growth change) and a sha256 of the first 4 KiB of consumed bytes; a rewrite that keeps
its inode, preserves those bytes and regrows past the old offset is indistinguishable from
an append without a full re-read.
No harness publication or lifecycle verdict is computed from incomplete evidence,
and live harness playback is suppressed with a diagnostic; other scopes stay armed.

`/reflex distill harness` uses the existing clusters/brief/distilled machinery
against pooled evidence, requiring failures in at least two sessions and preferring
cross-project evidence. Answers live at `<home>/distill/_harness.json`; accepted
answers are shadow creates through normal review. Deterministic argument-delta
candidates use the existing pooled miner, not new mining gates.

Harness shadow promotion and active outcome verdicts use pooled fire/outcome
statistics, with the same thresholds and self-recovery veto as project learned
rules. Active harness injects participate in the deterministic session holdout
(§10.2). Review displays pooled treated/control samples and recoveries.
A verdict delete appends the ordinary tombstone to the invoking project's log
(and syncs `<home>/tombstones.json` if that index already exists); upon log
rotation or segment pruning, `verdict` rows are extracted and persisted
atomically to `<home>/tombstones.json`. Any verdict in the pool or index
prevents the identity from being seeded, distilled, mined or promoted again and
retires an existing active copy everywhere.
Live eligibility checks pooled identities at delivery time, reading only bytes
appended to each project log segment since the previous event (a shrunk or
replaced log is re-read; an unterminated final line waits) plus `<home>/tombstones.json`
when reading `<home>/log`; an invalid row (including a JSON parser
recursion-limit failure), a non-regular file, an unreadable log, one line beyond
4 MiB, or a symlinked, oversized, malformed or unreadable `<home>/tombstones.json`
disables harness delivery exactly as an incomplete full pool would. No per-file
or aggregate byte cap applies to this incremental log read: nothing is
materialized (only verdict identities are kept), reads proceed in 1 MiB chunks
with a partial final line carried across chunk boundaries (slicing at a newline
is always a UTF-8 character boundary), and a process's first call re-scans
existing bytes once — a naturally growing append-only log never disables
delivery. Creates and promotions recheck complete pooled evidence at mutation
time, including after interactive review waits; unchanged target bytes cannot
override a newly recorded verdict. Deleting an unrotated log before any rotation
forgets its unindexed tombstones; once indexed in `<home>/tombstones.json` on
rotation or pruning, retired identities persist permanently across rotations and
segment eviction. Harness capacity and idleness are evaluated over the pooled
scope, never charged to project capacity.

Offline admission remains a time split: training evidence builds candidates,
the first held-out half admits only helpful > 0 and wrong = 0, and the unseen
second half supplies the reported score. It is a proxy, not a live causal result.
Seeds are validated learned files imported as shadow, never active. No command
in development or verification installs into the owner's real Reflex home.

`bun scripts/seed-harness.ts --home <explicit-home> --seed <validated-rule-dir>`
imports previously validated markdown through the shared learned-file contract
and safe exclusive-create path, rejecting pooled tombstoned identities. It also
reads pooled OMP history (`--dir`, `--limit`, `--full`, `--until`) to mine argument
deltas, admits them on validation sessions and reports the unseen test-half
score. `scripts/harvest.ts` and the importer share `src/loop/replay.ts`; neither
forks the offline judge. Current-main #56 verdict semantics are preserved.

### 7.2 Pack manifests (`pack.json`)

Each pack directory `<home>/packs/<name>/` may include an optional `pack.json` manifest (all 12 built-in packs ship with one):

- **Bounded read & exclusion from `.md` digests:** When `<home>/packs/<name>/pack.json` exists, the loader verifies it is a regular file via `lstatSync` (refusing symlinks/FIFOs and voiding `packFiles` on non-regular or unreadable files), reads it via `readBounded` with a 64 KiB per-file cap charged against the `home` domain's 4 MiB aggregate budget, strips an optional UTF-8 BOM, and parses it with `parseStrictJSON` (rejecting duplicate keys, prototype keys `__proto__`/`constructor`/`prototype`, and unknown keys). `pack.json` never enters `packFiles` `.md` SHA-256 digests. Packs without `pack.json` continue to load cleanly.
- **Schema (`PackManifest`):** (machine-readable Draft 2020-12 schema at `schemas/pack.schema.json`; directory matching, dependency resolution, and safe-integer bounds are enforced semantically by the loader)
  - `name` (required): string matching `[A-Za-z0-9][A-Za-z0-9._-]{0,127}` that must match the containing `<name>` directory.
  - `version` (required): strict SemVer 2.0.0 string (`MAJOR.MINOR.PATCH[-pre][+build]`, no leading zeros on numeric identifiers).
  - `description` (optional in schema, default `""`; required non-empty on all 12 built-in packs): string up to 512 chars with no control characters.
  - `reflexMin` (optional, default `"0.0.0"`): strict SemVer 2.0.0 minimum Reflex runtime version, checked against runtime `REFLEX_VERSION = "0.3.0"`.
  - `depends` (optional, default `[]`, max 64 entries): array of `<name>`, `<name>@<semverRange>`, or `<name>@<sourceRef>`. `<semverRange>` supports `*`/`x`, exact `X.Y.Z`, caret `^X.Y.Z` (`^0.2.0` -> `>=0.2.0 <0.3.0`, `^0.0.3` -> `>=0.0.3 <0.0.4`, `^1.2.3` -> `>=1.2.3 <2.0.0`), tilde `~X.Y.Z`, comparators (`>=`, `<=`, `>`, `<`, `=`), and `||`. `<sourceRef>` tags (`file:`, `github:`, `http://`, or `https://` with a non-empty target after the scheme) verify `<name>` is installed without rejecting the source tag as malformed semver.
  - `pairsWithSkill` (optional): skill identifier matching `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`.
  - `corpus` (optional): relative non-escaping file path (no leading `/` or `\`, no drive prefix, no `..` segments, no control characters).
- **Diagnostics & invalid/unsatisfied pack isolation:** Validation runs after the `home` pack scan (even when a later entry or `learned/_harness` hits the `home` budget) and before `checkFlowInventory`, emitting diagnostics into `LoadResult.errors`:
  - Invalid/corrupt/mismatched `pack.json`: `pack.json: <reason>`
  - Incompatible `reflexMin`: `pack <name> requires reflex >= <reflexMin> (current <version>)`
  - Missing dependency: `pack <name> requires missing pack <dep>`
  - Version mismatch / unversioned dependency: `pack <name> requires <dep>@<range>, found <version>` or `pack <name> requires <dep>@<range>, but <dep> has no valid pack.json`
  - Self-dependency / dependency cycle: `pack <name> cannot depend on itself` / `pack dependency cycle: <a> -> <b> -> <a>`
  - Transitive invalid dependency: `pack <name> depends on invalid pack <dep>`
  - Any pack whose `pack.json` fails parsing or dependency/version validation (or transitively depends on such an invalid/unloaded pack) is isolated: its rules and flows are excluded from `LoadResult.reflexes` and `LoadResult.flows` without crashing the host or blocking other valid packs, while valid raw `.md` files remain in `LoadResult.packFiles` (when the home-domain scan completed).
- **Shareable Pack Registry & CLI (`reflex add`, `reflex pack list|verify|remove`):**
  - **Sources:** `reflex add <source> [--sha <sha>] [--ref <ref>] [--home <dir>] [--dry-run] [--yes] [--json]` accepts built-in pack names (`thirdParty: false`), `github:<owner>/<repo>[@<refOrSha>]` tarballs, `file://`/`http(s)://` git URLs (`[@<refOrSha>]`), and local directories (`thirdParty: true`).
  - **Transactional Staging:** Before writing any file to `<home>/packs/` or `<home>/registry.json`, installation stages the pack and recursively resolves `pack.json` `depends`, verifies commit/archive SHAs (`--sha`/`@<sha>`), validates every `.md` rule and flow (`parseReflex`, `inspectFlow`, `checkFlow`, `checkFlowInventory` `E1`–`E7`), and evaluates any declared `corpus` JSONL against pre-quarantine rules. Any failure aborts cleanly with zero partial files on disk.
  - **Mandatory `state: shadow` Quarantine:** Every `.md` rule and flow from a third-party source (`github:`, `file://`, `http(s)://`, or local directory) is rewritten in frontmatter to `state: shadow` (replacing `state: active`, whitespace-padded `state : active`, or omitted `state:`, preserving BOM/CRLF, while invalid states such as `state: enforce` are rejected at load) and re-parsed to assert `state === "shadow"` before writing to `<home>/packs/<name>/`.
  - **Provenance & Non-Clobbering (`<home>/registry.json`):** Written atomically (`0o600` via `atomicHomeWrite`) under `<home>/registry.lock` (refusing symlinks and corrupt JSON without truncation). Tracks `RegistryIndexV1` (`schema: "reflex.registry"`, `version: 1`) with per-file `sourceSha256`, `localSha256`, `writtenSha256s`, and `shadowForced`. Re-running `reflex add` never overwrites user-edited files (`diskSha` absent from `writtenSha256s`); `reflex pack verify` exits `1` on missing, symlinked, or hash-mismatched files or failed manifest/dep/flow/corpus checks; `reflex pack remove` deletes only unmodified Reflex-managed files and preserves user-edited or untracked files.

## 8. Trust

Project-scope files carry trust by content hash. `trust.json` lives at `<home>/trust.json`:

```json
{ "hashes": { "<sha256>": "allow" } }
```

An unknown hash → file skipped, reported as `untrusted` in `loadReflexes()`. A one-keypress acceptance trusts all current project files; subsequent edits re-prompt.

User, pack and harness files are auto-trusted (home-owned). Harness files additionally satisfy the learned-inject contract (§7.1).

### 8.2 Role profiles (`profiles.json`)

Optional role-profile manifests define per-`kind` enforcement constraints (machine-readable Draft 2020-12 schema at `schemas/profiles.schema.json`; platform-specific write-root normalization and root-resolution checks are enforced by `parseProfiles`):

```json
{
  "kinds": {
    "researcher": { "write": "none", "packs": ["git-safety"], "flows": ["pack/citation-check"] },
    "coder": { "write": ["/abs/path/src"], "packs": ["tdd-rail"], "flows": ["pack/tdd-rail"] }
  }
}
```

- `<home>/profiles.json` is auto-trusted; `<repo>/.reflex/profiles.json` is hash-trusted via `trust.json` (`UntrustedProfile` surfaces in `status` and is approved by `trust`). Both use bounded regular-file reads (64 KiB cap, symlinks refused, strict duplicate-key-free JSON parsing).
- When both are valid and trusted, project entries override user entries **per kind** (`kinds: { ...user.kinds, ...project.kinds }`). Malformed files or invalid `write` roots emit a diagnostic and are ignored without blocking valid `.md` rules or flows.
- `write`: `"none"` (`{ roots: [] }`) or `1..8` absolute, `~/`, or project-root-anchored `$ROOT` / `$ROOT/<subpath>` paths validated identically to §12.1 `reflex-bind: write=` (expanding `~/` against the OS user home directory `os.homedir()`, expanding `$ROOT` against `project.root` while refusing `..` escapes outside `project.root`, matching `outsideOf`, and rejecting filesystem roots such as `/`, bare relative paths, and Win32 device namespaces). Enforced via `outside` on both OMP and Claude Code when no subagent `reflex-bind: write=` overrides it.
- `packs`: allowlist of pack names (`[A-Za-z0-9][A-Za-z0-9._-]{0,127}`). When present on the active `kind`, only rules and signal-start flows from listed packs (plus any flow keys explicitly listed in `flows`) are eligible; `project`, `user`, `harness`, and `start: parent` child flow definitions remain available.
- `flows`: list of `<scope>/<id>` flow keys. Listed flows remain eligible regardless of `packs`, and any listed `start: parent` flow activates automatically once per session (both in main sessions and in role-pinned subagent sessions, without resetting active or completed runs across restores or hook re-entries).

### 8.1 Applying mutations

Lifecycle mutations (`promote`/`demote`/`delete`) act only on the exact bytes that were reviewed: the file's current sha256 must equal the reviewed hash or the proposal is skipped, never overwritten. A missing target is skipped (not a performed mutation). Replacement content is validated with the canonical parser and staged beside the target before the rename; CRLF and every unrelated byte are preserved. Creates are exclusive (`wx`): an existing destination — trusted or not — is never clobbered, and created files must parse and start `shadow`. Valid destinations are `<root>/.reflex/*.md`, the configured project learned directory (§7), and the explicit home harness directory (§7.1); creates are learned-only. Allowed directories come from the caller's configuration, never a proposal path, and out-of-repo learned storage needs no project `.reflex`. Linked directories (symlinks/junctions) and paths resolving outside the allowed parents are rejected. Each attempt reports an outcome: `applied` (with the new hash), `skipped` (stale/missing/conflict/out-of-boundary), or `failed` (I/O error). A project write whose trust entry could not be recorded is reported applied-but-not-approved. Pre-write hash verification is not a filesystem compare-and-swap against a concurrently acting process; that residual race is accepted.

Learned storage is in-project only when its path is contained within the project's `.reflex` directory (using either the configured or canonical project-root spelling). An unrelated `.reflex` segment in `<home>` does not require a project rule directory.

## 9. Log shape

Session rows explicitly identify `host` for bundled hosts (`omp`, `pi`, `claude-code`, `codex`, `antigravity`, `hermes`, `openclaw`), optionally `hostVersion` (valid launcher numeric version only), and `hostRulebook` (full lowercase SHA-256 of normalized bundled source).

Record-fact intake adds only optional fields on existing flow rows: `job?: string` and `intake?: "tool-result" | "async-result" | "source"`. `call` always names the original admitted call. Source facts carry source intake, with job when asynchronous; no new row kind/event or fabricated fired row is introduced.

Append-only JSONL at `<home>/log/<project.key>.jsonl`. `project.key` is the 12-hex sha256 of the normalized `remote ?? root`. When an append to `<project.key>.jsonl` would exceed `MAX_LOG_BYTES` (or append when already `>= MAX_LOG_BYTES`) (16 MiB, `16 * 1024 * 1024`) on a non-empty log, the runtime rotates it under `<home>/log/<project.key>.rotate.lock` to `<home>/log/<project.key>.<ts>-<seq>.jsonl` (a 13+-digit epoch ms timestamp and 4+-digit monotonic sequence that sort chronologically before `<project.key>.jsonl`), recreates `<project.key>.jsonl` (`0600` exclusive), and retains at most `MAX_LOG_FILES` (default 4: 1 active plus 3 rotated segments, ~64 MiB max per project). Oversized pre-rotation logs (`> MAX_LOG_BYTES`) are stream-split on newline boundaries into `<= MAX_LOG_BYTES` segments (emitting any single line exceeding `MAX_LOG_BYTES` in its own segment). Before renaming or pruning any segment, all `verdict` rows are extracted and atomically merged into `<home>/tombstones.json` (`{ version: 1, tombstones: [{ identity, project, reflex, hash, reason, ts, root?, session? }] }`, deduplicated by `(project, identity, normalizedRoot)` and bounded by `MAX_TOMBSTONES_BYTES = 16 MiB`, serialized under `<home>/tombstones.lock` via owner-only atomic replace). If `<home>/tombstones.json` is symlinked, corrupt, oversized, or cannot be safely updated, rotation never overwrites it, never throws into the host, and never deletes verdict-bearing segments. The byte caps of §7.1 bound only the materialized pool read, never delivery-time verdict reading. Rows:

```ts
{ ts, kind: "session", project, active, shadow, host?, session?, root? }  // host: "omp" | "pi" | "claude-code" | "codex" | "antigravity" | "hermes" | "openclaw"; legacy headers may omit it
{ ts, kind: "prompt", text, session?, root?, thread?, task?, agent?, parent? }
{ ts, kind: "stop",   text, sourceTruncated, session?, root?, thread?, task?, agent?, parent? }
{ ts, kind: "end", session, root?, journalBytes?, journalEntries?, tokens_in?, tokens_out?, cost_usd?, cost_basis?, elapsed_ms?, model? }
{ ts, kind: "tool",   tool, command?, path?, args?, call?, retry?, replay?, session?, root?, thread?, task?, agent?, parent? }  // retry/replay: OMP held writes, below
{ ts, kind: "result", tool, error, text, call?, session?, root?, thread?, task?, agent?, parent? }
{ ts, kind: "fired", reflex, hash, event, action, shadow, delivered, snippet, call?, holdout?, session?, root?, thread?, task?, agent?, parent? }
{ ts, kind: "override", reflex, hash, root? }
{ ts, kind: "verdict", reflex, hash, identity, reason, session?, root? }
{ ts, kind: "flow", flow, hash, event, step?, facts?, delivered?, reason?, call?, err?, session?, root?, thread?, task?, agent?, parent?, disposition?, stackRoot?, depth?, child?, terminal?, yieldOwner?, forceStage? }  // §13.8; additive fields only
```

**Held writes (OMP).** A refused tool call carrying a payload (`content` or `input` text, or an `edits` array) is held under an 8-hex id named in the refusal. A later call of the same tool with any top-level text argument exactly `reflex:replay <id>` is evaluated and, when admitted, executed as the held input; a still-refused replay keeps its id. An unknown or other-tool id is refused, never executed literally. Holds are per binding and in memory (at most 16, oldest dropped). A `tool` row carries `retry: true` when the same tool and targets were refused earlier in the writer session and not admitted since, and `replay: <id>` when it served a hold; a session's count of `retry` rows is its refused-then-retried writes.

Terminal usage is optional, whole **writer-segment** telemetry on `end` only; no new row kind or intermediate telemetry row exists. `tokens_in` includes uncached, cache-read and cache-write input exactly once; `tokens_out` is generated output. Aggregate input already including cache is never increased again; `totalTokens` alone cannot establish either split. `cost_usd` is a complete host-reported USD total, with `cost_basis: "estimate"` for catalog-calculated prices; untagged legacy totals mean actual charges. `"actual"` explicitly marks actual charges and `"mixed"` labels a sum containing different bases. Missing charges/prices make that dimension absent; explicit reported zero is valid. No runtime rate table is introduced. `elapsed_ms` includes idle, pauses and tool waits. `model` is provider-qualified only when every measured assistant message has the same known model; it is never a price source. Every dimension requires complete coverage independently.

Readers reject present nonfinite/negative numeric fields; tokens and elapsed must be safe integers. Model identifiers match `^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$` and survive secret scrubbing unchanged. Writers omit invalid observations, never coerce numbers, truncate identifiers or repair them. Valid numeric fields survive field capping unchanged. Other row kinds give these names no meaning; legacy rows remain unchanged. Identical terminal totals for one project/writer count once; conflicting totals make its usage unavailable without changing recovery. Missing own `end` means unmeasured; another writer cannot close the segment.

`cost_basis` accepts only `"actual"`, `"estimate"` or `"mixed"` and requires a valid `cost_usd`; writers omit invalid basis/cost observations. The design extends the original actual-charge-only model to retain explicitly labelled OMP catalog estimates. Aggregated arm usage carries the basis, becoming `"mixed"` if actual and estimated observations are combined. Reports always label estimated/mixed means and deltas, never silently combine them as actual charges.

OMP collects the selected branch's completed assistant messages by stable session-entry identity at `turn_end`, replacing revisions, never summing duplicate events. Writer binding establishes an inherited-history high-water mark. Navigation/switching resets the collector and writer; delayed callbacks cannot charge another writer. Only the selected branch snapshot is billed, not snapshot plus payload. Duration uses a monotonic clock from binding to shutdown. Supported OMP `usage.input` excludes cache, so `cacheRead`/`cacheWrite` are added once. Its catalog-computed `usage.cost.total` is retained as `cost_usd` with `cost_basis: "estimate"`, never represented as an actual charge. Hosts lacking stable identity/complete usage omit the affected total.
OMP session headers explicitly write `host: "omp"`, writer `session`, and project `root`; vanilla Pi writes `host: "pi"`, Claude Code writes `host: "claude-code"` (§14), and Codex CLI writes `host: "codex"`. Initial binding and every navigation writer rotation emit a provenance header. Navigation does not manufacture an `end` for the abandoned writer. Counts-only export (§10.5) requires unambiguous explicit writer-session runtime provenance; legacy headers without it are not assigned a runtime by filename.

Signal rows (`prompt/tool/result/stop`) may additionally carry `judges?: JudgeTrace[]` and `forecast_checks?: ForecastCheck[]`, each at most 40 entries in load order. `judges_truncated:true` marks omitted later judge diagnostics without changing evaluation. Omit metadata entirely when unused. Judge traces contain only `{hash,signal_hash,status,elapsed_ms,cached,model?,tokens_in?,tokens_out?,cost_usd?}`; status is `true|false|disabled|disallowed|timeout|error|budget|prefilter`. Hashes are lowercase SHA-256, elapsed/token counts nonnegative safe integers, USD finite nonnegative, and model identifiers match `^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$` without changing under scrubbing. Non-attempt statuses (`prefilter/disabled/disallowed/budget`) have zero elapsed, cached false and no usage. Unknown/invalid trace fields invalidate the row. No predicate, raw response, reasoning or added signal text is logged. Resolve before the signal's single append, then append ordinary fires in signal-before-fire order; negative attempts never increment fire/outcome counts. Existing readers ignore these additive fields; no new row kind exists.

Forecast checks are `{hash,flow_hash,step,state_hash,status,expected_value_usd?}` with SHA-256 hashes, status `pass|below|unavailable`, and finite (possibly negative) expected value only for fully measured comparisons. They neither mutate facts nor add flow snapshot fields.

Signal rows (`prompt/tool/result/stop`) may additionally carry `judges?: JudgeTrace[]` and `forecast_checks?: ForecastCheck[]`, each at most 40 entries in load order. `judges_truncated:true` marks omitted later judge diagnostics without changing evaluation. Omit metadata entirely when unused. Judge traces contain only `{hash,signal_hash,status,elapsed_ms,cached,model?,tokens_in?,tokens_out?,cost_usd?}`; status is `true|false|disabled|disallowed|timeout|error|budget|prefilter`. Hashes are lowercase SHA-256, elapsed/token counts nonnegative safe integers, USD finite nonnegative, and model identifiers match `^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$` without changing under scrubbing. Non-attempt statuses (`prefilter/disabled/disallowed/budget`) have zero elapsed, cached false and no usage. Unknown/invalid trace fields invalidate the row. No predicate, raw response, reasoning or added signal text is logged. Resolve before the signal's single append, then append ordinary fires in signal-before-fire order; negative attempts never increment fire/outcome counts. Existing readers ignore these additive fields; no new row kind exists.

Forecast checks are `{hash,flow_hash,step,state_hash,status,expected_value_usd?}` with SHA-256 hashes, status `pass|below|unavailable`, and finite (possibly negative) expected value only for fully measured comparisons. They neither mutate facts nor add flow snapshot fields.

On navigation, the usage inherited-history mark uses the same selected-branch snapshot as flow and spend restoration. A failed restoration does not certify a new usage binding.

Prompt rows follow the host's two-stage model: `input` fires once per submission at ingress (interactive/RPC only) and `before_agent_start` fires when the batch is dequeued (including queued/steer batches that never passed ingress). One logical prompt yields one prompt row and at most one fire record per matching reflex: a prompt guarded at ingress is bridged to its dispatch, and an `ask` approved at ingress is excluded from dispatch action selection so it cannot suppress that prompt's injections. Dispatch-only prompts log at dispatch. Pause stops all actions (injections, guard UI, learning writes) but not logging.

After each approved OMP `ask`, ingress re-resolves the remaining rules against the current active flow context and enforces any newly selected `block` or `ask` before dispatch. Each approved guard is excluded from subsequent selection for that input.

If main or subagent prompt dispatch selects a `block`, Reflex calls OMP's native `ctx.abort()` during `before_agent_start`, before starting a prompt flow or returning an injection. The host drops the preparation before it commits but supplies no dispatch receipt, so the fire is logged without delivery or allowance spend. A dispatch-only `ask` is not presented and does not abort; it suppresses Reflex flow starts and injections and also logs without delivery. Subagents evaluate prompt guards at dispatch but do not deliver ordinary prompt injections. An unrecognized prompt-veto capability neither evaluates nor starts or injects prompt flows.

The stop-rule `tools` window resets at root `before_agent_start`, not `input`:
queued or rejected input must not erase the still-running submission's tool history.
Subagent dispatch does not reset a root context's window; all model rounds in the
current dispatched submission contribute until its stop evaluation.

OMP reconstructs the session tool-call count and ordered `session_tools` lines
from assistant `toolCall` blocks in the full selected journal, including blocked
attempts. Compacted model messages and summary text are never the source of this
state; branch navigation drops abandoned calls instead of unioning limbs.

The ingress-to-dispatch bridge compares trimmed prompt text, so leading/trailing whitespace (including a submission newline) does not duplicate prompt rows or shadow-fire evidence.

Prompt injections are returned from `before_agent_start` as a hidden `reflex` message for the live turn, not queued for the next turn. Delivery rows and allowances are committed only when `message_start` confirms the matching custom message was accepted; cancelled preparations never spend. A source-base retry reuses that submission's prepared result without logging or spending twice. A retry is only valid while the host still has that submission in flight: an `input` event arriving while the host is idle (`ctx.isIdle()`; a host without it never retires here) retires the cache, so a preparation the host cancelled before `message_start` is never replayed to a later submission of the same text; an input queued behind a running prompt leaves it intact. A resubmission that skips `input` (an extension's `sendUserMessage`) is indistinguishable from a retry, so reuse additionally requires the enabled rule and loaded flow hashes to equal those the result was computed from; any edited, newly trusted, untrusted or toggled file recomputes. With an unchanged set the reused result is exactly what recomputation would deliver, and the cancelled preparation's prompt row stands for the submission. Session navigation clears pending receipts; pause/resume invalidate the retry cache. Acceptance does not depend on `agent_start`, so it also covers batches dequeued during a live loop.
Session and branch navigation also rearms turn-scoped allowances before the first dispatch; session-scoped allowances still follow the selected branch's durable entries.
Live model compaction is not navigation or a turn boundary: it preserves turn
inject spends, the stop-inject allowance, producer bindings and Bash overlap
tracking. A fresh factory uses normal restart turn-epoch semantics.

Shadow and budget-excluded fires are recorded during preparation, even if the host cancels it. Only selected injections wait for acceptance, and the receipt logs only those rows; ingress and retry caches never duplicate already-final evidence.

Learning correlation: `call` (the host's toolCallId) plus `session` (the writer's session id) identify one invocation; the log file is shared by every session on the project, so neither field alone is a key. Result-fix mining attributes a failed command and a successful fix only through this identity — a call without a result (blocked, never executed) is never named as a fix. Legacy rows without `call` stay readable and still support correction learning (semantic adjacency within one writer session), but produce no result-fix evidence: skipping beats guessing. Proximity windows are measured over semantic rows (prompt/tool/result) only; `fired`/`override` metadata never occupies a slot, and adjacency never crosses a writer-session boundary.

Session switches rotate the writer identity and append a new session boundary. Initialization clears cached pending proposals before binding project state, including when initialization fails. New `fired` rows carry the writer identity directly, so another process's intervening boundary cannot reattribute a delayed guard delivery. ID-less legacy fire attribution remains best-effort. On start, switch, branch, or tree navigation, `tool_calls` is rebuilt from `toolCall` blocks in assistant messages on the selected host session branch, so abandoned calls do not satisfy a stop threshold.
OMP reads one branch snapshot for spent allowances, tool-call counts and flow restoration.
Spent allowances and tool-call counts are committed only after flow restoration returns.

Worktree isolation: because `project.key` hashes the remote, two worktrees of one remote share a single log file. Prompt, tool, and result rows carry `root` — the worktree that wrote them (normalized for comparison: backslashes → slashes, trailing slash stripped, lowercased on win32). Learning in one worktree ignores rows whose `root` differs from its own; legacy rows without `root` are still mined.

`root` deliberately retains the normalized local worktree path: it is the lane/ownership discriminator and is not home-path-scrubbed into a portable alias. Consequently even scrubbed logs can disclose private checkout paths. Keep them local and redact exports separately; never treat the free-text scrubber as log anonymization.

**Work correlation (`thread`, `task`).** When `workPattern` (§10) is set, each writer
session holds an optional *work binding* `{thread, task?}`. Every `prompt` evaluates the
pattern against its text as the host delivered it (untrimmed, even where the logged row is
trimmed): the first 20,000 UTF-16 units (the evaluator's input cap), before scrubbing and the
300-unit field cap. Only the **first** match is considered. It
sets the binding when its `thread` value, and its `task` value when that group
participated, are both valid; otherwise the prompt binds nothing and later matches are
not searched. When the prompt is longer than 20,000 units, a match, or a `thread` or `task`
capture (a lookahead capture can end past its match), that ends inside the
last 256 units of the window also binds nothing, because the window may have cut an id
into a different valid id (`thr_abcdefghij` into `thr_abcdefghi`); valid values are at
most 128 units each, so patterns whose optional tail after `thread` spans at most 256
units cannot be cut into a wrong binding. A prompt that binds nothing leaves the binding
unchanged, so follow-up prompts in the same task need not repeat the id. A new binding
replaces the old one whole: a match without `task` clears the previous task. The binding is cleared whenever the writer identity rotates
(§9), and it is never inherited by another writer session, sub-agents included.

Rows written while a binding is held carry `thread`, and `task` when the binding has one.
The prompt row that sets a binding already carries it. Pause does not affect binding
(logging continues while paused). A **valid value** matches
`^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$` and is left unchanged by the scrubber (§10
privacy). Any other captured value binds nothing: a failed match is never repaired,
truncated or partially bound.

Readers: a `thread` or `task` that is present but is not a valid value, or a `task`
without a `thread`, makes the row invalid (the pool is incomplete, as for any malformed
known field). Absent fields mean "unbound", never "unknown task". Rows written before
this change, and rows written with no pattern configured, are unbound. Mining, delivery,
holdout, outcome scoring and lifecycle review ignore both fields. They are correlation
metadata for external joins, not evidence, and `/reflex report` does not group by them.

Like `root`, the values are identifiers, not free text. They are not home-path scrubbed
and may name private ledger ids, so keep logs local and redact exports separately.

**Subagent identity (`agent`, `parent`).** A subagent writer stamps `agent` (its host agent id) and, when the host reports one, `parent` (the parent agent id) on every `prompt`, `tool`, `result`, `fired`, `stop` and `flow` row it writes: OMP uses `ctx.agent.id` and `ctx.agent.parentId`; Claude Code uses the hook's `agent_id` and writes no `parent`. Main sessions write neither, and children still write no `session` row. Values obey the work-correlation valid-value rule above, and `parent` appears only beside a valid `agent`; readers reject a present invalid value, or a `parent` without an `agent`. The fields are evidence only: mining, learning, lanes, delivery, holdout and outcome code ignore them.

Harvest replays (`scripts/harvest.ts --work-pattern <source>`, `loadOmpHistory`'s `workPattern`)
bind exactly as a live writer would: the pattern runs on each prompt's original text, before
scrubbing and the field cap, rows are stamped in the order the replay emits them (including the
synthesized `stop` rows), and every session header starts unbound. Without the option, harvested
rows are unbound. An invalid `--work-pattern` is refused before any history is read.

A change of `workPattern` takes effect at the writer's next logged row, in every host: that row,
and every row after it, is stamped by a binding that starts empty under the new pattern. A change
that is reverted before the writer logs any row is never observed, so the binding held under the
restored pattern continues; no row was written under the other pattern, so no row is misattributed.

The Claude Code host (§14) binds like OMP. Each hook is its own process, so the binding a prompt
sets is journaled (§14.1, with the pattern it was bound under) and restored by the writer's next
hook. Only an entry since the writer's last start counts, so a resumed session (its first event
after its `end`) starts unbound. An observed pattern change is journaled as a reset, so returning
to the earlier pattern later does not revive its binding. A journaled binding that is not valid is
ignored.
Subagent hooks write under their own writer id and journal and receive no prompt, so their rows
are unbound.

**`stop` and `end` rows (unneeded-stop evidence).** A `stop` row is the final assistant message of one evaluated stop, written once per evaluation (also when nothing fires and when paused, like prompt rows; never for sub-agents). Its `text` is scrubbed and keeps the **last** 300 UTF-16 units (an offer ends the message; the head cap other fields use would discard it). `sourceTruncated` is required, always present and boolean: true iff the source (or its scrubbed form) exceeded 300 units, derived by the writer from the lengths (a caller can only add to it, never understate it). It is deliberately not the shared `truncated` field-cap metadata, which a stop row never carries (the tail cap runs first). A row whose `text` is not a string or whose `sourceTruncated` is missing or non-boolean is an invalid row: a pool containing one is incomplete. A `stop` row from a clipped message is **never mining evidence** (the miner cannot see the whole message, so it cannot apply the whole-message exclusion); harvest synthesizes the same row for each turn's final prose message (a message with a tool call is not final; any later assistant text replaces it), placed before the next prompt, so history mines like a live log. An `end` row is the writer's explicit session end: `session` is **required** (a missing or non-string session is an invalid row), attributed to the actual writer whose episode ended, and idempotent in effect. It is the only row, besides the session's own prompt, that closes a pending stop episode (§10.2); another writer's rows, another session's end, or the end of the input never do.

`args` on a tool row holds the invocation's **top-level argument key names only** — sorted, never values, so no privacy or size risk — capped at 32 keys of at most 40 chars each (longer keys are dropped; the 32 kept are the sorted first). It is omitted for non-object arguments, empty key sets, and all legacy rows: pre-deploy logs and rows without it are unreadable as key sets, and miners treat a missing `args` as unobservable rather than empty. The adapter extracts it (`argKeys`), pinned by `conformance/args.jsonl`; harvest backfills it from stored `toolCall.arguments`, so mined argument-delta evidence (§10.1) reaches back into history that predates the field.

## 10. Config

`<home>/config.json` (optional). Merged onto `DEFAULT_CONFIG`:

```ts
const DEFAULT_CONFIG = {
  autonomy: "inject-only",
  learnedWrites: "review",
  learnedInRepo: false,
  injectBudget: 1600,
  maxActive: 40,
  promoteAfter: 3,
  pruneAfterDays: 30,
  demoteOverrideRatio: 0.5,
  holdout: 0.2,
  outcomeMinSamples: 5,
  maxStopBlocks: 5,     // §13.6
  flowStuckAfter: 3,    // §13.6
  workPattern: "",      // §9 work correlation; "" = off
  llmJudgeEnabled: false,
  llmJudgeLocalUrl: "",
  llmJudgeModel: "",
  llmJudgeTimeoutMs: 250,
  llmJudgeAllowBlocks: false,
  forecastFile: "",
};
```

Invalid values fall back per key; the file is never fatal. `injectBudget`, `maxActive`, `promoteAfter` and `pruneAfterDays` require integers ≥1; `demoteOverrideRatio` is finite in [0,1]. Holdout, outcome sample and flow-brake bounds are specified below.

**Local judge opt-in.** Only home config enables judging. URL must be absolute `http:` with literal `127.0.0.1` or `[::1]`, explicit port and no credentials/query/fragment; a path is permitted. DNS (including `localhost`), remote IPs, redirects and proxy routing are forbidden. Model uses the identifier grammar above; enabled without valid URL/model is unavailable with local status. Timeout is an integer 1–1000 ms for the **entire event**, sequential candidates sharing its deadline; cancel at expiry, never retry or use remote fallback. Responses after writer/navigation/config-generation/pause/cancellation changes are discarded. `llmJudgeAllowBlocks:false` forbids both block and ask requests. Even when allowed, timeout/error is no match, never a refusal; deterministic safety guards are unchanged.

The local protocol is POST `{version:1,model,predicate,rule_hash,signal_hash,signal:{event,fields}}`. Only defined allowlisted event fields are sent, capped at 20,000 UTF-16 units and secret-scrubbed. Predicate and signal are separate data, without tools/files/environment/conversation access. Response is at most 8 KiB: `{match:boolean,model?,tokens_in?,tokens_out?,cost_usd?}` with no extras, matching model and validated usage. No returned text can inject, execute or update facts. A local server is trusted to see this capped data only after explicit opt-in; no credentials are loaded.

`signal_hash` hashes canonical JSON `{event,fields}`, sorting field keys after capping/scrubbing and omitting absent fields. Cache valid true/false only, keyed by rule hash and signal hash in the current writer/model/URL generation; FIFO maximum 256. Never cache errors/timeouts. Generation rotates on navigation, config reload and pause/resume. OMP holds the cache in its live binding; CC journals only `{writer,generation,hash,signal_hash,match,model}` as `dev.reflex.judge`, rebuilding the newest 256 for its current generation. These custom entries are not LogRows or flow snapshots.

**Offline predicates.** Headroom/Phase B accept explicit `--judge <captured-decisions.jsonl>` or `--judge-local <url> --judge-model <id>`. Captured rows contain `{rule_hash,signal_hash,match,model}` and optional validated usage; conflicting duplicate keys fail. No option means unscorable, not retire; clipped or missing inputs remain unscorable. Local offline calls share protocol/limits/cache without enabling runtime config. Replay artifacts record model and captured-file digest. Tests use captured/stub judges only, never a real network.

Tool log argument names `content`, `new_string`, and `new_source` reveal omitted written text. LLM predicates over those incomplete tool signals remain unscorable even with an explicit local or captured judge.

For example: `bun scripts/headroom.ts --rules <dir> --log <log-dir> --judge <decisions.jsonl> --json` or `bun scripts/headroom.ts --rules <dir> --log <log-dir> --judge-local <url> --judge-model <id> --json`. Admission-only replay rejects judge options because it has no signal inputs. Base-rate `score` accepts the same judge options. JSON artifacts retain `judge.models` plus `decision_file_sha256` for captured input, never local paths or endpoint URLs.

**Forecasts (§10.2).** `forecastFile` is empty or an absolute local home-selected path. Reload reads at most 4 MiB from a regular non-symlink file; reject schema/version mismatch, duplicates, invalid numeric relationships or states inconsistent with loaded flows. Failed reload clears old forecasts, never retaining stale evidence.

Claude Code-only: the hook runtime reads `claudeCodeJournalDays` (whole number of days ≥ 1, default `14`, anything else reads as the default) — the idle age after which session journals are swept (§14.1). It is not part of the shared `DEFAULT_CONFIG`; OMP ignores it.

`workPattern` is a matcher source in the shared dialect (§2: case-insensitive, no `m`
flag, at most 300 characters) with a named group `thread` and an optional named group
`task`, each used at most once, no other named group, and no `field~` prefix (it is a
bare regex source, not a `match:` value). A value that is not a string, does not parse
in the shared dialect, starts with a `field~` prefix, or breaks those group rules falls
back to `""` (off), like any invalid key. Example for a ledger that writes
`<acme_task ref="thr_x/key">`, bare `thr_` ids, or a `ACME_THREAD=… ACME_TASK=…`
preamble:

```text
\b(?<thread>thr_[A-Za-z0-9][A-Za-z0-9_-]{7,63})(?:(?:/|\s+ACME_TASK=)(?<task>[A-Za-z0-9][A-Za-z0-9._-]{0,63}))?
```

`sessionBoundPatterns` (`string[]`, default `[]`) extends the miner's built-in generic
session-ID heuristics (`--from`, `--thread`, `--task-id`, `--dispatch-id`, `--terminal`,
and `term_`/`thr_`/`task_`/`ctx_`/`run_` handles) with host- or workflow-specific
case-insensitive regex sources (§10.1) so session-plumbing commands never leak into
learned rules. Valid entries are compiled and evaluated by a linear-time,
backtracking-free Thompson NFA matcher over the case-insensitive UTF-16 regular subset
(without lookarounds or backreferences). Each entry must be a non-empty string at most
300 characters long, without a `field~` prefix, valid in the shared dialect (§2),
must NOT match the empty string `""` (preventing a broad pattern from disabling all
mining), and must pass compile-time state-budget bounds and Product-NFA ($G^2$)
ambiguity checks (rejecting lookarounds, backreferences, inline flag modifiers,
possessive quantifiers, state-budget overflows, and EDA/IDA backtracking-prone
quantifier ambiguity); invalid or rejected entries are dropped, non-arrays fall back
to `[]`, and at most 64 valid entries are retained.

`learnedInRepo` moves the learned directory (§7) into the repo (`<repo>/.reflex/learned/`) so learned rules can be checked in; the default keeps them in `<home>`, outside any worktree.

`autonomy` controls what happens during `/reflex review`:

- `review`       — no auto application. The user sees proposals and applies by hand.
- `inject-only`  — inject transitions may auto-apply; learned stop-block creation/promotion and ordinary guard changes still need review. A learned stop-block verdict delete may auto-apply because removing measured harm is the safe direction (§10.2).
- `auto`         — all non-create proposals auto-apply.

`learnedWrites` is publication consent for mined candidates, separate from action autonomy: `"review"` (default) means `/reflex learn`, turn-end learning, and shutdown NEVER write learned files — candidates stay pending until published through `/reflex review`, which shows the full candidate body and destination first. `"auto"` allows automatic creation (into the configured learned directory, §7), but only under an autonomy level that permits it; `autonomy: "review"` blocks everything regardless. This is a deliberate compatibility change: unattended publication became opt-in. Existing learned files are untouched.

Privacy disclosure: logs capture prompts, commands, stop text and results, heuristically scrubbed before field caps. Known credential token families, bearer strings, secret-shaped environment assignments and the exact flags `--api-key`, `--auth-token`, `--client-secret`, `--db-password`, `--password`, `--access-token`, `--token` have their values redacted, including quoted and escaped flag values (backslash and PowerShell backtick; `conformance/scrub.jsonl`). Free-text home paths become `~`; the ownership `root` field deliberately does not (§9). Scrubbing is idempotent, not a guarantee against arbitrary secrets. New log files are exclusively created owner-only on POSIX where supported; an intervening creator is not truncated. Windows ACL coverage is not claimed and permissions are not retroactive. Review/redact logs before sharing; prefer env-var references over values. `/reflex pause` stops actions, not capture.

`maxActive` caps active project reflexes. `review` plans against the projected set: evidence-based removals (delete/demote) free real slots, and promotions are admitted only into capacity that survives projection. When the set is already over the cap, the lowest-fire actives are proposed for demotion (deterministic ties by id) — these remain proposals pending autonomy or the user. At cap with no removal scheduled, promotions are deferred (never churn an incumbent out for a newcomer). `autoApply` applies removals first and admits promotions only into slots actually freed — a demote filtered out by autonomy or a failed delete never opens a slot. `promoteAfter` is the number of distinct writer sessions with a shadow fire (without override) needed for promotion. `pruneAfterDays` is the idle threshold for delete proposals. `demoteOverrideRatio` is the override-rate threshold for demoting an `ask` to `shadow`, measured over PRESENTED asks (minimum 4): only `delivered: true` ask rows count — no-UI auto-refusals and shadow matches are not presentations, so they cannot dilute the ratio. `block` reflexes never accrue overrides and are therefore never demoted by evidence; delete them or switch them to `ask`. `holdout` is the share of writer sessions in which an active learned inject is withheld to measure it (§10.2; `0..0.5`, `0` disables). `outcomeMinSamples` is the per-arm session count outcome verdicts require (§10.2).

Lifecycle scope and trust rules:

- Project `review` judges **project-scope reflexes only** against one project's log. Harness review invokes the same lifecycle machinery against pooled logs, judging harness scope separately (§7.1). User/pack reflexes are never promoted, demoted or deleted on these passes. `review` without an explicit project root is lifecycle-only: no mining, no create proposals.
- With an explicit worktree root, lifecycle statistics for local rules use only `fired`/`override` rows whose normalized `root` matches it. Foreign and rootless legacy evidence cannot promote, demote, preserve, or rank a separate local copy. Default home-scoped learned files are one shared physical object per project key, so their lifecycle retains project-wide history; `learnedInRepo: true` files use local evidence. Rootless legacy semantic rows remain usable for mining.
- Files the runtime writes itself (`create`, `promote`, `demote`) are trusted by their new sha256 at write time, with per-proposal outcomes as defined in §8.1. This is an explicit transition for the runtime's own writes; a project file changed by anything else still needs `/reflex trust`.
- Learned candidates carry one canonical identity — event, effective match field, final regex source, body — used for both deduplication and the filename digest (`<word-slug>-<16 hex>.md` under the configured learned directory, §7; the slug is decoration). Same body with a different matcher, or same matcher on a different field, yields distinct files; identity ignores filenames, so legacy learned files are recognized without renaming. A candidate whose rendered matcher cannot be parsed (e.g. an overlong escaped token) produces no candidate at all — never a sliced or broadened matcher. The written file ends with a data-only provenance footer (`<!-- reflex: learned <iso-time> · project=<key> · tool=<tool> · sig=<signature> -->`); the loader strips it from `body`, so it never injects and never enters the identity.
- Evidence counting: promotion counts **distinct writer sessions** with a shadow fire, not fires — one session that hits the same error eleven times is one vote. Session-less legacy fire rows count one unit each, so pre-session logs keep their old meaning.

### 10.1 Mining

Mining is deterministic (no model) and proposes shadow `once: session` rules: injects for ordinary patterns, or the tightly gated learned stop block below. Failure/fix pairing uses invocation identity (`call` + writer `session`); stop pairing uses its own stop/prompt/end evidence (§9). `src/loop/learn.ts` is the public seam; implementation lives under `src/loop/learn/`, and the offer vocabulary in `src/loop/offer.ts` is shared with the G4 counter.

| Pattern | Evidence | Candidate |
|---|---|---|
| fix | same tool + error signature ≥2×, then within 3 own-session rows a successful call of that tool; otherwise (the agent investigated first) a failing command re-run that passes, or fails with a NEW signature, within 24 own-session rows, naming the last related successful same-tool call before that retry (a same-signature retry failure discards earlier candidates; no such retry, no fix). A passing retry after several distinct related commands with no retry between them proves a sequence, not the last command: credit goes to a candidate whose own retry already ended the same signature elsewhere in the log, and never to a compound or synthesized command (#43). A narrowed rerun of the same failing test runner — a node id, a test file, or a `-k`/`-t`-style filter, compared after stripping env/launcher prefixes, output-only flags, and one trailing read-only filter pipe — only verifies a fix and is never named; recovery keeps the earlier genuine remedy | `on: result` — "Last time this error was fixed by: `<fix>`" |
| path fix | same signature ≥2× from a path tool (no `command`, e.g. `edit`), then within 6 rows another tool touches the same file and itself succeeds, and the failing tool then succeeds on it | `on: result` — "…resolved by running `<tool>` on the same file first" |
| prevention | a fix group whose **admitted** remedy (below) does not match the failing commands' shared two-word shape (`pnpm build`), and that shape errs in ≥60% of ≥3 correlated calls across the log | `on: tool`, `command~` on the shape — fires on the shape before its error repeats |
| procedure (chain) | within 24 own-session semantic rows, a failing command eventually passes after 1–4 distinct related, reusable, successful same-tool steps; ≥2 recovery sessions share ≥2 kept steps whose relative order agrees across sessions. A retry with the same signature (or no admissible diagnostic) resets earlier steps; a retry with a different admissible signature keeps them. Read-only inspections and narrowed test reruns are never steps | `on: result` — names the ordered recovery using "`<a>`, then `<b>`", not a synthesized shell compound. When an existing single-command remedy already has ≥2 candidate sessions, retains its first-line attribution (including #43 demonstrated-stage credit) and appends `Recovery procedure: …`; otherwise names the full chain instead of one stage |
| start-up hint | one reusable failing command has common ordered setup steps in ≥2 writer sessions: each is a passing recovery above, or a session whose **first** run already passed after the setup. At least one session must have failed; sessions that only ever passed prove no need | `on: prompt`, `text~\S`, `once: session` — "Known start-up failure in this project: `<cmd>` fails with … Run first: `<a>`, then `<b>`. Then `<cmd>`." Surfaces at the first nonblank prompt; the result-time remedy remains a fallback |
| stuck | one identical call (same tool, cd-stripped command or path) fails ≥3× in a row with one signature in one session, the group never produced an admitted fix, and across the log identical retries right after that failure failed again in ≥2 sessions and in ≥50% of such retries (a retry that usually works marks the error transient) | `on: result` — "do not retry it unchanged" |
| shift-left | a project- or user-scope hand-written `on: stop` block guard delivered a block in ≥3 distinct sessions (a learned unneeded-stop block never shift-lefts, #180) | `on: prompt`, `text~\S` — the guard's first body line, surfaced at the session's first prompt |
| correction | a correction-looking prompt within 2 own-session rows after a tool row, with the same first word and instruction in ≥2 distinct writer sessions (#49) | `on: tool` on the cd-stripped first word — "Earlier correction after `<word>`: <instruction>" |
| argument delta | same tool + signature ≥2×; the failing call's §9 `args` key set differs from the **next same-tool success** in the same session (within 24 own-session rows; same-tool failures in between do not disqualify) by added and/or removed keys. Only instances where **both** calls carry `args` are observable — a missing `args` is unobservable, never "no keys" — and an unchanged-key recovery counts against every delta in the group. The same delta must appear in ≥2 sessions and in ≥60% of the group's observable recoveries | `on: result` — "This error was resolved by adding `op`." / "…removing `timeout`." / both, " and "-joined |
| command delta | same tool + signature ≥2×; the failing call's `command` and the **next same-tool success** (the argument delta's pairing) agree on every retained token — same program, positionals, order, pipes — and differ only by at most two flag units per side, a flag and its value counting as one (`--env test`), compared after `cleanCommand` and #42's output-only riders. Only recoveries where **both** calls carry a command are command-observable — a missing `command` is unobservable — and unchanged commands and non-flag changes (different program or positional, reordered tokens, different pipes/redirections/chains) count against every delta in the group; a recovery whose `args` keys changed is the argument delta's evidence instead (#56 wins). Units must be WORD-shaped (so no path or home shortcut can be emitted) and never secret-looking flags (`--token`, `--password`, `--key`, `--secret`, `--auth…`, `*-token`, `*-key`), env assignments, or session-bound handles. Same gates as #56: the same delta in ≥2 sessions and ≥60% of the group's command-observable recoveries (#74) | `on: result` — "This error was resolved by adding `--env test`." / "…removing `-r`." / both; same body contract as argument deltas, parsed back by the same replay judge |

Admission: patterns find episodes inside one session, but an `on: result` candidate (fix, path fix, procedure, stuck, argument delta, command delta) is proposed only when it generalizes across sessions, measured over the worktree's own rows:

1. its rendered matcher hits host-flagged error results in ≥2 distinct writer sessions (session-less legacy rows count as one session);
2. at most 10% of all result rows it matches are successes — a matcher that also hits passing output is keyed on chatter, not the failure;
3. a fix or path-fix remedy was derived in ≥2 distinct sessions and strictly more sessions than any other remedy for the same matcher; a tie names nothing.

Admitted proposals append those counts to their reason (`failures in N sessions, S/T matches on success output, remedy in K sessions`; corrections: `instruction in N sessions`; argument deltas: `argument delta in N sessions, D of R observable recoveries`; command deltas: `command delta in N sessions, D of R observable recoveries`) so `/reflex review` shows the evidence. Prevention and shift-left keep their own thresholds. Argument and command deltas that fail their session or recovery-share gate are reported to the why-observer as gate `delta`. A candidate whose matcher is keyed on host refusal text — the error text begins with a refusal marker (`BLOCKED by`, `tool call was NOT executed`) — is rejected outright (gate `host-refusal`): the host already refused the call and showed its own remedy, so an `on: result` hint fires after the fact and saves nothing. Ceiling: a remedy needs two sessions before it is even a shadow candidate, then `promoteAfter` sessions of shadow fires, so delivery starts later than before; a wrong remedy the agent repeats in two sessions still passes (#41, #42 track the remedy filters).

Measured on the frozen 3000-session corpus (sessions until 2026-10-18T06:00:00Z, #74 Part 0): flag-only recoveries are rare — 25 of 3879 command-observable recoveries (0.6%), 10 with a single added unit — so command deltas mint rarely by construction; the same corpus backtest (mine 70% / replay 30%, `--all`) is count-identical with the feature on and off.

The `admit` pass tests each distinct result text once and skips the regex when the matcher's longest literal piece (upper-cased) is absent from the upper-cased text — a necessary condition for an ASCII literal under the case-insensitive match, so counts are unchanged.
Procedures enforce their own ≥2-session common-step evidence before result admission; a result-time chain still passes the matcher session/precision gates above. Start-up hints retain their own two-session gate, including first-run-passing support (which is not invented failure evidence for a result matcher). Steps whose relative order differs between sessions are dropped to keep the longest order-consistent subsequence; ties break to the earliest positions in the first session. With ≥2 shared steps, fewer than 2 order-consistent steps withholds a procedure, so fully reversed step order still withholds it. A single shared step remains eligible for a start-up hint. A demonstrated-stage remedy retains its existing admission gate and may still feed prevention; a full multi-command body is not a single runnable prevention alternative.

Fix quality: a fix is cd-stripped (`cd <dir> &&` / `cd <dir>;` prefixes removed, repeatedly), then rejected if it spans lines, exceeds 200 chars, contains an absolute or home path (`C:\`, `~/`, `/Users/`, `/home/`, `/tmp/`, …), is session-bound (matches generic session-handle flags/tokens or any configured `config.sessionBoundPatterns` regex, §10), equals a failing command, or is unrelated to every failing command (different first word AND token Jaccard < 0.3). "The next thing that happened to succeed" is not a fix. Command matchers learned from cd-stripped commands tolerate the same prefixes (`^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*)*`).

Test-selection filters accept separate or attached values (`-k login`, `-k=login`) and balanced single- or double-quoted multiword values (`-k "login or logout"`). Output-only riders (`-q`, `-qq`, `--quiet`, `--no-header`, `--no-summary`, `--tb <style>`, `--tb=<style>`, `--color=<yes|no|auto>`) and a single trailing read-only filter pipe (`| tail …`, `| head …`, `| cat`, `| grep …`, with an optional `2>&1` feeding it) are stripped from both the rerun and the failing command first (#42). This is bounded literal parsing, not a shell interpreter: empty or option-looking values, unknown options, unterminated quotes, unsupported escapes/expansions, and compound commands do not establish selection-only verification. Numeric `-t` timeout values and behavior-changing options such as `-p no:randomly` or `-p=no:randomly` remain eligible remedies; runner and launcher coverage is unchanged.

A fix is also rejected when it is read-only: every `&&` / `||` / `;` / `|` / `&` segment (optionally behind `rtk bypass`) is an inspection, such as `grep`, `rg`, `cat`, `head`, `tail`, `ls`, `wc`, `echo`, `git diff|log|show|status|rev-parse|merge-base|blame|ls-files|grep` without `--output`, `gh pr|issue|run|repo view|list|diff|checks|status`, or `gh api` without a method or field flag (separate or attached: `-X POST`, `-XPOST`, `-fbody=x`; values of options such as `--template` or `--jq` are not flags). Separators inside quoted or escaped arguments do not split segments. A writing redirection (anything but fd duplication or the exact null device) or a command substitution makes the command state-changing, so it can be a fix. Both the 3-row window and the proven-recovery fallback skip read-only commands and keep looking, so an investigation step between failure and retry never becomes the remedy (#33).

Signatures: a Python traceback keys on its final exception line. After a bare `file:line` first line (Node's uncaught-exception layout), the first later line that **starts** with an error class (`Error: …`, `TypeError: …`) wins. This keeps Node's echoed source line (often `throw new Error("…")`, possibly naming several errors) from becoming the signature and merging distinct failures into one remedy. Otherwise a first line without error wording (a runner banner such as `bun test v1.4.2 (…)` or `TAP version 13`) yields to the first line that has some (`error|fail|exception|cannot|not found|denied|invalid|refused|timeout|missing|unexpected`, case-insensitive); a captured `Error:` log line does not displace the runner's own failure line. Such non-opening lines produce unanchored patterns. Correction bodies are reduced to the first line's first sentence, a leading `no,`/`nope` dropped, capped at 200 chars.

Before the 120-character cap, slots that would split one class are folded: a path or bare basename with a 1–4 character extension becomes `file` (a bare `file.ext:line` folds the same as a path to that file; a leading dot such as `.env` is not an extension; a bare dotted token with no path separator folds only when it carries a `:line` suffix or its extension is a known file extension, so member access like `x.map` and dotted module names like `foo.bar` stay distinct), a hashline tag (`[file#3F2A]` or `#3F2A`) becomes `tag`, and the line list in `anchors to lines … of` becomes one `#`. The cap cuts only literal text, to an escaped prefix (`[redacted]` → `\S+`); a slot it reaches keeps its whole slot regex, so the pattern still matches the raw error it was mined from. An edit diagnostic containing `never displayed` or `not fully displayed` is itself the signature, so a later content line that merely contains error wording does not replace it. The capture-truncated parenthetical after `never displayed` is not part of the class. Slot regexes are grouped so an alternation inside a tag cannot drop the surrounding text, and the file slot ends in a right boundary so a 1–4 character extension cannot bleed into a longer one (`config.json` does not match `config.json5`).
git prints fetch/merge progress to stderr even on a nonzero exit, so informational lines — a `From <remote>` opener or a marker-led ref-update line (` * branch main -> FETCH_HEAD`, `+ <sha> b -> origin/b (forced update)`) — are never the signature (issue #35). When such chatter appears anywhere in the text, only git's own `error:`/`fatal:` diagnostic line is admissible, wherever it sits (its pattern is unanchored, so it matches mid-output); with no diagnostic there is no admissible signature and no candidate is minted at all — never an empty or match-everything matcher. Path-like output without git chatter markers is not assumed to be git and keeps the rules above.

Failure evidence: a host-flagged error row forms a group only when its text is evidence. Not evidence are blank or bare-count text (#8); text consisting only of the host's empty-output placeholder and its trailer lines (`(no output)` / `Command exited with code 1` / `Wall time: 0.28 seconds`, a search that matched nothing; #31); and a runner banner whose failure line fell outside the captured, 300-char-capped text (#32). A TAP `not ok` record counts as a failure line. Whole aggregate count lines (`Pytest: 3 passed, 1 failed in 2.10s`, rtk's `PASS (4) FAIL (1) skipped (2)`) are never chosen as the signature line, while an error line that merely mentions a count is kept; when a skipped summary opens the text, the chosen line's pattern is unanchored. Lines the host or an output wrapper appends after the command's own output — `Command exited with code N`, `Wall time: X seconds`, rtk's `[full output: …]` — are never the signature either (#50): a traceback followed by them still keys on its exception line. Distillation clusters (§10.3) apply the same admission.

**Unneeded stops (learned stop blocks).** The one pattern whose candidate is a `block`, not an inject. Within one writer session of this worktree's own rows, a `stop` row that is not `sourceTruncated`, whose final paragraph (after quoted text, code and example tails are removed) offers a next step in one of the shapes `want-me-to`, `would-you-like`, `shall-i`, `should-i`, `next-step`, `let-me-know`, `if-you-want-i-can` (first match in that order; the vocabulary is the frozen G4 definition, `src/loop/offer.ts`, shared with `scripts/stop-base-rate.ts`) on its last line, and whose **entire** text names none of deploy, publish, merge, release, budget, token, spend, pay, delete, remove, drop, wipe, `rm`, force, overwrite, truncate, uninstall, `$`, `--hard` (prefix matches; an earlier paid or destructive sentence before a generic offer is never evidence), followed by that session's **very next** `prompt` being an affirmation (a short reply of agreement words with a go-ahead) with no tool call between, is one pair. A shape with pairs in **≥3 distinct writer sessions** yields one candidate (session-less rows never pair; one session repeating the offer is one vote). The candidate is a shadow learned file `on: stop`, `match: text~^(?!<whole-text exclusion>)…<shape>[^\n]*`, `do: block`, `once: session`, `state: shadow`, the fixed body (`You offered a next step that is in scope. Do it now. Stop only for a decision that needs the user: spending, destructive or irreversible actions, taste, or information you cannot get.`) and the data-only footer (`tool=stop`, `sig=<shape>`). At most **3** learned `on: stop`/`do: block` files exist per project, counting incumbents in any state; candidates are admitted by distinct sessions (descending), then shape id (ascending). Identity is the canonical digest, so an existing copy, an applied copy after restart, or a tombstoned identity never re-mines. Under `autonomy: inject-only` a learned stop block is neither created nor promoted (`allowedBy` refuses `do: block`); `autonomy: auto` with `learnedWrites: "auto"`, or `/reflex review`, publishes and promotes it. Because the evaluator inspects at most 20,000 units of a field, a **learned** `on: stop` rule never fires for a message longer than 20,000 units (the unseen suffix can be shown neither clean nor risky); hand-written stop rules keep the capped-prefix match. Ceiling: an affirmation is a proxy (users also say "yes" to offers they would rather have been asked about); the control arm and the harm verdict (§10.2) are the counterweight.

Delivery of a learned stop block carries the canonical gate (#180): a block whose matcher source is one this miner generated (recognized by exact source) additionally requires the canonical verdict — quoted, inline-code, fenced/blockquote and example-tail text is never an offer at delivery either (the definition lives in `src/core/offer.ts`). Hand-written stop rules, and learned stop rules with other matchers, keep their own regex.

**Cap asymmetry (known, accepted).** Mining sees only `stop` rows that are not `sourceTruncated`, so offers are learned from final messages of at most 300 UTF-16 units; delivery evaluates the whole final message up to `INPUT_CAP` (20,000) and skips a learned stop rule above it (fail closed). A block learned from short messages therefore also applies to longer ones, up to the cap, that end with the same offer shape (measured on `c8c5525`: a 19,992-char message ending "Want me to also run the tests?" fired a learned `want-me-to` block, while the same message at 20,012 chars did not; worst-case adversarial input 15 ms). Mitigations are the existing shadow-first creation, holdout and harm verdict; no code change.

Pack guards are never shifted left: packs are gated per project and per session by their owner, and copying its text into a learned file would route around that gate. Learned unneeded-stop blocks are never shifted left either (#180): their block is conditional on an offer-shaped stop, and an unconditional `text~\S` first-prompt inject would enforce a different requirement — only hand-written project/user stop guards shift left.

### 10.2 Outcome scoring

Fire counts show a rule matches; outcome scoring asks whether it helps. For every `fired` row the runtime can sequence (it has a writer `session`), one **episode** is scored. Which endpoint judges the episode depends on the rule (#78):

- `result` fires of inject rules whose body carries no explicit remedy (`fixed by:` / `worked instead:` — **advice** hints, harness and distilled): the episode **resolves** when the triggering result's error signature (§10.1) does NOT recur in an **errored** result on that tool within the next **5** same-tool results. A successful result that merely quotes the diagnostic is not recurrence and still counts toward the window. Signature recurrence is the failure the advice exists to prevent, so a path-changing fix (narrowed find, supplied write path) resolves even though it changes the subject. Session end before the window closes resolves when no recurrence was seen and at least one same-tool result followed; zero same-tool results, or no admissible signature, is not measurable and not scored. K=5 keeps every live harness rule's no-hint resolution rate between 61% and 92% on the frozen 3000-session corpus — off the recovery endpoint's ceilings (edit 93–100%) and floors (find 9%, write 14%).
- other `tool`/`result` fires (need `call`): the triggering tool row is found by `call`; the episode **recovers** when a later result of the same tool on the same subject — cd-stripped first word for commands, normalized path for path tools — succeeds within 3 such attempts. For tool fires the guarded call's own result counts. Session end without that success is not recovered.
- `prompt` fires: recovers when no active stop block is delivered later in the session.
- `stop` fires with `action: block` are scored as **stop episodes** (below). Other `stop` fires and rows without `call` (tool/result) or `session` are not scored.

**Stop episodes.** The window runs from the fire to the **first** user prompt after it, or to its own session's `end` row, whichever comes first; an episode with neither is **pending** and unscored (end-of-input never closes it, and no other session's or writer's row does). The endpoint is identical for both arms: **recovered** = at least one successful tool execution inside the window (a `tool` row whose `call` has a `result` with the same `call` and `error: false`; blocked, cancelled, errored, unanswered or mismatched-call attempts are not work) and the closing prompt is not harmful. Work after the user's answer (e.g. after `yes`) is never autonomous recovery in either arm. **Harmed** = the closing (first) prompt is a correction (the §10.1 correction detector) or a stop instruction (`stop`, `I didn't ask`, `undo`); a correction before the fire or at a later prompt is not harm. Anything else counts in `n` only. `Outcome` gains `harmed: { treated, control }`, present only for stop-block hashes.

Arms, one sample per (hash, session, arm) — the first scorable fire:

- **treated**: `delivered: true, shadow: false`.
- **control** (stop blocks, chronological): `holdout: true` in every era, or a plain shadow fire that precedes (in log order) the hash's first delivered fire; a plain shadow fire after it is contaminated and excluded. A held-out fire never starts contamination. **control** (all other rules): `holdout: true`, or — only while the hash has never delivered or held out (its shadow era) — a plain shadow fire. Once a hash delivered, its later plain shadow fires are spent `once: session` repeats contaminated by the hint and are excluded. An edited rule's path-spent shadow fires (#116) land under a fresh, never-delivered hash, so they count as that hash's shadow-era control evidence — the session saw the old content, never the new one.

**Adoption** (treated arm): the hint's suggestion is the text after `fixed by:` / `worked instead:`. A hint with no such explicit remedy (a correction, stuck, or shift-left hint — its first code span is usually the discouraged command) is never scored for adoption. If the next same-tool call after the fire shares ≥50% of the suggestion's tokens it was followed, and that call's own result decides `followedOk`/`followedFail`; otherwise it was ignored.
A chain-only remedy (backticked stages joined by ", then ") is followed only when every stage runs in order within the next 20 same-tool calls, allowing unrelated calls between stages and ignoring successful repeats of already satisfied stages; any failing stage counts as followed and failed, while incomplete or out-of-order chains are not scored. A remedy line naming one command with an appended `Recovery procedure:` line is scored on its first command only.

**Holdout.** For each writer session, an active project learned inject or learned `on: stop`/`do: block` in the configured learned directory, or an active harness learned inject, is withheld when `parseInt(sha256(session + "\0" + hash)[0..8], 16) / 2^32 < holdout`. It still fires as shadow with `holdout: true`. Hand-written rules, user/pack rules, other guards and shadow files are never held out. `holdout` is validated in `0..0.5` (invalid values retain the default); `0` disables measurement. A held-out session does not receive the hint or learned stop refusal.

Verdicts in `review` (`min` = `outcomeMinSamples`):

- A **shadow** rule is not promoted while its control arm has ≥`min` samples and passes its endpoint (recovery, or resolution for advice rules) ≥90% — sessions already do so without it, so there is nothing to teach.
- An **active learned inject** is proposed for `delete` with `verdict: true` when treated and control both have ≥`min` samples and the treated endpoint rate (recovery, or resolution for advice rules) is not higher than control's, or when ≥`min` followed suggestions failed more often than they worked.
- Outcome evidence uses the same ownership split as fire statistics (shared home-scoped project learned files: project-wide; otherwise the worktree root). Project tombstones follow it too: with `learnedInRepo: true` only verdicts written by this worktree count (rootless ones always do); with the shared project directory every verdict of the project counts. Harness evidence and tombstones instead span every project's log, regardless of `learnedInRepo` or root (§7.1).
- An **active learned stop block** is proposed for `delete` with `verdict: true` when treated `harmed` ≥ `min` and more than treated recoveries (the reason names the counts), or by the rule above (treated and control both ≥ `min`, treated rate not higher). A `verdict` delete of a stop block is applied under `autonomy: inject-only` too (removal is the safe direction); a non-verdict delete still needs a person.
- Outcome-qualified learned injects and stop blocks take the verdict path before idleness pruning, so the delete always leaves its tombstone.
- **Start-up hints** use this existing verdict lifecycle, not prompt-match idleness: their `\S` matcher keeps firing even after the named failure stops recurring. With measured treated/control sessions that both recover without a stop block, the active hint is deleted for no measurable help and its tombstone prevents re-mining from old recovery evidence. Shadow hints do not inject; sufficient high-recovery shadow controls also block promotion. This is the existing prompt-recovery proxy, not evidence of avoided command failures; disabling holdout or lacking the minimum samples delays/prevents an outcome verdict.
- `outcomeMinSamples` must be an integer ≥ 1; any other value keeps the default.

Applying a verdict delete (autonomy or `/reflex review`) appends a `verdict` row whose `identity` is the 16-hex canonical identity digest (the digest of on/field/match/body; learned file names add the lane, so their suffix differs). Mining, distillation, and promotion skip every tombstoned identity; an active file with a tombstoned identity is proposed for verdict deletion. Deleting an unrotated project log before any rotation forgets its unindexed tombstones; once rotated or pruned, tombstones persist in `<home>/tombstones.json` across rotations and segment eviction. Outcome deletes of injects, and verdict deletes of learned stop blocks, are applied by `autonomy: inject-only`.

Ceilings: recovery and resolution are proxies — same-subject success within 3 attempts, no errored same-tool result carrying the same error signature within 5 same-tool results (successful quotations are not recurrence but count toward the window) — not proof that the hint caused it; `min` defaults to 5 sessions per arm, so at `holdout: 0.2` a verdict needs roughly 25 sessions that hit the rule. A rule judged on few samples can be wrong in either direction; raise `outcomeMinSamples` for stricter evidence.

**Session exposure usage.** Each already-scored first `(hash, session, arm)` joins only its own terminal totals under the same project/worktree ownership. Arms optionally carry `usage: {tokens_in, tokens_out, cost_usd, elapsed_ms}`, each a `{n,sum}` pair. Each observed dimension increments its own coverage once; absent dimensions inside present usage are `{n:0,sum:0}`. With no observed dimension, omit `usage` entirely, preserving legacy output. Recovery denominators include all scorable sessions, even unpriced ones. Contaminated/unscorable fires contribute no usage samples. A session exposed to several hashes contributes to each comparison: per-rule exposures are **not additive across rules**, nor causal allocation of the bill.

For each dimension, mean is `sum/n`; delta is treated mean minus control mean, published only when **both dimension-specific** coverage counts meet `outcomeMinSamples`. Treated `{n:5,sum:1.5}` versus control `{n:5,sum:2}` gives USD delta `-0.1`. Positive cost/time delta means treated sessions used more. Usage never changes promotion, deletion, harm verdicts or evidence-state ordering.

### 10.2.1 Evidence states and the dashboard

Display only — no new measurement (#82). Every learned rule is classified by one pure
function over its per-arm counts (`evidenceState`, pinned by `conformance/outcome-state.jsonl`), so a scoring change only alters the numbers:

| State | Meaning |
|---|---|
| `collecting` | no decision applies — no verdict/tombstone establishing `not helping`, no control-only veto establishing `not needed` — and either arm is below `outcomeMinSamples`; shown as `treated n/min, control n/min` — neither good nor bad |
| `not helping` | a verdict delete would be proposed: a tombstoned identity or the §10.2 verdict rule itself, reused verbatim so it cannot drift from `review` |
| `not needed` | control arm has ≥`min` samples and recovers ≥90% (`SELF_RECOVERY`, the promotion veto) |
| `helping` | both arms ≥`min`, treated recovery strictly above control; the margin is shown in percentage points |

States evaluate in order: `not helping`, then `not needed` on the control arm alone — a
shadow-era rule has no treated arm by construction, shadow fires count as control — then
`collecting`, else `helping`.

Coverage follows evidence ownership (§10.2): project learned rules read this project's log —
under `learnedInRepo` only this worktree's rows count, the shared learned store pools the whole
project — while harness rules read the pooled logs (`readPool`). An incomplete pool shows
`pool incomplete` for every harness rule — never partial numbers. Tombstoned identities follow
the same ownership split as §10.2 verdicts.

`/reflex status` prints a summary (counts per state, top 3 helping rules by margin) instead of
raw per-rule counts. `/reflex report` prints the full table — one line per learned rule (scope,
id, state, treated, control, margin, last fired) — then verdict-deleted rules (when, rule id,
identity, reason) from the widest complete row set available (pooled when readable, else this
project's log), then fires, distinct firing sessions and verdict deletes since the last view, then the flow, compiled-rule, estimate and trace sections of §10.2.2, each its own blank-line-delimited block.
The last-view timestamp is `<home>/report.json` `{"lastView": <epoch-ms>}` — `/reflex report`'s own
state, read at entry through the standard size-bounded home reader (an oversized stamp counts as
absent) and rewritten only by a complete (fully pooled) report, after the report was delivered: the
cutoff is captured before the rows are read (late appends still count next time), an incomplete-pool
report leaves the previous baseline so the next complete report covers the whole interval, and a
failed delivery never consumes the window. The stamp is replaced atomically (owner-only temp file +
rename, like `trust.json`); a write failure is surfaced as a warning, and a missing or corrupt file
means first view.

Alongside the recovery margin, report treated/control mean USD, signed USD and elapsed deltas and dimension-specific coverage as **session exposure deltas**. Missing price/insufficient samples says `unmeasured`, never `$0 saved`; structured output also includes token deltas.

### 10.2.2 Flows, compiled rules, estimates and traces in `/reflex report`

Display only, derived from the log and the exact bytes of the loaded files (C1). Every number
is computed by a pure function in `src/loop/dashboard.ts`; the command only renders it.

**Flows.** One line per flow key (`<scope>/<id>`) with `starts`, `steps`, `blocks`, `stuck`, `done` counted from this project's `flow` rows of exactly those five events. `reentry`, `discard`, `facts`, `reject`, `brake`, `conflict` and `divergence` are not counted. A flow with no counted row has no line; when no flow has activity the section is the single line `flows: no flow activity` — never zero-filled counters.

**Flow runs (offline, per revision).** The same log rows answer "how did each flow *version* run",
at a granularity `/reflex report` cannot reach: it reads one project's log, while this section
exists for evidence that spans many homes (seat exports). `scripts/reflex-report.mjs --log-dir <dir>`
scans a directory tree recursively for `.jsonl` logs (`--log-dir` and `--project` are mutually
exclusive) and renders a per-flow-and-revision-hash section computed by the pure seam
`flowRunStats(rows)` in `src/loop/dashboard.ts` (`flowRunReportLines` renders it; `--json` exposes
the objects). The unit is the **activation**: each `start` or `reentry` row of a flow key opens
one, and later rows of that flow attach to it until the flow's next activation — per run, never
per session. Counted per `(flow, hash)` — the hash of the activation's own opening row: activations;
runs reaching `done`; runs with `stuck`; runs with `brake`; delivered stop refusals (`block` rows
whose reason is `stop at a non-terminal step`); delivered out-of-turn blocks (`block` rows whose
reason parses as `act of step "…" out of turn`); `divergence` rows (shadow would-have-blocked, any
reason); fact `reject` rows grouped by reason; and out-of-turn pairs `current <- attempted` parsed
from the same `block`/`divergence` reason text. Runs ending at a `wait`/`user` terminal are counted
only when derivable from `step` rows: the activation's LAST `step` row carries `terminal: wait|user`
or `disposition: "Yield"`. Logs whose step rows carry neither field — legacy logs — report
zero for it, never a guess; rows are processed per log stream in file order, and a row before a
flow's first activation belongs to no run. Rates are per activation; the top three reject reasons
and pairs are rendered, with an overflow count.

**Compiled rules.** A loaded rule is *compiled* when its trailing footer parses (§1) and the file's bytes still hash to the loaded revision. Its line counts `fired` rows by **content hash** — fires of an older revision under the same id, and ordinary rules, are excluded — split into shadow and delivered. A compiled rule that never fired is listed with zero fires.

**Token estimates.** For each loaded compiled **flow**, `body-tokens` × distinct sessions with a `start` for its current hash that never read the skill is labelled `estimate (counterfactual, not measured)`. A read is a tool path/command naming `skill://<name>`, a `skills/<name>/` segment or relative/absolute `<name>/SKILL.md`, with either slash and a real name boundary. Missing provenance, size or eligible sessions yields `estimate unavailable: <reason>`, never zero. Untrusted/unloaded files do not contribute. Only a properly accepted G1 experiment could measure the counterfactual; G1 remains open in ROADMAP.

**Trace links** answer "can every live rule be traced: harvest → admission → live outcome?". A rule is traced when it is learned (loaded or waiting for trust) or when any other loaded rule has live outcome evidence. Each traced rule is exactly **one** blank-line-delimited block: a header line naming `<scope>/<id>` (and, for an admitted rule, its fire count — activity, never an outcome; an unadmitted rule shows none), then three labelled stage fields, `harvest`, `admission`, `outcome`, each with its status after the label. The ratified vocabulary:

| Stage | Present when | Rendered | Absent when | Rendered |
|---|---|---|---|---|
| `harvest` | the file's trailing learned footer (§1) parses | `mined <date> (tool <tool>)` | hand-written, no footer | `absent (no learned provenance)` |
| `admission` | the exact bytes passed the trust gate (§8) | `admitted (trusted)` | untrusted | `not admitted (untrusted; …)` |
| `outcome` | admitted **and** both arms ≥`outcomeMinSamples` (§10.2) | `measured — treated r/n, control r/n recovered` | otherwise: unadmitted, below the minimum, fire-only or unmeasurable | `unmeasured (…)`, no arm numbers |

Fire activity alone never produces an outcome; the history of an untrusted file is never shown as outcome. Joins use the file's own `sha256`, so another rule's or revision's rows never fill a gap; project rules read this project's log (worktree-scoped under `learnedInRepo`, as in §10.2.1), harness rules the pooled log, with `unmeasured (log pool incomplete)` when the pool is incomplete. The pure seam is `traceLinks({ files, rows, config })`, whose stages are `{ status: "present" | "absent", … }`.

`scripts/reflex-report.mjs` retains its existing activity columns, flags and guard-followup proxies. Its `--json` per-hash namespaced `outcome` comes from the built runtime scorer, not a second recovery algorithm; measured usage labels and sample thresholds match `/reflex report`. Its `--log-dir` flow-run section is specified in the **Flow runs** paragraph above.

### 10.2.3 Offline step forecasts

Generate explicitly with `bun scripts/forecast.ts --manifest <corpus.json> --out <forecast.json>`. The manifest names retained, scored run artifacts with their content digests; replay summary/canonical stand-in results are not substitutes for those retained observations.

Scored retained runs validate all retained flow definitions as one inventory before extracting samples. A retained Director may resolve its retained child; a genuinely missing or invalid child rejects extraction.

`bun scripts/forecast.ts` explicitly computes a separate `{schema:"reflex.forecast",version:1,corpus_hash,rows}` file from scored replay/lab observations retaining flow snapshots, bound calls/results, accepted verifier updates and normalized assistant usage. Canonical case stand-ins are not measurements. A sample is the first visit per distinct run content digest to `(exact flow content hash,step,complete sorted fact state)`; include all declared facts, unknown as `?`. Its first decisive bound act result fails on error; a non-error succeeds only with an accepted declared `ok`/`sets` state update. Non-advancing results stay pending. Never-admitted, unanswered, discarded, interrupted or terminal-only visits are unscorable, not successes. Retries and duplicate runs cannot vote twice.

Rows sorted uniquely by hash/step/canonical facts contain `{flow_hash,step,facts,n,failed,failure_rate,cost_n,median_cost_usd,elapsed_n,median_elapsed_ms}`. `n>=1`, rate equals `failed/n`, coverage cannot exceed n, zero coverage requires null median. Cost is actual assistant USD over entry-to-decisive-result with stable identities and complete interval coverage, deduplicated as usage; absent price or ambiguous parallel ownership is unmeasured, never a divided session bill. Failed and successful attempts both contribute. Elapsed uses that interval. Pool retained sample values, not leaf rates/medians; even medians average the middle pair. `corpus_hash` hashes the canonical manifest of run digests. Forecast facts stay local and are never an R4 payload.

Only ordinary injects may specify `forecast: {"flow":"pack/recovery","step":"repair","min_samples":20,"failure_cost_usd":1,"min_value_usd":0}`. All five keys are required, no extras; flow names a loaded scope/id, step a declared nonterminal step, minimum samples is a positive safe integer, failure cost finite positive, minimum value finite nonnegative. Reject block/ask gates. At each signal look up the named current runnable active frame, exact loaded hash and complete facts; stacked frames use the named active frame, with no wildcard/nearest/old-hash fallback. Require n at least the minimum and cost_n=n. Pass only when `failure_rate * failure_cost_usd - median_cost_usd > min_value_usd`, strictly; equality, missing coverage/state/file/hash yields no inject and a below/unavailable check. This is exposure prioritization, not a causal probability that the hint fixes failure. It calls no model and changes no flow admission, trust, manual activation or lifecycle harm verdict.

### 10.3 Distillation

`/reflex distill` turns recurring failures that no mined rule covers into a model-proposed, runtime-validated rule. The live agent is the model; distillation itself never calls one from the runtime. The sole runtime model-call exception is the separately opted-in bounded local predicate (§2/§10); deterministic mining and distillation validation remain unchanged.

1. **Clusters**: errors grouped by tool + signature whose failures span ≥2 writer sessions in this worktree (a lesson must transfer; one session's storm is not one), not already matched in full by an existing `on: result` rule; at most 10, most sessions first, then most failures. Each carries ≤5 raw examples, ≤3 cd-stripped failing commands, and ≤3 commands that later succeeded on that tool in the same session (context, not verdicts).
2. **Brief**: the runtime sends the clusters and the answer contract to the agent with `pi.sendUserMessage`, naming the answer file `<home>/distill/<project.key>.json`. If sending fails, the brief is shown instead.
3. **Answer**: a JSON array of `{ "cluster", "on": "result"|"tool", "match", "body" }`. `match` runs against the event's default field (`text` / `command`); a `field~` prefix for that same field is accepted.
4. **Validation** on every `/reflex review`, `/reflex learn`, and background learning pass (answers ≤256 KiB): the entry must name a current cluster, have a 1–300 char body (whitespace collapsed), contain no machine-specific path (`C:\`, `/Users/`, `/home/`, `~/`, …) or current OS username in `match` or `body` (`machinePathProblem`, #80), render and parse as a shadow `once: session` learned file, match every example (`result`) or every failing command and no follow-up (`tool`, only for clusters with commands), hold across the worktree's own rows in the log, and not be an existing or tombstoned identity. Own-rows evidence: a `result` regex must match host-flagged errors in ≥2 sessions and success output in at most 10% of its matches; a `tool` regex must match correlated failing calls in ≥2 sessions, and ≥60% of the correlated calls it matches must have failed — the examples it was written from prove nothing about what else it fires on. Two further gates keep a `result` rule on its cluster's tool (issue #73): its regex must not match host-flagged failures of tools other than its cluster's tool in more than 10% of its failure matches over the same rows (exactly 10% stays admissible), and one effective matcher (parsed field + source) must not carry two bodies — every entry contesting a matcher that another accepted entry also holds is rejected with both named, and so is an entry whose matcher an already-loaded `on: result` rule uses with a different body (matchers compared case-insensitively, as they compile; bodies whitespace-collapsed); the same body is a duplicate and is dropped without a problem. Accepted entries become `create` proposals (`distilled: …`) under the normal `learnedWrites` consent; rejected entries are listed by `/reflex review` with a reason. Distilled rules then face the same promotion and outcome scoring as mined ones.
An unreadable or oversized project answer is reported among rejected entries without
discarding already-computed mined or harness proposals.

**Scheduled harness loop** (`bun scripts/harness-loop.ts --home <home>`): the same distillation machinery, unattended. It pools `readPool(home)`, exits 0 without side effects when no cluster exists that was not already briefed (state: the briefed cluster ids in `<home>/distill/_harness.state.json`), and otherwise writes the brief to `<home>/distill/_harness.brief.md` and runs exactly one headless `omp -p` (default `--model zai/glm-5.3`) as the model. The model step is a tool-free text generator: `--no-tools --no-extensions --no-skills --no-rules`, a fresh empty `PI_CODING_AGENT_DIR` (removed afterwards; a parent value is never inherited) and an environment of OS plumbing plus only the selected provider's variables (`<PROVIDER>_*` for `--model <provider>/…`, e.g. `ZAI_API_KEY`; repeatable `--provider-env NAME` adds named variables such as AWS ones). The scheduler's other secrets (GitHub, Doppler, …) and `REFLEX_HOME` never reach it. Because the model has no tools it cannot write the answer file: it replies with the JSON array on stdout. Output is captured as streaming UTF-8 under capture-time byte budgets (stdout 256 KiB, stderr 1 MiB); the first chunk past a budget stops retention, kills the model step's owned process tree and fails the run as an output-limit error. The trusted parent extracts the array and writes its own serialization to `<home>/distill/_harness.json` (exclusive create after removing any stale file); no extractable array is an operational failure. `--timeout` (default 900 s) and the budgets share one termination path: the tree is killed and verified against the OS (a child's exit or the output pipes closing is never taken as proof), all within one 8 s kill-verify-drain allowance after the trigger. Windows uses Job Object containment as described below; process-table ancestry never authorizes a signal. A timeout is reported as `timed out`, an overrun as an output limit; each exits 1 and leaves the briefed state unchanged, and if the tree could not be confirmed gone the error says so rather than claiming it was killed. The answer is validated with `distilled()` against the pooled rows, and passing entries are imported as shadow through the same validated path `scripts/seed-harness.ts` uses (parse, harness contract, pooled tombstones, exclusive create); the loop prints `imported/rejected/problems`. No time-split admission happens in the live loop: shadow state plus holdout plus outcome verdicts is the live admission, and the `harvest --admit` time split remains the offline regression check. `scripts/install-harness-loop.ps1` registers the daily Windows scheduled task running the loop under Doppler; the repository never runs the installer.

**Windows process containment** (`scripts/smoke-process.mjs`): both Bun and Node tooling parents require the installed Bun executable to host the Job Object supervisor. The launcher joins a private, non-breakaway job before spawning the target; setup failure refuses target execution without a PowerShell or snapshot fallback. Timeout, output overrun, `AbortSignal` cancellation and normal target exit share cleanup: reap the launcher, terminate the job, and observe zero active job members. Verified cleanup requires the supervisor's private receipt and observed exit, not target stdout or pipe closure. Abort returns `aborted: true`; a pre-aborted signal launches nothing. Missing receipts, failed queries or forced supervisor termination remain unverified. The job kills assigned members when its final handle closes, but a supervisor crash during pre-join bootstrap cannot guarantee that an unassigned launcher is gone; it cannot execute an uncontained target.

### 10.4 Cross-project promotion

`/reflex global` scans `<home>/learned/<key>/*.md` (≤256 projects × ≤256 files, ≤64 KiB each) against each project's own log. A learned inject **wins** in a project when both arms have ≥`outcomeMinSamples` samples and its treated recovery rate is strictly higher than control's, and its identity is not tombstoned there. An identity that wins in ≥2 projects, and is not already a loaded user/pack rule, is proposed as an active `once: session` inject at `<home>/packs/learned/<slug>-<16 hex>.md`, with per-project evidence in the reason and the provenance footer.
The reserved `_harness` directory is excluded: harness lessons retain their measured learned lifecycle and are never auto-published as packs.

Publication is always an explicit interactive selection — never autonomy, never without a UI — because packs act in every project. The write is an exclusive create inside the real `<home>/packs/learned` directory (a link at `packs` or `packs/learned`, or any resolution outside `<home>`, is refused before anything is created) and must parse as an active pack inject; pack files are auto-trusted (§8). Once published it is an ordinary pack rule: `review` does not judge pack rules (§10), so remove or edit it by hand. Its learned footer carries no lane, so an `on: result` pack rule keeps only the failure-only replay gate (Example 6). Learned files kept in-repo (`learnedInRepo: true`) are not scanned.

### 10.5 Counts-only multi-host evidence export

Explicit offline `bun scripts/export-evidence.ts --home <dir> --day YYYY-MM-DD --out <file>` exports one envelope; use `--out-dir <dir>` for multiple groups. It never uploads or runs automatically. Frozen `reflex.evidence` version 1 is specified by `schemas/evidence-v1.schema.json` and semantic validation in `src/loop/evidence-schema.ts`; `conformance/evidence-v1.json` is the shared wire fixture. Every object rejects extra keys. Runtime is one of `omp`, `pi`, `claude-code`, `codex`, `antigravity`, `hermes`, or `openclaw`; rule hashes are full lowercase SHA-256, unique and sorted.

An owner-only identity file retains a random UUIDv4 export-install `host` and private 32-byte key. `project_key_hash` is lowercase HMAC-SHA256 of the UTF-8 project key using that private key; neither key nor raw project key is exported. Identity loss requires retiring the previous hub identity before overlapping uploads.

Windows are half-open UTC-midnight days, exactly 86,400,000 milliseconds, closed before export. Assign each complete writer session and all its fires to its own terminal `end.ts` day; defer open sessions. Score context strictly before the window's end with the shared outcome scorer before selecting sessions, retaining pre-window contamination history across midnight. Later activity cannot revise an already closed window's arms. Malformed/incomplete pools refuse export. Exclude session-less fires and sessions without unambiguous explicit runtime provenance, with local diagnostics.

Per rule, count distinct fired sessions, all fires (including shadows/controls), and delivered fires. Scorable empty arms contain zero counts and four zero metric pairs; unsupported endpoints have null arms. Each non-null arm contains `n`, `recovered`, and all four `UsageSums` metric pairs, excluding `cost_basis`. Counts, token sums and elapsed sums are nonnegative safe integers; USD sums are finite nonnegative numbers. Require recovered ≤ arm n ≤ sessions ≤ fires, delivered ≤ fires, metric n ≤ arm n, and metric n=0 implies sum=0. Missing prices remain missing coverage, not zero-priced observations. Session exposures are not additive across rules.

Worktree roots of one project and runtime are scored in isolation (§10.2) but exported as one stratum, because the wire carries no root: their disjoint sessions' counts and metric pairs add rule by rule, and an arm that is `null` in one root adopts the other's.

The central aggregator's immutable snapshot key is `(authenticated client, host, runtime, project_key_hash, window.start, window.end)`. Canonical JSON recursively sorts object keys and rule hashes with compact encoding. Identical retries contribute once and return the same receipt; different content at the same key conflicts (409). Corrections require explicit authenticated withdrawal before replacement. Reject unknown identities, another client's identity, and overlapping/non-day windows. Retain strata and label aggregates self-reported; pooling never automatically promotes, deletes or installs rules.

Privacy (§10): export uses an allowlist of counters, not scrubbed log serialization. No rule ids, filenames/bodies, prompts, results, commands, paths, arguments, facts, project/remote names, raw project keys, session/work ids, hostnames, model identifiers or model output can enter v1. Diagnostics stay local. HMACs, hashes and low counts/timing are pseudonymous, not anonymous: known rule bytes reveal content hashes and activity may be disclosed. Authenticated telemetry transport requires explicit client opt-in. This is distinct from registry design §7's public-PR export, grants no public publication consent, and does not implement registry installation/export.

Estimated or mixed-basis USD costs are not pooled: omit their USD coverage while preserving measured token/time dimensions. No `cost_basis` field exists on the v1 wire; a future v2 may add a separately labelled estimate sum.

---

## 11. Examples

### Example 1 — Project pnpm enforcement

`.reflex/pnpm-only.md`

```markdown
---
on: tool
match: command~^(npm|npx)\b
do: block
---
This repo uses pnpm. Run the same command with `pnpm` or `pnpm dlx`.
```

### Example 2 — Project self-test reminder

`.reflex/done-means-tested.md`

```markdown
---
on: stop
match: tools~^(?![\s\S]*bun test)
do: inject
---
You have not run the tests this turn. Run `bun test` before claiming done.
```

### Example 3 — User pack-conditional result hint

`~/.reflex/packs/python-uv/result-modulenotfound.md`

```markdown
---
on: result
match: text~(?:^|\n)(?:E\s+)?ModuleNotFoundError:
do: inject
when: has:pyproject.toml
---
This error usually means a missing Python dep. Try `uv sync` then re-run.
```

The pattern anchors the error line (§2), so a grep hit or source excerpt that merely names `ModuleNotFoundError` does not fire. The shipped pack deliberately omits `when: failed`: a traceback piped through `tail` exits 0 and would be missed.

### Example 4 — User pack-conditional tool block

`~/.reflex/packs/python-uv/block-pip.md`

```markdown
---
on: tool
match: command~(?:^|&&|\|\||[|&;\n])\s*(?:pip3?|python3?\s+-m\s+pip)\s+install\b
do: block
when: has:pyproject.toml
---
This project uses `uv`. Run `uv add <pkg>` instead of `pip install`.
```

### Example 5 — Pack with remote-gated `when:`

`~/.reflex/packs/git-safety/ask-force-push.md`

```markdown
---
on: tool
match: command~git push.*--force
do: ask
when: remote~github\.com/acme/
---
`--force` push to a shared branch. Confirm with the reviewer?
```

### Example 6 — Learned reflex (shadow)

`~/.reflex/learned/<project.key>/result-err-pnpm.md`

```markdown
---
on: result
match: text~ERR_PNPM|ELIFECYCLE
do: inject
once: session
state: shadow
---
Last time this exact failure showed `pnpm install --frozen-lockfile` followed by re-running with `--no-frozen-lockfile`.

<!-- reflex: learned 2026-10-15T12:00:00.000Z · project=1a2b3c4d5e6f · tool=Bash · sig=err_pnpm -->
```

`state: shadow` is mandatory for learned files; promotion is automatic after shadow fires in `promoteAfter` distinct sessions without an override, under `autonomy >= inject-only`, and outcome scoring (§10.2) can later remove it. The provenance footer (§1) records where the file came from and never injects.

Learned `on: result` remedies are **failure-only and lane-bound** (issue #8): mining admits a host-flagged error only when its stdout carries failure evidence — blank/whitespace output and a bare numeric count (`0`) are aggregate-status noise, never a signature, so no match-everything anchor can be minted; nothing beyond the host's own error flag is ever inferred (no invented primary-pipeline exit codes, and a grep zero-match alone is not failure). At replay the adapter evaluates them only on results the host reported with `isError` and only when the rule's `lane` digest (the worktree root that mined it) matches the session's own worktree — sibling worktrees share one learned store (`project.key` hashes the remote) but never a lane, so a foreign lane's fix command is never injected. Historical learned files without a lane digest are conservatively suppressed (never evaluated, never deleted); removing the footer re-classifies a file as hand-written. Hand-written result rules are untouched and keep firing on successful outputs.

Storage and lifecycle follow the same lane contract: a learned file's name/dedupe identity includes its lane, so sibling worktrees keep separate files for the same error+fix (each replayable only in its own lane), and a rooted re-mine beside a lane-less legacy file creates a new lane-stamped file beside it — the legacy file is never overwritten or removed. A lane is stamped per candidate, independent of retained rootless log history: the repeated-failure threshold must be met by rooted error rows alone (a rootless failure never counts toward it), and a candidate whose fix-command or fix-result rows lack `root` is stored lane-less (suppressed everywhere). Lane-less learned files are inert data — excluded from lifecycle entirely (never pruned, promoted or demoted), because replay suppression means they can never gather evidence again.

## 12. Session-scoped pack control

After `session_start` has initialized Reflex, a host integration may emit `reflex:set-pack-rule` on OMP's shared `pi.events` bus. For a **stop-only** rule, reconcile at `before_agent_start`, after startup/settings resolution and before that work's stop event:

```typescript
pi.on("before_agent_start", (_event, ctx) => {
  let acknowledged = false;
  pi.events.emit("reflex:set-pack-rule", {
    sessionId: ctx.sessionManager.getSessionId(),
    packPath: "orchestrator/feedback-on-stop.md",
    enabled: false,
    acknowledge: () => { acknowledged = true; },
  });
  if (!acknowledged) {
    console.error("An initialized Reflex runtime with session pack controls is required");
    void Promise.resolve(ctx.abort()).catch(error => console.error("Reflex turn abort failed:", error));
  }
});
```

- `sessionId` must match the receiver's own OMP session, not the log's per-writer evidence UUID. Each factory keeps its gates independently; shutdown unsubscribes its listener.
- `packPath` is a canonical forward-slash-relative `.md` path under `<home>/packs`, with at least a pack directory and rule filename. Basename-only, drive-qualified or absolute paths, traversal, backslashes, malformed fields and wrong-session requests receive no acknowledgement.
- `enabled` must be a boolean. Rules default to enabled. A valid request updates the session preference before calling `acknowledge` synchronously; an absent acknowledgement means suppression has not been established.
- Only that exact pack path is affected, not another pack's same-named rule or project/user rules. Preferences survive file reloads and navigation within the same native session ID, apply if the rule is loaded later, and reset when that native ID changes.
- Disabled rules do not evaluate, fire or consume `once: session`. Re-enabling does not replenish an allowance already consumed.
- Updates affect future evaluations only. An acknowledgement confirms the preference, not cancellation of an effect already delivered. `before_agent_start` does **not** guarantee suppression of the current prompt: prompt guards may already have run at `input`, and a prior `before_agent_start` handler may already have injected context. Prompt controls must be established before their earliest controlled hook; this example's reconciliation schedule guarantees only later stop evaluation, independent of handler registration order.
- Send `enabled: true` when a binding returns to its default. A caller requiring suppression must refuse to proceed without acknowledgement. On OMP 18.11, throwing from `before_agent_start` is logged but does not cancel dispatch; use the native `ctx.abort()` without awaiting it inside the hook and surface any rejection. In headless mode `ctx.ui.notify` may be a no-op, so the example reports dependency failures on stderr.

### 12.1 Subagent write and flow binding

A parent limits a dispatched subagent's writes, binds inherited flows, and/or declares its role `kind` with one line in the child's task text: `reflex-bind:` after optional leading spaces or tabs (CRLF tolerated; the key is case-insensitive), followed by one to three `;`-separated directives — at most one `write=` directive, at most one `flow=` directive, and at most one `kind=` directive (directive keys are exact; trailing/empty segments, duplicate directives, or unknown keys fail closed):
- `write=none` (read-only) or `write=` and 1 to 8 comma-separated paths, each trimmed, at most 1,024 UTF-16 units, free of control characters, and absolute after a leading `~/` is expanded to the home directory. The normalized path must not be a filesystem root: `/`, a Windows drive root or a UNC share root. Win32 paths must use a drive letter or UNC share, not a device namespace.
- `flow=` and 1 to 8 comma-separated `<scope>/<id>` entries (`scope` in `project`, `user`, `pack`; `id` matching `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`, deduped preserving order, no `#step` suffix).
- `kind=<role>` (`role` matching `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`). Precedence on OMP: `reflex-bind: kind=` > `REFLEX_KIND` > non-`"main"` `ctx.agent.name`.

Outcomes: a dispatch with no bind line leaves the session unbound (`write` unbound, `flows` empty, `kind` undefined); `flow=` or `kind=` alone leaves `write` unbound (never implying `write=none`); `write=...` alone binds write roots (`write=none` is the empty list; roots are normalized, deduped, order kept); two or more `reflex-bind:` lines, or any invalid directive, fail closed across the entire binding (`write` bound to no roots `[]`, zero inherited flows, and `kind` undefined, suppressing any profile `write` fallback too) — a parent that tried to bind and got it wrong must not get silent non-enforcement or partial inheritance.

Only an OMP subagent session binds, and only from its host-written dispatch record: the first branch entry with `type: "session_init"` and a string `task`, resolved at session restore/first hook. A main session never binds, whatever its prompts contain. Prompts, steering messages and the system prompt are never searched — the system prompt carries repository and skill text the parent did not write — and the binding never changes for that writer session. Nothing is inherited by a grandchild unless that grandchild's own `session_init.task` carries its own `reflex-bind:`.

Inherited flows resolve by exact `<scope>/<id>` against the subagent's trusted, loaded inventory (respecting §3 `has:`/`remote~` gates and `state: shadow`). Bound `start: parent` and `start: prompt` flows activate immediately once per subagent session in its isolated `FlowRuntime`, preserving completion across restore/subsequent calls, never restarting after `done`, never mutating the parent's snapshot, and never pushing `step.run` child flows. Bound `start: tool` and `start: result` flows become eligible to trigger on matching subagent signals. If any syntactically valid key is unavailable or ineligible, no new flows from that declaration activate. Reflex notifies the worker and emits a flow `reject` for each unresolved key (empty `hash` if absent from the applicable inventory). All worker tool calls are blocked, even while paused, until the binding resolves or the worker is restarted with a corrected dispatch.

In a bound session the OMP adapter derives one further `tool` field, `outside`: newline-joined `tool command|path` lines naming what falls outside the roots. For each target path of the call, a `scheme://` target is skipped; a leading `~/` is expanded; a relative path is resolved against the session cwd; the result is normalized as the roots are, and a target is inside when it equals a root or sits under one. Each target that is not inside contributes `<tool> <target as given>`. Under `write=none` only, a call with a `command` contributes `<tool> <command>`, and a call with neither path nor command contributes `<tool>`. No contributed line leaves the field absent; the field is absent in every unbound session, so `outside~` rules never match unbound sessions. It is a fact for rules, not evidence: it is never written to log rows and is not part of the LLM judge's signals.

This is a tripwire, not a sandbox: shell commands are matched as text and only under `write=none`, and symbolic links are not resolved.

A parent-side rule can require a dispatch to declare a bind line: the parent's own `task` call carries the dispatch text in `content` (§2), so `match: tool~^task$,content~<regex>` inspects what the child was sent before it runs.

### 12.2 Host providers

Host-specific integrations plug into the runtime through `HostProvider[]` passed via `ReflexExtensionOptions = { providers?: readonly HostProvider[] }`. All hooks are optional on `HostProvider` (`{ id, getClaim?, exemptTool?, keepBlockedForTurn?, blockForTool?, beforeBlock?, enrichRefusal?, observeExternalFlow?, onSignal?, onRestore?, onReset? }`), receive a `HostProviderContext` (`{ cwd, projectRoot?, sessionId, controlSessionId, isSub, paused, isCurrent(), errorKnown?, toolInput?, command?, stdout?, commandCwd?, signal?, toolHistory?, getBranch?(), warn?(), exec?, persist? }`), and must never crash the host:

- `getClaim(ctx)`: returns the host-confirmed `FlowClaim` (`{ thread, task? }`) read synchronously by `key:` flows (§13.5).
- `exemptTool(rule, signal, ctx?)`: synchronous pre-evaluation exemption on tool signals. Returning `true` skips `rule` for that signal without firing or spending `once: session`. Throwing fails closed (`false`, rule remains armed).
- `keepBlockedForTurn(rule)`: after a `do: block` tool rule spends its `once: session` allowance, returning `true` keeps that rule active for sibling calls of the same host turn (each is refused) while the allowance is still persisted once. OMP clears the state on `turn_start` and navigation reset.
- `blockForTool(rule, signal)`: synchronous pre-block marking for an eligible active non-shadow `do: block` tool rule whose static matcher did not match. Returning `true` fires the rule for this call (a marked block outranks `ask`/`inject`); throwing is treated as no match (`false`). Runs after resolution and again after a `beforeBlock` re-arm.
- `beforeBlock(rule, signal, ctx)`: async bounded pre-block confirmation invoked **only** when an unpaused active non-shadow `do: block` rule matched (never for non-matching calls, `shadow` blocks, `inject`/`ask` rules, or paused sessions). Returning `true` allows the call (re-resolving without the exempted rule and without spending `once: session`); `false`, throwing, or timing out fails closed and keeps blocking. If `ctx.isCurrent()` becomes `false` mid-flight (e.g. session switch or branch navigation), the result is discarded, `once: session` is not spent, and `ctx.persist` suppresses stale writes.
- `enrichRefusal(rule, signal, ctx)`: async bounded post-decision enrichment invoked after a block is decided. Fail-open: `undefined`, empty string, throwing, or timing out preserves the base refusal unmodified. Non-empty text is inserted before the rule's `\n— reflex <scope>/<id>` attribution suffix (§5.1).
- `observeExternalFlow(flow, run, ctx)`: async bounded projection returning `ExternalFlowObservation` (`{ active?, facts?, replaceFacts?, injected?, released?, externalOwned?, ext? }`) or `undefined`. Stale observations (`!ctx.isCurrent()`) are discarded. Only declared flow facts/values (never `returns`) apply. `released: true` suppresses `stop()` refusal without closing the run; `externalOwned: true` exempts the run from `guardTool()`/`wouldBlockTool()` (stored in `FlowRunSnapshot.ext._reflex`); provider state is persisted under `FlowRunSnapshot.ext[provider.id]`.
- `onSignal(signal, rawEvent, ctx)`: observe a signal and raw host event; may return a `Promise`, which the result path awaits (rechecking `ctx.isCurrent()`) before `getClaim`/`observeExternalFlow`. `onRestore(entries: readonly SessionEntry[], ctx)` and `onReset(ctx)` restore branch-local provider entries on start/branch/compaction and reset provider state when `controlSessionId` rotates.
- Tool provider contexts carry `toolHistory: { lines, index, rules }` (calls this turn, ending at the call under evaluation), `getBranch()` (a safe host branch read, `[]` on error), and result contexts carry `warn(message)` (host advisory diagnostic).

**Hook-engine & multi-host support (`src/hooks/engine.ts`, `src/hooks/providers.ts`, `src/hooks/cli.ts`).** The shared hook engine accepts `providers?: readonly HostProvider[]` and `providerTimeoutMs?: number` on `HookOptions`, bringing `HostProvider` to Antigravity, Codex, Hermes, Claude Code, and OpenClaw (which shares `HookOptions` in-process):
- Each hook invocation restores prior provider entries from the session journal (`onRestore`), awaits `onSignal` and reads `getClaim` on prompt/tool/result/stop signals, runs `exemptTool` / `blockForTool` / `beforeBlock` / `enrichRefusal` on `PreToolUse`, and runs `observeExternalFlow` on `UserPromptSubmit`, `PostToolUse` (for `bash` commands), and `Stop` (before flow stop refusal). `keepBlockedForTurn` is OMP-only: process-per-hook hosts have no durable same-turn state.
- `ctx.persist(customType, data)` appends directly to the session journal; `ctx.exec(cmd, args, opts)` provides a bounded shell-free `execFile` helper (with `stdin` optional via child process or bounded timeout).
- Dialects whose `PostToolUse` hook omits command stdout set `omitsToolStdout: true` (e.g. Antigravity, §17.3); the engine passes `ctx.stdout === undefined` to `HostProvider` callbacks so providers distinguish omitted stdout from empty output (`""`), while preserving canonical `on: result` text extraction.
- `FlowRuntime.exportBinding` / `importBinding` serialize `key:` flow start bindings (`keyedStart: true`) alongside active run bindings so `key:` flows resolve their `getClaim` run across process-per-hook invocations.
- **Trusted home-only module loading (`src/hooks/providers.ts`).** Subprocess callers (`dist/reflex-hook.js`) load provider ESM modules only from explicit CLI flags (`--provider <abs-path>`, repeatable) and the user-owned `<REFLEX_HOME>/config.json` (`providerModules`: string[] of up to 16 absolute regular-file paths; `providerTimeoutMs`: clamped `100..15000`). Relative paths, symlinks, non-regular files, and project-local `.reflex/` files are refused; load errors fail open without breaking the host. A reflex `.md` file can never specify or load provider code.

## 13. Flows

A flow is one `.md` file describing an ordered workflow over enumerated **facts**. The first step whose guard holds is the **current step**. The runtime derives a stop block, act guards and one step instruction from it. Design rationale and the Gatekeeper worked example: `docs/archive/specs/2026-10-16-reflex-flows-design.md`. This section is the contract.

### 13.1 Files and loading

A file whose frontmatter has a `flow:` key is a flow, not a reflex. It lives in any reflex directory (§7) and uses the same per-file and per-domain caps, the same trust rules (§8; project flows are trusted by hash, and `/reflex trust` covers them), and for user/pack flows the same `has:`/`remote~` load gates (§3). The file stem is the id; deliveries are attributed `<scope>/<id>#<step>`. Flow ids are unique per scope: one runtime identity cannot back two files, so when two loadable flows in one scope share a stem, only the lexically first path (forward slashes, plain byte compare) loads and every duplicate is rejected at load with a visible `ReflexError` — exactly `flow: duplicate id "<id>" (<path>)`, `<path>` being the rejected file relative to the home (user/pack) or the project root (project), forward slashes — never a silent override. Session pack control (§12) does not apply to flows.

Inventory-independent leaf checks precede duplicate arbitration: an exhaustively invalid leaf file cannot suppress a later loadable same-scope/id file.

Frontmatter: `flow: 1` (required), `start: <prompt|tool|result> <matcher>` or `start: parent` (required; `<matcher>` accepts §2 `FlowMatcher` — regex, `cmd`, `path_glob`, `args.`, `,` AND, `|` OR, no `llm:` — over `prompt` (`text`), `tool` (`tool`, `command`, `path`, `content`, `outside`, `path_glob`, `cmd`, `args.`), `result` (`tool`, `text`)), `params: <p1[, p2, ...]>` (optional on `start: parent` flows only; 1–16 unique parameter names matching `[a-z][a-z0-9_-]{0,47}`), `ttl: <n><s|m|h|t>` (optional; `t` = tool calls), `state: active|shadow`, `when:` (`has:`/`remote~`/`sub`/`kind:`/`model~`/`env:`; `failed` and `flow:`/`!flow:` are rejected at load), `lifecycle:`, `key: thread|task` (optional, §13.5). A parent-start definition activates by a checked `run:` push in main sessions, by `profiles.json` `flows:` activation (§8.2), or via explicit OMP `reflex-bind: flow=...` subagent inheritance (§12.1), never by an unbound host signal. Flows with `when: sub` are lightweight subagent flows: they must start on `tool` or `result` (never `parent` or `prompt`), may only use `terminal: done` (never `wait` or `user`), and cannot use `run:`.

`key:` needs `start: tool`, and a keyed flow cannot use `when: sub`, `run:` or `force:`. Errors: `bad key value "<v>" (expected thread or task)`, `key: needs start: tool`, `when: sub flows cannot use key:`, `step <name>: key: flows cannot use run:`, `step <name>: key: flows cannot use force:`.

### 13.2 Sections

Optional `source: <literal direct-command argv prefix>` is legal only beside read and sets. See §13.4 for invocation/run-marker validation.

1. `## facts` (first): `from: <tool matcher>` (required only when some step uses `sets:`, §13.3; without it no FACT block could ever be accepted), optional `shared: <tool matcher>` (§13.6: producers that may overlap each other; needs `from:`), then `name: v1 | v2 | …` lines with an optional `# comment`. `?` means unknown and cannot be declared; `from` and `shared` are not fact names. Both `from:` and `shared:` accept §2 `FlowMatcher` (no `llm:`) over `tool`, `command`, `path`, `content`, `outside`, `cmd`, `path_glob`, `args.`.
2. One `## <step>` per step, in priority order. Key lines first, then the body (1–400 chars):
   - `when:` (required) — comma-AND of `fact=v`, `fact!=v`, `fact=v1|v2`; `?` is allowed.
   - non-terminal: `act: <tool matcher>` and either `sets: f1, f2` (single) or one or more `ok:` lines. `act:` accepts §2 `FlowMatcher` (no `llm:`) over `tool`, `command`, `path`, `content`, `outside`, `cmd`, `path_glob`, `args.`.
   - `read: <tool matcher>` in place of `act:`, with `sets:` (not `ok:`): the step's act only re-reads state (a census). It accepts the same `FlowMatcher` forms as `act:`. It is this step's act like any other, and it is also **in turn at every non-terminal step** (§13.6), so a run can always re-derive its facts after an ambiguous or failed act instead of waiting for `ttl`. Declare only commands with no side effect.
   - `unless: <tool matcher>` (optional on `act:`/`read:` steps only; forbidden on `terminal:` and `run:` steps; duplicate `unless:` and `llm:` predicates are rejected): deterministic `FlowMatcher` negation paired with the step's `act:`/`read:` (using §2 two-phase per-segment/residual and per-path exclusion). Matching `unless:` suppresses both out-of-turn blocking and current-step admission/`sets:`/`ok:`/`fail:` intake.
   - `ok: [<condition>, …] => <fact>=<value>[, …]` — split on the first `=>`; each condition is a §2 matcher carrying a `tool~`, `command~` or `path~` prefix (fields recorded at the call's admission) or `text~` (the result output), comma-AND using the §2 structural `field~` prefix splitter so commas inside `{m,n}`/`{m,}` quantifiers, character classes, parenthesized groups, or `\,` escapes (as well as single-condition commas) do not split; an empty left side matches any non-error result of the act. Lines are tried in order; the first whose conditions all hold applies all its assignments together.
   - `fail: [<condition>, …] => <fact>=<value>[, …]` (optional, any number, only on a step with `ok:` lines) — the same form (and the same structural comma-AND splitter), applied to an **error** result of the act instead (§13.4). It lets a flow require a command to fail first — a test that reproduces a bug must fail before the fix — where the command's own exit status makes the host report its result as an error. An empty left side matches any error result that carries text.
   - terminal: `terminal: done|wait|user`, with none of `act:`, `read:`, `sets:` or `ok:`.
   - `recap: <text>` (optional, any step, 1–120 chars): delivered instead of the body when the step becomes current again in the same run (§13.6). Errors: `step <name>: empty recap:`, `step <name>: recap longer than 120 chars`, and the duplicate-key error.
   - `silent: true` (optional, any step but `run:`): the step never delivers step text and never refuses a stop (§13.6); act guards, `ok:`/`fail:` and FACT intake apply as usual. An await-confirmation step: the run waits in it without telling the model anything. Errors: `step <name>: silent: must be true`, `step <name>: silent: does not apply to run: steps`.
   - `run: <scope>/<id>[(k1=v1, ...)]`: invoke an exact loaded parent-start child, optionally binding all declared `params:` of that child. Quoted values (`"..."` / `'...'` with `\\`, `\"`, `\'` escapes) and unquoted values (trimmed up to `,` or `)`, internal spaces permitted, `{{param}}` pass-throughs permitted) are supported; control characters, empty values, duplicate keys, trailing commas, unclosed quotes, and empty `()` are rejected. When the child declares `params:`, single-pass `{{key}}` substitution runs across sections (matchers, `unless:`, guards, `run:` arguments, `body`, `recap:`) before post-substitution validation and state-space checking. It excludes `act:`, `read:`, `source:`, `sets:`, `ok:`, `fail:` and `terminal:`; `when:`, body and optional `recap:` still apply. Each distinct child creates an implicit fact named by its id, with domain `done | wait | user`, initially `?`. Its run step must guard on that fact being exactly `?`. The child can run only once per parent activation.
   - `owner: <id>`: only on `wait`/`user` terminals; required throughout a stack-capable root or child. Names are 1–48 lowercase letters/digits/underscore/hyphen, starting with a letter. A visible routing label, not dispatch or authority. Legacy unstacked files may omit it (`scheduler` for wait, `user` for user).
   - `force: <tool-name>`: optional on act steps only, stored as `forceTool`; literal `[A-Za-z0-9_.:-]+`, 1–64 characters, no arguments or permission grants (§13.6).
3. `## never` (optional, last): `<step> when <guard>` invariants.

Facts in no step's `sets:`, `ok:` or `fail:` assignment are **free** (escape hatches), except implicit child return facts. Return facts are never free, never FACT-writable and never `sets:`/`ok:`/`fail:` targets. A declared fact or distinct child identity colliding with a return fact's id is E1. An empty authored facts section is valid when the implicit return facts make the effective domain nonempty.

### 13.3 Load rules

Source declarations are capped at 256 characters and 8 prefix words. Empty, duplicate, unsupported shell syntax and source on acts/terminals fail E1. A source-owned fact cannot also be written by an unrelated producer; multiple source reads may share ownership only with identical argv prefixes.

Each is a `ReflexError` (message prefixed `flow:`): every step has `when:`; guards name only declared facts/values; ≤32 steps, ≤16 facts, ≤16 values per fact, ∏(|values|+1) ≤ 262,144; and the §13.7 check reports no error. `ok:` lines load-check the same way: `sets:` and `ok:` are mutually exclusive and a non-terminal step needs one of them; every condition carries a `tool~`/`command~`/`path~`/`text~` prefix and compiles; each line has `=>` with one or more unique declared `fact=value` assignments. `read:` follows `act:`'s rules plus: `step <name>: use act: or read:, not both`, `step <name>: read: needs sets:, not ok:`, `step <name>: a terminal step has no read:`. `fail:` lines load-check as `ok:` lines (their messages say `fail` where `ok:`'s say `ok`, e.g. `step <name>: fail: needs "=>"`) plus: `step <name>: a terminal step has no fail:` and `step <name>: fail: needs ok:, not sets: or read:`. `from:` is required only when at least one step uses `sets:`; `shared:` without `from:` is a load error. A guardless step is forbidden because it absorbs every unhandled state and hides gaps from the checker. Guards never compare facts or count: tools compute, flows route.

Child resolution uses only the trusted, applicable loaded inventory, by exact key; a missing, untrusted, invalid or non-parent-start child fails the referencing root. No filename/stem fallback across scopes. Resolve dependencies in key order, with call sites in step order. For parameterized children (`params:`), every call site must supply an exact match of declared parameters (missing, extra, or malformed parameters fail E1), instantiate the child via single-pass `{{key}}` substitution, and validate the instantiated definition with full matcher/ReDoS/cap/guard/body checks and per-call-site stack BFS (keeping base `<scope>/<id>` for `E6` cycle and depth `2` checks). Uninstantiated `params:` templates still validate `run:` targets, parameter-key sets, and `E6` push cycles when checked directly. Implicit facts count against every existing fact/value/assignment cap. Each root may resolve at most 32 definitions and have at most **2 total frames** (root plus child); grandchildren fail E1 even without a cycle.

### 13.4 Fact intake

A tool result yields facts only when: (1) its `toolCallId` maps to a call whose fields matched `from:` (recorded at `tool_call`) in the **same activation/run**; (2) it is not a host error; (3) the facts are the **trailing** contiguous `FACT <name>=<value>` lines of the output (a repeated name voids the block); (4) non-free facts come from a call that matched the act of the step current at call time, which is still current — or from a call admitted as a **read** (§13.6) while the step current at call time is still current; (5) that step's `sets:` (for a read, the read step's `sets:`) are all present with declared values — then they apply together, else none (`reject` row). A declared non-free fact outside those `sets:` does not void a result that satisfies (5): it is dropped, never applied, and the `facts` row carries `reason: stale flow render: dropped <names>`. This is a producer newer than the flow the run started with (a step's `sets:` grew under a running session); the run keeps its flow, and since only the step's own `sets:` change, the §13.7 model is unaffected. A step without `sets:` rejects such a fact as before. Free facts need only (1)–(3). An accepted set resets the stuck counter, except that a read's set resets it only when it changes the current step: re-reading an unchanged state is not progress. Re-entry invalidates earlier calls even if the new run reaches the same step.

Within a Director, only the leaf frame accepts tool admission and assignments. Suspended parent facts never accept child output, and child facts/generations are private. A stacked binding retains the root key, `rootGen`, leaf key `frame` and leaf generation `gen` in addition to every existing binding field. A completion from a popped frame or another instance cannot set facts. The only cross-frame assignment is the runtime's atomic terminal return.

**Act-success facts.** A non-error result of a call admitted as the current step's act applies, before and independently of FACT intake, the admission step's first `ok:` line whose conditions all hold against the fields recorded at admission plus the result text — whether or not that step is still current. All of that line's assignments apply together with the same fact record as a FACT set (value, time, tool-call count), reset the stuck counter and persist; no matching line, an error result or a call from a previous run applies nothing. `ok:` needs no `from:`. Ceiling: concurrent admitted calls' assignments apply in result order — the last result wins.

**Act-failure facts.** An error result of a call admitted as the current step's act applies, in place of `ok:`, the admission step's first `fail:` line whose conditions all hold against the fields recorded at admission plus the error text, with everything else as act-success facts (same fact record, stuck reset, persistence, late results still apply). An error result with empty text — a refused ask, a host denial — applies nothing. An error result never feeds FACT intake (§13.4 rule 2). The error text is the host's: OMP's tool error output; Claude Code's hook `error` (§14.3).

**Producer ordering.** `FACT @…` is a reserved namespace. The block may contain one `FACT @seq=<n>` line: the producer's ordering key, a decimal integer without leading zeros of at most 15 digits, increasing with every state change the producer observes. It is not a fact. A reserved line inside or adjacent to the trailing block that is not exactly a valid, unrepeated `@seq` (for example `FACT @seq=4.0`, `FACT @seq`, or `FACT @note=x`) voids the block (`bad @seq`, `fact "@seq" repeated`, or `reserved FACT line is not @seq`) rather than ending the scan, so a malformed key can never be dropped while the facts beside it are accepted. `@seq` alone is not a block: no facts were applied from it, so it does not move the mark. When a bound result of the current run carries `@seq` (after rules 1–3), a value not greater than the highest `@seq` already seen from that run is a **stale snapshot** and is rejected; otherwise it becomes the new high-water mark — even if rules 4–5 then reject its facts, because a newer snapshot exists. The mark is part of persisted run state (one snapshot per result) and resets on activation/re-entry. A flow that declares `shared:` requires `@seq` on every bound result; one without it is rejected. Flows without `shared:` accept results with or without `@seq`. Fact names are compared as own keys: a fact named like a host object member (`constructor`) is an ordinary fact.

OMP's adapter removes only an exact native Bash annotation suffix before **fact intake**: `Wall time: <seconds to two decimals> seconds`, optionally followed by the host's temporary-shell notice; or the temporary-shell notice alone. This requires a successful `bash` result with finite nonnegative `details.wallTimeMs`, boolean `details.wallTimeNoticeEmitted`, no timeout/async flag, and no nonzero exit code. The wall-time line is removed only when `wallTimeNoticeEmitted` is `true` and the line agrees with `wallTimeMs`. OMP exposes no temporary-shell flag, so a notice with no wall-time line before it is removed only when the adapter itself corroborates it: the call **overlapped** another bash call that Reflex admitted (another one was admitted before this call's result), which is exactly when the host's session shell is busy. Overlap tracking is per session and cleared at each turn start, when every call of the previous response has resulted. A session shell held by something Reflex never saw (a background job) is not tracked; such a result stays unnormalized and fails closed. CRLF is supported. This is narrow metadata corroboration, not authenticated output provenance. Other trailing output, mismatched annotations, failed results and uncorroborated notices are not normalized. Raw logs, ordinary rule matching, result-trigger matching and model-visible output stay unchanged; the generic FACT parser remains strict.

OMP's final byte-column truncation notice is removed before those annotations only when its exact artifact reference, byte width, and first/last line match `columnTruncated` in `details.meta.limits` or legacy `details.limits`. If both shapes supply column metadata, both must corroborate the notice. Application text following the FACT block is never removed.

**Declared sources (R1, §§13.2–13.4).** A read with sets may declare `source: <literal argv prefix>` (256 characters, at most 8 words). Empty/duplicate declarations, source on acts/terminals and competing ownership are E1. Multiple source reads may own a fact only with identical prefixes. The restricted recognizer accepts literal whitespace-separated argv words, with quotes only for literal whitespace; it rejects shell syntax, expansions, assignments, escapes and wrappers. Executable tokens compare completely and case-sensitively without path resolution. Admission requires read/from matching, exact prefix, and exactly one `--reflex-run <gen>` pair. Instructions and full refusals include `Reflex run: <gen>`. Output requires exactly one `REFLEX-RUN <gen>` line immediately before the trailing FACT block; sets remain atomic and complete. Other producers and free-fact escape hatches cannot supply source-owned facts. UUIDs are visible correlation, not authentication; executable/PATH integrity remains operator-controlled. No-source flows retain prior behavior; generic FACT and `@seq` grammar is unchanged.

**OMP async intake (§13.6).** Valid initial `details.async = {state:"running",jobId,type:"bash"}` binds the job to the original admitted call and settles its foreground slot with no FACT/ok/fail assignment; malformed async metadata also applies nothing. Final custom `async-result` message_end delivery never starts a flow. The pinned agent-attributed envelope has display/timestamp and ordered jobs under `details`, with report-source metadata. Exactly one text body plus non-text blocks is supported. Require the exact enclosing system-notice single/batch template and matching ordered ids; reject missing/duplicate/reordered identities, nested wrappers and ambiguous separators. Never bind by command/label/agentId/prose or follow artifacts. Completed jobs enter success intake once, failed jobs error intake only, cancelled jobs release without assignments, running updates do nothing. Late FACT/source intake retains current-step binding; ok/fail retain admission-step semantics.
This intake applies in both main and subagent sessions, matching only jobs admitted by the receiving session. Subagent `session_stop` remains ignored.

Previews/truncation/incomplete output supply no assignments and release the identified producer; recovery is a fresh synchronous read. Async normalization is separate: successful Bash output may remove only an exact terminal two-decimal wall-time suffix with finite nonnegative per-job duration and displayed time no greater than duration rounded up to a centisecond. A following exact temporary-shell notice additionally requires saved overlap. Otherwise suffixes remain output. Raw/model-visible text and ordinary rule logs are unchanged. This is metadata corroboration, not authenticated provenance. Installed-host parity with the verified local OMP checkout is **[UNVERIFIED]**.

Mixed async deliveries validate every job identity and body boundary before extracting Bash results; other job types supply no facts. Capture loss and incomplete output reject only the affected job, never a complete peer in the same valid delivery.

`ttl`: a fact set more than `ttl` ago (wall clock, or tool calls for `t`) reads as `?`.

### 13.5 Activation

A signal `start` match activates the root with every fact `?`; re-entry discards its children and pending admissions and creates a fresh root generation. `start: parent` never matches a signal. A current `run:` suspends its parent and pushes a fresh private child. **Any** child terminal pops that child, assigns `done`, `wait` or `user` to the parent's implicit return fact, and recomputes the parent; child wait/user are outcomes, not asynchronous suspension. Only settled root wait/user allow stop and keep the root active; root done deactivates. Parent ordinary TTL facts age while suspended and expiry is recomputed after return; implicit return facts never expire. A hash change or removal of any frame discards the whole stack once, not just its child. Main-only flows never activate in subagents; subagent sessions run only `when: sub` flows (both OMP and Claude Code) and OMP `reflex-bind: flow=...` inherited flows (§12.1) in isolated subagent state without pushing `start: parent` children or requiring `session_stop`/`Stop`. Main sessions never activate `when: sub` flows.

**Keyed re-entry (`key:`).** A keyed flow is opt-in and reads the host's **confirmed session claim** `{thread, task?}` via `HostProvider.getClaim(ctx)` (or the host's `claim` callback); its key is the claim's `thread` (`key: thread`) or `<thread>/<task>` (`key: task`, no key without a task). A host that provides no claim (Claude Code today) never starts a keyed flow. A tool call matching a keyed flow's `start:` (lone usage calls excepted) neither starts it nor is guarded or bound by it; the call's result does, after the host has read any claim from that result. An empty-text error result does nothing; with no key the result logs `reject` `no confirmed claim` and changes nothing. Otherwise the key selects the run: the current run when it has that key — finished or not, with its facts, injected step and delivered-step set intact, so nothing resets and no step text repeats; else the run that key last had in this session, resumed (`reentry`), with the current run set aside under its own key; else a fresh run (`start`) with every fact `?`. A finished run stays finished: later starts with its key change nothing. Then, when the selected run is active and the call matches its current step's `act:`, the result applies that step's first holding `ok:` (or, on an error, `fail:`) line as act-success/act-failure facts (§13.4). Each keyed run's snapshot carries its key as `claim`; restore keeps the last snapshot per key and makes the last one overall current. A flow file change discards set-aside runs with the current one. Flows without `key:` keep the reset-on-start semantics above.

OMP's claim (via an orchestrator's ledger provider): a successful foreground `bash` call of `<ledger-cli> … orch <verb>` whose JSON receipt carries `session_claim` `{status: "ok", kind: "orch_thread", ref: "<thr_id>"}` (thread) or `{status: "ok", kind: "orch_task", ref: "<thr_id>/<task>"}` (thread and task). A skipped, failed or missing claim, an error, timeout, async or nonzero-exit call confirms nothing and leaves the previous claim. The claim lasts for the host session: it survives branch, tree and compaction navigation and clears when the host session id changes.

### 13.6 Per-signal behavior

| Signal | Behavior |
|---|---|
| prompt / tool / result / batch end | When the current step differs from the last injected one, `Flow <id>, step "<step>": <body>` is appended to that event's delivery (after reflex injects; flow text is outside `injectBudget` because dropping it would disarm the flow). A step with `recap:` whose full body was already delivered in this run gets `<recap>` in place of `<body>`; the run's delivered-step set resets on activation and re-entry. When a `run:` step pushes a child flow, the parent frame records that `run:` step as its last injected step so returning from the child to a previously delivered step (for example after an ordinary TTL fact expires while suspended) re-delivers its `recap:`. Its `step` log row carries `recap: true` or `recap: false` (absent for steps without `recap:`). Blocks and stop refusals always carry the full body. **One step per batch:** a `result` delivers no step text while another admitted call of an active run has not resulted (its batch is still running and may move the step again); the batch's last result delivers the step current after all of them, so a step the batch moved past is never delivered. A host whose calls of one batch may run one after another without announcing the rest (Claude Code, §14.2) delivers no step text on `result`, nor on `tool` once a call of the batch has resulted, and delivers at the batch end instead. |
| tool | A call matching the `act:` of a step other than the current one is blocked with the current step's body. A call matching `from:` is also blocked while the same deliverable flow run has an admitted fact-producing call in flight, unless it and every in-flight producer match `shared:`; retry after its result (in-flight serialization applies only to flows with `from:`; a flow without it never serializes). Otherwise a current-step act passes. **Reads:** at a non-terminal current step, a call whose every matching act belongs to a `read:` step passes as a read of the first of them; a call that also matches any non-read act is that act (blocked out of turn unless it is the current step's), and a read at a terminal step is blocked as before. A delivered reflex block takes precedence; a flow block outranks reflex `ask`/`inject`. |
| stop | Refused with the current step's body while any active flow is at a non-terminal step that is not `silent:` (after reflex stop blocks, before asks/injects). |

Refused approval requests must release their call binding without accepting facts; OMP does this when its ask dialog refuses.

Brakes: after `flowStuckAfter` (1–20, default 3) consecutive refused stops at one step with no accepted fact, the flow logs `stuck`, deactivates, notifies and allows the stop. Once `maxStopBlocks` (1–50, default 5) stop blocks were delivered in one flow run, further ones are logged as `brake` and not returned; the count belongs to the run, so a re-entry starts a fresh budget. `stuck` and the first `brake` of a run also persist a `dev.reflex.flowstuck` session entry `{key, event, step, reason, err?}` (`err` is the hash of the run's last failed tool result), the structured record a host turns into a machine-failure report. A call whose command is a lone usage request, `<bin> [subcommand …] -h|--help` with the help flag as the final token of the command proper, no other flag and no shell operators in it, is neither an act nor a producer and is never out of turn; `sort -h file` or `journal --since 1d -h` still gate. The usage request may carry an optional trailing `2>&1`, then at most one read-only filter — `| head` or `| tail` with an optional simple numeric argument (`40`, `-40`, `-n 40`), or `| sed -n <n>[,<m>][pd]` — then an optional `| less` or `| more`, in that order and nothing else; a second filter, any other program, or any other redirection such as `> out.txt` still gates. A failed result with empty text (a refused ask) leaves `err` unset, and a bound call names only the runs it was admitted under.
The diagnostic belongs only to a failing call bound to that run's producer, read or act. Unbound and unrelated admitted calls never replace it. Accepted `ok:`/`fail:` assignments and FACT progress that resets the stuck counter clear the stale diagnostic (#223).

**Director/ForceTool escalation.** The preceding legacy consecutive-stop rule remains unchanged for singleton flows without `force:`. Stacks and opted-in act steps start at `inject`, then enter `block` at the first no-progress event. Count once per delivered stop refusal, delivered forcing-tool refusal or completed current act leaving the same effective facts/leaf step. Only a changed value or changed leaf step is progress: unchanged reassignment or re-reading cannot rearm the counter. In block stage, unrelated tools are refused too; the current act, valid reads and lone-help exemption remain available. Parent non-current acts cannot veto the child's act.

A completion admitted on an earlier step may still apply its permitted fact assignments, but never charges the current step's force budget.

The next no-progress event **after** `flowStuckAfter` attempts tries at most one native named-tool opportunity, and only if R5 `resolveHost(book, host, version).nativeToolChoice === "named"`, a literal `force:` tool is present and its matcher is representable. The current native seam represents only single-condition `act: tool~^<escaped-forceTool>$`; multi-field `and` matchers, command/path and more complex regex matchers skip native forcing. `"none"`/`"unknown"` (both shipped profiles are unknown), a missing tool or an unrepresentable matcher skip native forcing and Fail at the bound before another refusal. A delivered native opportunity replaces that refusal (no extra stop refusal); its next no-progress event Fails. No invented arguments, provider calls, tool execution or permission mutation is a fallback. An adapter must report actual delivery before consuming a native attempt. With bound 2 and no native opportunity, two refusals deliver; the third allows stop and emits needs-owner evidence.

`maxStopBlocks` remains a root-run budget across child pushes/returns. Stuck, brake, runtime depth/stabilization overflow or failed escalation releases the whole stack and its admissions, allows stop and emits one existing `dev.reflex.flowstuck` record with `disposition: "Fail"` and `needs_owner: true`; failure is never a successful child outcome. At most 32 active roots per writer, 2 frames per root and 64 push/pop stabilization transitions per host event are allowed. Extra activation is visibly rejected, never evicts an existing root. There is no polling, scheduler or automatic restart.

| Disposition | Meaning |
|---|---|
| Pass | No intervention from this stack; other roots/rules still apply. |
| Continue | The actionable leaf owns the instruction/refusal. |
| Yield | Settled root wait/user; persist exact flow, step, owner and terminal. |
| Push | Recorded child creation transition; stabilize before instruction delivery. |
| Done | Child terminal return or root completion transition. |
| Fail | Stack released with existing needs-owner evidence; no successful return. |

Persist the final settled disposition after stabilization, not an intermediate Push/Done. Inject only the settled leaf/root body, preserving the one-step-per-batch barrier; intermediate terminal bodies remain evidence. Independent roots still use ordered block-wins/conflict handling. Only members of a stack stop evaluating independently.

Multiple independent root stacks evaluate independently. A call one root allows and another blocks is blocked, with conflict evidence attributed to the roots. Sharing a child definition never shares a Run, facts or generation.
Concurrent fact producers are refused **before execution**, never awaited inside the hook: a host may prepare a whole batch before executing any call, so waiting there can deadlock. A final result, including an error, consumes its call binding. A running acknowledgement moves it to pending jobs without assignments. A refused call has no fact binding; its result cannot advance the flow. An unacknowledged foreground producer whose result never arrives is abandoned at the next turn boundary: turn start and prompt release earlier foreground bindings (shared and exclusive alike), but never acknowledged pending jobs. A foreground result arriving after release is ignored. Pending completions use their saved original admission. This serialization applies only to deliverable active flows, not paused or shadow flows.

`shared:` relaxes it like a host's shared/exclusive tool scheduling: calls matching both `from:` and `shared:` may be in flight together; a non-shared (exclusive) producer never overlaps any other producer of the run. Results of overlapping shared calls can arrive in any order, so §13.4 producer ordering rejects an older snapshot that would otherwise overwrite a newer one. Declare only producers whose execution is safe to batch (typically reads); act-guarding, step binding (§13.4 rule 4) and every other rule still apply to each call.

Pause stops delivery (no injections, blocks or stop refusals) but facts and steps still advance.

The root's pause/shadow status gates its whole stack; a shadow child also makes that stack observational. Shadow simulates decisions and divergence but never delivers, serializes producers, consumes delivered attempts or writes stop/needs-owner state. Pause delivers nothing and consumes no force attempt; unpause resumes the saved stage.

### 13.7 Check

From the all-`?` state: a non-terminal current step may set its `sets:` to every combination of declared values; a step with `ok:` lines instead contributes one act-edge transition per `ok:` line and then per `fail:` line (that line's assignments applied together) plus the no-effect self-transition; at a non-terminal current step each `read:` step's `sets:` may also take every combination (**read edges**, enumerated once per distinct pair of `sets:` and assignment of the facts outside them, since their targets depend on nothing else; they are not act edges, so E4 ignores them); while active (any step but `done`) each free fact may take any value. Reachable states are explored exhaustively, and every explored edge counts toward one cap — `sets:` combinations, `ok:` and `fail:` line edges, the no-effect self-transition, read edges and free-fact edges alike — of at most 4,194,304 transitions; crossing it on any edge kind is E1. Exploration is bounded: an edge is counted against the budget before it is taken, so the 4,194,305th edge is never taken — it is not counted and its target never enters the stored state set — and when E1 fires `transitions` equals 4,194,304 exactly while `reachable` reports the states stored when the bound hit. The checker enumerates edges in one order — per state: `sets:` combinations, then `ok:` lines, then `fail:` lines, then the no-effect self-transition, then read edges in step order, then free-fact edges in fact declaration order; states in discovery order — so a bounded run reports identical numbers in either runtime.

| Code | Error |
|---|---|
| E1 | structural rule (§13.3) or too large to check |
| E2 | deadlock: a reachable state no guard covers |
| E3 | a step never current |
| E4 | a reachable state with no path to a terminal step over act edges only (free facts cannot mask a dead end) |
| E5 | a `never` line whose step is current while its guard holds |
| E6 | resolved push graph has a cycle, including self-push; report the shortest key/step cycle before state exploration |
| E7 | a child terminal is unreachable from its fresh state, or a never-current parent branch requires outcomes its child cannot return; report once per terminal/branch with call site and impossible outcomes, instead of duplicate E3 |

Warnings: no `user` terminal (suppressed on `when: sub` flows, where `terminal: user` is illegal); a fact no guard reads. `/reflex check [flow]` reports loaded flows and the full findings of flow files that failed to load; `pnpm flow:check <file|dir>…` is the CI form (exit 1 on any error).

`flow:check` resolves the supplied file/directory inventory before root checking. A root file alone reports its missing child rather than guessing a neighbor. Parse/check are pure; filesystem discovery is outside them. Per-file findings remain available with an additional root stack report. The checked state is the ordered frame path, each finite fact assignment and suspended run step. Push starts all-unknown child facts; only leaf act/read/free-fact edges execute; terminal pop assigns the actual return value. Never invent done/wait/user edges: a branch accepting done|wait is valid when done is possible, even if wait is not.

`--scope user|project|pack` applies to following file/directory arguments until the next scope flag (default `user`). A single invocation may supply mixed-scope inventories without rewriting flow identities.

E2–E5 apply to reachable stack states, with root, frame path and shortest push/act/return counterexamples; a suspended parent is not a deadlock. E4 excludes read/free-fact/expiry escapes and operational Fail. Expiry adds unknown-value edges for ordinary TTL facts, including aging while suspended; return facts never expire. Enumerate push/pop before existing leaf act edges and expiry after free-fact edges. Per root, cap reachable stack states at 262,144 and explored transitions at 4,194,304, including push/pop/expiry. Enforce caps before insertion/traversal; never partially admit a root. E1 reports exact stored reachable/transition counts and the bound hit.

### 13.8 State and evidence

Run state (activation, facts with set time and tool-call count, injected step, stuck counter, producer `@seq` high-water mark, steps whose full body was delivered) is persisted as a `dev.reflex.flow` snapshot per mutation (the snapshot carries the run's delivered stop-block count) and each delivered flow stop block as `dev.reflex.flowstop` (an audit record; the brake counts from the run snapshot), both host session custom entries rebuilt from the selected branch on start, switch, branch and tree navigation — abandoned work cannot satisfy a flow. The JSONL log is evidence only: `flow` rows with `event` one of `start`, `reentry`, `facts`, `reject`, `step`, `block`, `stuck`, `brake`, `conflict`, `divergence` (shadow would-be blocks), `done`, `discard`. Flows write no `fired` rows, so mining, outcome scoring, holdout and lifecycle review never see them.

A keyed run's snapshot (§13.5) adds `claim`, the key it belongs to; a resumed run logs `reentry`, a fresh keyed run `start`, both with `reason: "claim <key>"`. A silent step's `step` row has `delivered: false` and `reason: "silent"`.

The durable projection after every successful lifecycle restoration equals a fresh
rebuild from exactly the selected branch with the same files, config and clock:
flow snapshots, session path-key/legacy-hash spends, admitted tool count and ordered
tool lines, and branch pause. One restoration reads `getBranch()` exactly once and
shares that array across reducers. Failed reads retain live safety state and
diagnose the error; they never substitute empty history or a different branch.
Last valid flow snapshot per key wins. `FlowFactSnapshot` is `{v, ts, calls}`;
`FlowRunSnapshot` contains `hash`, `active`, `facts`, `injected?`, `stuck`, and
legacy-optional `gen`, `blocks`, `braked`, `err`, `seq`, `seen`, `pendingJobs`,
`claim?`, `ext?`. Provider extension state is stored under `ext[provider.id]`
with reserved key `ext._reflex` holding `{ released?: boolean; externalOwned?: boolean }`.
For backward compatibility, `restore()` migrates legacy outer `ledgerId`,
`ledgerMarker`, `ledgerHistory`, and `ledgerReleased` fields (on singleton or stacked
snapshots, after `validFlowStack` validation) into `ext.host` and `ext._reflex`
and strips the four legacy outer keys. `host` is a neutral reserved key for host-owned
state; `host` and `_reflex` are not valid provider ids.
`FlowSnapshot = {key, run, stack?}` names the existing wire shape (`stack` is the Director sibling below); unknown additive fields
are retained. Loaded-file reconciliation discards changed/vanished runs, never
refreshes fact timestamps/call baselines, and never counts flowstop audit entries
as brake spends.

Claude Code persists an inactive root tombstone when any journaled frame's flow changes or vanishes. Restoring the old child bytes cannot resurrect that discarded generation or its admissions.

OMP `session_before_compact` captures the branch and durable diagnostic preimage
without resetting transients, injecting, spending, cancelling or replacing the
provider summary; it returns no result even while paused. A cancelled/failed
compaction without a completion event needs no rollback.
`session_compact` reads the selected full journal once, applies the same durable
reducer and discards the preimage, preserving the live turn's transients.
Producer bindings reattach only to unchanged run generations; discarded or
changed-generation bindings drop. The preimage never overwrites a changed branch.
Custom entries and historical tool calls remain in the host journal, so there is
no aggregate checkpoint or transcript rewrite. Summary text is not FACT input;
repeated compaction cannot re-arm an allowance or brake or re-inject a step body.

Director snapshots preserve the existing outer `{key, run}` root envelope and every `run` field: `hash`, `active`, `gen`, `facts`, `injected`, `stuck`, `blocks`, `braked`, `err`, `seq`, `seen` and optional pending jobs. Add only optional sibling `stack`:

```ts
type FlowDisposition = "Pass" | "Continue" | "Yield" | "Push" | "Done" | "Fail";
interface FlowYieldOwner { flow: string; step: string; owner: string; terminal: "wait" | "user" }
interface FlowStackSnapshot {
 version: 1;
 frames: Array<{key: string; run: FlowRunSnapshot; parentStep?: string}>;
 disposition: FlowDisposition;
 yieldOwner?: FlowYieldOwner;
 force?: {flow: string; step: string; stage: "inject" | "block" | "native" | "fail"; attempts: number};
}
interface FlowSnapshot { key: string; run: FlowRunSnapshot; stack?: FlowStackSnapshot }
```

`frames[0]` repeats the exact outer root state; disagreement invalidates the snapshot. A mutation atomically persists frames, return assignments, pending jobs, force and yield state in this one snapshot. Never write standalone child snapshots or join frames from different selected-branch rows. Legacy snapshots restore as singleton roots with counters intact; invalid stacked definitions discard the whole stack visibly. `yieldOwner` exists only for Yield, is shown in `/reflex status`, and clears on Continue, Done, Fail and re-entry.

Optional existing flow-row fields are `disposition`, `stackRoot`, `depth` (root = 1), `child`, `terminal`, `yieldOwner` and `forceStage`; no new row kinds or event values. Use `step` for Push/Continue/Yield, `done` for terminal return, `block` for delivered refusals and existing `stuck`/`brake` for Fail. Preserve old ids and error-hash semantics. `dev.reflex.flowstop` retains root `{key}`. The single flowstuck record retains `{key,event,step,reason,err?}` with root key, responsible leaf step, and additive `stackRoot`, `leaf`, `disposition: "Fail"`, `needs_owner: true`, and frame identity path; event remains stuck/brake.

`FlowRunSnapshot` preserves existing Run fields and optionally adds `pendingJobs: {job,call,writer,binding:FlowCallBinding,overlapped}[]`. `FlowCallBinding` preserves gen/from/shared/step/act/read/fields, optionally source argv/run and, for Director frames, `rootGen`/`frame`. Restore accepts only selected-branch pending entries with matching writer/generation. Foreground turn release does not release acknowledged jobs; pending jobs retain producer occupancy but do not suppress batch instructions. Limits are 32/run and 128/writer; overflow rejects/notifies without eviction or success. Completion atomically snapshots fact changes with pending removal. Re-entry/discard invalidates old jobs. Existing flow rows optionally add `job` and `intake: tool-result|async-result|source`; call remains the admitted original. Source facts use source intake, also carrying job asynchronously. Stable reasons: `previous flow run`, `source command mismatch`, `source run mismatch`, `async payload unsupported`, `async output incomplete`, `async job cancelled`, `pending job cap`.

In a Director stack, pending jobs belong to the frame run that admitted the call and persist in the one atomic root snapshot. A pending binding names its root generation and frame, so a completion applies only while that frame is the current leaf of the same root generation; pop, Fail, re-entry or discard drops the frame's pending jobs and a later completion is inert. The source run marker and `Reflex run:` line name the leaf frame's generation. Pending-job caps count every frame of every stack.

A terminal completion for a suspended frame releases that frame's own pending occupancy and persists the root snapshot, without applying output to the current leaf, mutating its facts, or charging its force budget.

Refusing an old act after a root yields preserves its `Yield` disposition and owner. An async completion that pops a child persists only the owning root snapshot; detached child runs and their remaining jobs are never saved independently.

Rollout is fixture-first and shadow-first: migrate beside the unchanged active pack; review original call/run/source, stale/malformed rejection and zero-fact running returns. Explicitly promote one pack only after fixture replay and a live shadow trace are clean. Real-host advancement exactly once is a deployment acceptance gate, not an offline-fixture inference. No automatic promotion or runtime pin bump.

Forecast lookups are evidence-only inputs to ordinary inject selection; neither forecasts nor judge cache entries are persisted flow state or mutate snapshots/facts.

A `state: shadow` flow uses the same fact validation and step selection but delivers nothing and does not serialize tool execution. When it would block because an exclusive fact-producing call is in flight, it instead logs a `divergence` row with reason `fact-producing call in flight`, the current step and call identity, and the shadow flow key and hash; the call still binds and its facts are taken. This observation never writes `block`, `stuck`, `brake`, `conflict`, `delivered` or stop state. Paused-active flows are not shadow flows and emit no such row.

### 13.9 Host enforcement semantics

Stop-enforcement timing is a host property, not a rule change; packs must be able to state it:

| Host | `on: stop` block/ask/inject, flow stop refusal |
|---|---|
| OMP (TypeScript) | Immediate on every final response: `session_stop` returns the block reason and the turn continues. |
| Vanilla Pi (TypeScript) | Immediate on every final response before settle: `agent_before_settle` returns `{ entries, continue: true }` with the block/inject message. |
| Claude Code | Immediate on every final response of the main agent (`Stop` hook, `decision: "block"` / `additionalContext`), subject to Claude Code's own 8-consecutive-continuation cap and `stop_hook_active` (§14.5); subagent completion is evaluated via `SubagentStop` (`decision: "block"`, `reason` while an active subagent flow or matching `on: stop` guard refuses completion; §14.2, §14.6). |
| Codex CLI | Immediate on every final response (`Stop` hook): blocks exit `2` with the reason on `stderr` (subject to `stop_hook_active`), injects exit `0` with stdout JSON `hookSpecificOutput.additionalContext`. |
| Antigravity | Immediate on every final response (`Stop` hook): blocks, asks, and injects return `{ decision: "continue", reason }` on exit `0` (subject to `stopHookActive`; §17.3). |
| Hermes Agent | Observer-only (`stopTiming: "none"`): `post_llm_call` logs the `Stop` signal and advances turn state, returning nothing (`null`) without refusing or continuing (§17.4). |
| OpenClaw | Observer-only (`stopTiming: "none"`): `agent_end` logs the `Stop` signal and advances turn state, returning `undefined` without refusing or continuing (§18.3). |

OMP exposes before/completion session compaction notifications (§13.8), and vanilla Pi exposes `session_before_compact` / `session_compact`; this is a
host capability, not a turn or a new rule event. Claude Code and Codex CLI transcript compaction
do not imply an OMP-style hook or erase Reflex's independent journal (§14.1).

Native forcing is authorized only by the versioned R5 rulebook's free named-tool capability, never inferred from tool visibility APIs, approval hooks, provider request hooks or call blocking. With unknown capability both hosts still implement the complete inject/block/Fail path. Ship new Director/child pairs in shadow; promotion is explicit per pack after clean synchronous replay and a reviewed live trace. No runtime pin change or automatic promotion. Rollback restores prior files/runtime pin and discards changed-hash stacks, never downgrades a live stack to a parent-only run.

## 14. Claude Code host

`src/claude-code/` (bundle `dist/reflex-cc.js`, run as `node reflex-cc.js hook <Event>`) evaluates the same rule and flow files, scopes, load order, trust and config with the same TypeScript core as OMP, and appends to the same `<home>/log/<project.key>.jsonl`, so mining, outcome scoring, holdout and harness pooling see Claude Code sessions like any other writer. Everything in §1–§13 holds unless this section says otherwise.

Both hosts use the same async matcher-resolution seam, deadline, budget, cache and trace validation. Late completion cannot cross writer/navigation/pause generations; all semantic signal logging is single-append before fires. Landing this feature enables nothing: rollout starts offline against pinned artifacts, then one explicitly opted-in local endpoint with shadow rules; judge-dependent guards require separate opt-in. Runtime pins and active enablement remain explicit later operations. Existing G4 stop-block gates are unchanged.

#### Host rulebook

`data/hosts.json` is the single bundled, version-independent adapter contract, never project-loaded. `src/core/hosts.ts` compiles schemaVersion 1 rules with exact `host`, `range`, `capabilities`, `evidence` keys. Hosts are extensible kebab-case identifiers (`/^[a-z][a-z0-9-]{0,63}$/`, built-in: `omp`, `pi`, `claude-code`, `codex`, `antigravity`, `hermes`, `openclaw`); ranges are `*` or inclusive `min` / exclusive optional `max` numeric M.m.p intervals (safe nonnegative integers, no leading zeros). Evidence states tested ranges or version-independent adapter provenance.

Capabilities are `toolAliases` (exact own-name mapping), `errorFlags` (`omp-is-error` / `claude-code-hook` / `is-error` / `hook-result` / `none`), `stopTiming` (`main-final` / `none`), `promptVeto` (`omp-ingress` / `claude-code-submit` / `input-handled` / `hook-submit` / `hook-exit2` / `none`), `backgroundResults` (`omp-async-message` / `tool-result` / `none`), `nativeToolChoice` (`named` / `none`), `continuationCaps` (separate positive-integer-or-unknown `advisory` and `refusal`), `transcriptUsage` (`omp-branch` / `claude-code-transcript-path` / `session-branch` / `transcript-path` / `none`), `compactionEvents` (`omp-session-events` / `session-events` / `none`), and `flowResultNormalization` (`omp-bash-metadata-v1` / `none`). Every capability also permits `unknown`; missing assignments resolve to unknown, never false or verified absence. The bundled rulebook maps `omp` (full OMP extensions + `omp-bash-metadata-v1`), `pi` (`toolAliases: {}`, `errorFlags: "is-error"`, `stopTiming: "main-final"`, `promptVeto: "input-handled"`, `backgroundResults: "none"`, `compactionEvents: "session-events"`, `flowResultNormalization: "none"`), `claude-code` (`toolAliases` for CC tools, `errorFlags: "claude-code-hook"`, `stopTiming: "main-final"`, `promptVeto: "claude-code-submit"`, `continuationCaps: { advisory: 8, refusal: 8 }`, `transcriptUsage: "claude-code-transcript-path"`, `flowResultNormalization: "none"`), `codex` (`toolAliases` mapping `shell`/`exec_command`→`bash` and `apply_patch`→`edit`, `errorFlags: "hook-result"`, `stopTiming: "main-final"`, `promptVeto: "hook-exit2"`, `flowResultNormalization: "none"`), `antigravity` (`toolAliases` for Antigravity tools, `errorFlags: "hook-result"`, `stopTiming: "main-final"`, `promptVeto: "hook-submit"`, `flowResultNormalization: "none"`), `hermes` (`toolAliases` for Hermes tools, `errorFlags: "hook-result"`, `stopTiming: "none"`, `promptVeto: "none"`, `flowResultNormalization: "none"`), and `openclaw` (`toolAliases` for OpenClaw tools, `errorFlags: "hook-result"`, `stopTiming: "none"`, `promptVeto: "none"`, `flowResultNormalization: "none"`). Native choice remains unknown across all bundled hosts. OMP async payload binding is unverified; no background FACT intake is implied.

`compileHosts(unknown)` rejects unknown keys, invalid values/ranges and ambiguous per-key overlaps with HOST_KEY, HOST_VALUE, HOST_RANGE, HOST_AMBIGUOUS. Equal assignments conflict even if values agree; incomparable overlaps conflict even if masked. Strictly nested intervals override whole values, never merge objects. `resolveHost(book, host, version?)` returns every key. Only exact hosts match. Missing/malformed launcher `REFLEX_HOST_VERSION` matches only `*`; no discovery or coercion. Explicit unknown may override known. No matching assignment stays unknown. Compiler output is immutable normalized data. Host handlers catch bundled compilation failure once, diagnose it, and use all-unknown without a second default table.

Known capabilities alone authorize adapter behavior. Unknown errors retain raw boolean result logging but cannot authorize success-derived FACT/ok mutations. Unknown prompt/stop capabilities do not invent delivery receipts; unknown native choice never invokes a nonexistent host API. Status displays unknown literally. OMP normalization retains metadata, overlap, timeout and exit-status corroboration, only for flow intake. Raw matching/logging is unchanged. Host continuation limits do not reset Reflex brakes.

When OMP prompt capability is unknown, both ingress and dispatch suppress prompt actions. Dispatch retains one raw prompt row, but starts no flow, selects no injection, and spends no allowance.

`scripts/hosts.ts --out dist/hosts.json` emits canonical JSON plus LF, bundled with runtime builds: schemaVersion 1, full lowercase SHA-256 `rulebookHash` of canonical normalized source including evidence, and lexically ordered hosts with `unknownVersion` and disjoint numeric `ranges` covering 0.0.0 upward, including unknown gaps. Adjacent equal profiles coalesce. Keys sort lexically; evidence order is preserved. JSON-only consumers use exact host and interval lookup, validate schema/hash, and never recalculate precedence or turn unknown into false.

### 14.1 Process model and session state

Session diagnostics (§9) include host, optional valid launcher hostVersion, and full lowercase SHA-256 hostRulebook. Capability inventory and unknown semantics are governed by §13.9.

Claude Code runs every hook as a fresh process with the hook JSON on stdin. Per-session state that OMP keeps on its live binding is an append-only journal of OMP-shaped session entries (`{type: "custom", customType, data}`) at `<home>/claude-code/sessions/<id>.jsonl` (the file name is the id itself when it uses only `a-z0-9-_`, is at most 120 characters and is not a Windows reserved device name such as `con` or `com1`; any other id is named `session.<sha256 of the full id>`, so a lossy or reserved id never collides). Every hook replays the journal: `dev.reflex.spent` (`{key, hash}`, §1) and `dev.reflex.flow` / `dev.reflex.flowstop` (§13.8) are the OMP entries; the adapter adds `dev.reflex.cc.*` entries for its cached project resolution (per `cwd`), turn markers, admitted tool calls (`tool_calls` count and the stop `tools` window), spent `once: turn` injects, stop-inject spends, pending asks, in-flight flow call bindings, the work binding (§9 work correlation: `dev.reflex.cc.work`, written only when a prompt changes it) and notices already shown (each `systemMessage` notice appears once per session). A torn line is skipped. Hooks of one session are serialized by `<journal>.lock` (exclusive create): Claude Code runs the hooks of parallel tool calls concurrently. A lock older than 15 s is a crashed hook's and is removed; a lock not acquired within 3 s is skipped (fail open). This lock guards only an append-only journal; it is not `trust.lock`, which is never stolen.

This per-hook replay is independent of transcript/model-context compaction.
Resuming after transcript compaction replays the same Reflex journal; it does not
reset facts, session spends, run brakes or tool counts. Synthetic branch/fork
conformance selects/copies fixture journals, not an undocumented Claude Code hook.

The first writer segment uses the Claude Code `session_id`, or `<session_id>:<agent_id>` for a subagent's hooks; resumed main-agent segments use a fresh writer identity while retaining the host session's journal and spent allowances. A writer's first event writes the §9 `session` row with `host: "claude-code"`, `session` and `root`; `SessionEnd` writes that writer's `end` once. Subagents write neither boundary and get no prompt evaluation — they evaluate tool, result, and `SubagentStop` (`on: stop` guards and active subagent flow completion gates; §14.2, §14.6) plus opt-in `when: sub` and `profiles.json` role-pinned `flows:` in their isolated `<session_id>:<agent_id>` journal, stamping `agent` onto `flow` rows without mutating main-session state. The end row also carries readable journal size/count; journals are never compacted.

**Background host limit (§14.3/14.6):** Claude Code final-result binding is unsupported; upstream completion-hook availability and response discriminator are **[UNVERIFIED]**, so backgroundResults remains unknown. Bash admissions with `run_in_background: true` cannot supply assignments initially. Never synthesize completion from assistant text, TaskOutput or Stop; use the synchronous declared source read.

Journals are swept by age, never at `SessionEnd` (a resumed session reuses its id, and its `once: session` spends must survive): each `SessionStart` deletes `<home>/claude-code/sessions/*.jsonl` and leftover `*.jsonl.lock` files whose mtime is older than `claudeCodeJournalDays` (§10, default 14). The starting session's own journal and lock are never deleted. A swept session that is later resumed starts with no spends, flow runs or tool count.

Project resolution runs `git rev-parse --show-toplevel` and `git remote get-url origin` in the hook's `cwd` once and caches the result in the journal until `cwd` changes. The harness verdict cursor (§7.1) persists in `<home>/claude-code/verdict-cursor.json` (atomic replace), read only when harness rules are loaded.

The writer binding journals its segment start timestamp and transcript cursor. At `SessionEnd`, bounded local `transcript_path` extraction accepts only the current host session's main-agent entries after that cursor, excluding summary/subagent entries and deduplicating split blocks by `message.id` (last completed observation wins). It never replays semantic rows into the live log or rebills inherited transcript history. `elapsed_ms` is the nonnegative safe timestamp difference from persisted start, absent if invalid. Missing, truncated or incomplete transcript coverage leaves affected usage unknown. Anthropic `input_tokens` excludes `cache_read_input_tokens`/`cache_creation_input_tokens`, added once; absent optional cache counters are zero, not absent primary input/output coverage. Captured CC transcripts have no actual price or provider field: price and unqualified model remain absent.

The cursor is bound at the writer's first non-`SessionEnd` event (normally `SessionStart`) from the supplied `transcript_path`. When that path was supplied but its file has not been created yet (Claude Code creates a new session's transcript lazily), there is no inherited history: the binding records an empty prefix and cursor 0, so entries appended later count. A partial final line at binding time is not a cursor, and the path is not bound. At `SessionEnd`, usage is still omitted when the transcript is missing, unreadable, oversized, torn (no terminal newline), shorter than the cursor, or its prefix hash no longer matches. Only a known `transcriptUsage` host capability (§13.9) enables this binding.

### 14.2 Event mapping

Host capability resolution is defined in §13.9; the following maps executable hook payloads, not a second capability table.

| Reflex | Claude Code hook | Delivery |
|---|---|---|
| `on: prompt` inject, flow `start: prompt`, step text | `UserPromptSubmit` | `hookSpecificOutput.additionalContext` |
| `on: prompt` block | `UserPromptSubmit` | `decision: "block"`, `reason` |
| `on: prompt` ask | `UserPromptSubmit` | no confirmation exists: fails closed as OMP without a UI — `decision: "block"`, reason suffixed `(needs confirmation, no UI)`, logged `delivered: false` |
| `on: tool` inject, flow step text | `PreToolUse` | `hookSpecificOutput.additionalContext`, no permission decision (Claude Code's own permissions still apply) |
| `on: tool` block, flow act/overlap block | `PreToolUse` | `permissionDecision: "deny"`, `permissionDecisionReason` |
| `on: tool` ask | `PreToolUse` | `permissionDecision: "ask"` — Claude Code's permission prompt asks the user |
| Flow act block exposed by a tool start competing with an `on: tool` ask | `PreToolUse` | Non-mutating preview; `permissionDecision: "deny"` wins over asking, without starting the flow or executing the tool |
| `on: result` (success) | `PostToolUse` | `hookSpecificOutput.additionalContext` |
| `on: result` (`error: "1"`, `when: failed`) | `PostToolUseFailure` | `hookSpecificOutput.additionalContext`; `text` is the hook's `error` |
| `on: stop` block, flow stop refusal, unresolved stop ask | `Stop` | `decision: "block"`, `reason` |
| `on: stop` inject | `Stop` | `hookSpecificOutput.additionalContext` (non-error continuation) |
| subagent role pin & initial flow step | `SubagentStart` | persists `agent_type` -> `kind` in `<session_id>:<agent_id>.jsonl`, activates profile `flows:`, delivers step text via `hookSpecificOutput.additionalContext` |
| subagent stop / flow completion gate | `SubagentStop` | `decision: "block"`, `reason` while an active subagent flow or matching `on: stop` guard refuses completion |
| OMP `turn_start` | `PostToolBatch` | rearms `once: turn` injects, releases in-flight flow producers, and delivers the flow step current after the batch as `hookSpecificOutput.additionalContext` (§13.6: `PostToolUse` carries no step text) |
| session boundary / `end` row | `SessionStart` / `SessionEnd` | `SessionStart` reports untrusted/invalid files and load caps as `systemMessage` |

For an ask that passes the preview, the tool start remains deferred until a non-refusal result proves consent. If the host reports changed input or flow state at that point and admission fails, `decision: "block"` reports the reason without treating the result as an admitted flow producer; it cannot undo execution.

Block and ask reasons carry the §5.1 provenance suffix. Flow brake/stuck notices and pooled-verdict warnings are returned as `systemMessage`. Prompts that begin with `/` are logged and open a turn but are never evaluated: no block, ask, inject or flow start (the OMP ingress rule; OMP evaluates only the expanded prompt, which Claude Code never shows a hook). Malformed stdin, an unknown event, a missing `session_id`/`cwd` or any internal error produce no output and exit 0; invalid rule files are diagnostics (§7), never a host failure.

Offline Claude Code harvesting and lab readers reuse this same normalization/extraction. An offline caller must explicitly establish a finalized writer segment before appending `end`; arbitrary EOF/torn/live transcripts are not terminal evidence, and no semantic recovery outcome is fabricated to obtain usage.

### 14.3 Tool and result fields

An initial Bash call admitted with `run_in_background: true` is running/unsupported for assignment intake, never a completed success. No unverified response-text discriminator is used to fabricate a final result.

Claude Code tool names use the resolved `toolAliases` in §13.9 and `data/hosts.json`; unlisted names (MCP tools, `Task`, `WebFetch`, `PowerShell`, …) pass through unchanged and inherited object keys never alias. `PowerShell` deliberately keeps its own name: a rule meant for any shell matches `tool~^(bash|powershell)$`, while `command~` rules already see both tools' `tool_input.command`. `command` is `tool_input.command`; `path` is `file_path`, else `path`, else `notebook_path`; `content` is `content`, else `new_string` (Edit), else `new_source` (NotebookEdit). `args` (§9) are the `tool_input` key names. Result `text` for `Bash` is `stdout` then `stderr`, newline-joined; for a `write`/`edit` tool it is the JSON of the response's `filePath` and `type` only (never the written `content`, `originalFile` or patch: that is the model's own edit, not tool output); other tools use a string response as is, else the first string among `output`, `content`, `result`, `stdout`, Read's `file.content`, else the response JSON. Flow fact intake (§13.4) reads Bash `stdout` only, so stderr after a producer's trailing FACT block does not invalidate it. A failed result (`PostToolUseFailure`) gives the flow runtime the hook's `error` as its text — for `Bash`, Claude Code's `Exit code <n>` line followed by the command's output — which `fail:` lines read (§13.4); FACT intake never reads it.

For the unaliased `Task` and `Agent` tools, when none of those keys holds a string, `content` is `tool_input.prompt` if it is a string — the dispatch text, mirroring OMP's `task` mapping (§2).

The `reflex-bind:` parent-bound flow inheritance (§12.1) is OMP-only and never set by the Claude Code host: it has no per-subagent dispatch record (`session_init.task`) or `tool_use_id`-to-`agent_id` correlation to bind a subagent from. Main sessions resolve `kind` from `REFLEX_KIND` (falling back to CLI `--kind`), `env` from `REFLEX_ENV`, and `model` from hook `input.model` (falling back to `REFLEX_MODEL`). Subagent sessions (`agent_id` present) pin `kind` from `input.agent_type` (or the role persisted on `SubagentStart` in `<session_id>:<agent_id>.jsonl`), taking precedence over inherited parent `REFLEX_KIND` / `--kind` (ignoring `"main"` and invalid role IDs), and enforce `profiles.json` (`write` via `outside`, `packs`, and `flows`) identically to OMP; `outside` remains absent when no profile `write` root applies.

### 14.4 Turns and allowances
Host capabilities and unknown semantics are defined in §13.9; these allowances remain Reflex state, separate from host continuation limits.

`UserPromptSubmit` is root dispatch (§9): it resets the stop `tools` window and the stop-inject allowance and releases earlier producers. `PostToolBatch` — fired once after every call of a model response has resolved, before the next model request — is OMP's `turn_start`: `once: turn` injects rearm there, so within a response a turn inject is delivered once, as in OMP. A stop continuation the adapter returns also starts a new turn. `once: session` allowances are spent on delivery and persist across hook processes (path key, §1). Prompt injections count as delivered when the hook returns them; Claude Code exposes no acceptance receipt, so OMP's preparation/retry bridge (§9) does not apply.

An `ask` on `PreToolUse` is logged `delivered: true` (Claude Code presents it). The user's answer is inferred: a `PostToolUse` or `PostToolUseFailure` for that call writes the `override` row (a failure that is an interrupt or carries Claude Code's refusal phrase "user doesn't want to proceed" does not; ordinary error words such as `Permission denied` are not refusals); a call with no result by its `PostToolBatch` was refused, and a later result cannot turn that into consent. Claude Code does not fire `PostToolUseFailure` for permission denials.
The pending approval journal stores the call and reflex identifiers, normalized tool/command/path, and the Bash background marker when present. It never stores write content or a task prompt. An approved result reconstructs the tool fields from its `tool_input`, falling back to the saved command/path when omitted. If the result supplies no content, a `content~` tool-start matcher cannot activate the flow.

### 14.5 Stop

`text` is `last_assistant_message`; `tools` lists every admitted call since the prompt (`bash <command>`, `read <path>`, …, blocked calls included, as in OMP); `session_tools` lists every admitted call of the writer session; `tool_calls` counts the writer session's admitted calls. A stop `inject` continues at most once per turn and never while `stop_hook_active` is true. A stop `ask` has no confirmation: it refuses the stop (OMP without a UI) but never when `stop_hook_active` is true. Stop blocks are bounded by `once: session` (§1); flow stop refusals keep their own `flowStuckAfter` / `maxStopBlocks` brakes (§13.6) regardless of `stop_hook_active`. Resolved host advisory/refusal continuation caps (§13.9) apply independently on top, never resetting those brakes.

### 14.6 Flows

Declared synchronous source rows share the same parser/intake contract and run marker as OMP. Background final-result intake is unsupported; packs must use a fresh synchronous read rather than assistant/TaskOutput/Stop prose.

Subagent sessions run opt-in `when: sub` flows and `profiles.json` role-pinned `flows:` (`start: parent`) in their isolated `<session_id>:<agent_id>` journal (`SubagentStart`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PostToolBatch`, `SubagentStop`), stamping `agent` onto `flow` rows without mutating main-session state; main-only signal-start flows never activate in subagents, and `reflex-bind:` flow inheritance remains OMP-only (§14.3). A `PreToolUse` admission's call binding (§13.6) is persisted with the run's generation and restored by the process that receives the call's result, so in-flight producer serialization, `ok:` lines and FACT intake behave as in one OMP binding; a binding from a run that has since restarted is a previous run's. A flow file that changed or stopped loading discards its active run once (one `discard` row), not once per hook. `conformance/flows.jsonl` replays through the hook entry point with one simulated process per signal (`test/claude-code/conformance.test.ts`; a `turn` signal is `PostToolBatch`, and a `result` that leaves no admitted call in flight is followed by the `PostToolBatch` Claude Code fires there, whose step text counts as that result's).

The same runtime executes synchronous Directors in every fresh hook process. Persist/restore the atomic root snapshot and original stacked call admission under the existing session lock; no separate hook Director engine. Wait/user owner and escalation stage survive process replay and selected-branch restoration. Existing permission/Stop output shapes and batch delivery barriers remain unchanged. Native tool choice is unknown unless the shared rulebook proves named support; do not manufacture a request or completion in assistant prose.

### 14.7 Commands and limits

`reflex-cc trust [dir]` approves every current untrusted project file (including `.reflex/profiles.json`) by hash (OMP `/reflex trust`), `reflex-cc status [dir]` prints the inventory (including untrusted `.reflex/profiles.json`), `reflex-cc pause|resume` toggles `<home>/claude-code/paused`, which pauses every Claude Code session (actions stop, logging continues), `REFLEX_PAUSED` set in a hook process's environment to anything but empty, `0`, `false`, `no` or `off` pauses that process identically, and `reflex-cc settings [script]` prints the `settings.json` hooks block (default script path `<home>/runtime/reflex-cc.js`, where `scripts/install.sh --claude-code` / `install.ps1 -ClaudeCode` copy the bundle; the installers never edit `settings.json`). The unified `reflex` CLI (§16) exposes `init`, `status`, `trust`, `pause`, `resume`, `check`, `report`, `learn`, `review`, `distill`, `global`, and `export` across all seven hosts (`omp`, `pi`, `claude-code`, `codex`, `antigravity`, `hermes`, `openclaw`). The Claude Code hook runtime itself runs no learning; the shared log feeds learning from OMP or the unified CLI.

OMP's branch-local pause entries (§1) neither write this global file nor override
`REFLEX_PAUSED`. Claude Code branch replay cannot clear a global/environment pause.

## 15. Skill-to-Flow Compiler (D1 Phase 2)

The offline Skill-to-Flow compiler (`reflex compile <SKILL.md>` per §16, backed by `src/compile/` and `scripts/compile-skill.ts` / `pnpm compile:skill`) transforms a Markdown `SKILL.md` into checked pack artifacts, a thin pointer `SKILL.md`, `ir.json`, and `compile-report.json` (`SkillCompileReport`). Compilation is deterministic by default (`--deterministic`, or whenever neither `--ir` nor `--model` is passed) and also accepts `--ir <file>` or optional `claude -p --model <m>`.

### 15.1 Provenance, default state, and encoding

- Source `sha256` is computed over the exact raw file bytes (`Buffer`), preserving CRLF identity. Body segmentation strips an optional UTF-8 BOM (`\uFEFF`) and normalizes `\r\n` to `\n` while preserving 1-based source line numbers excluding frontmatter.
- Every emitted `.md` artifact (flow files, sibling rules, and the thin pointer `SKILL.md`) carries the §1 compiled provenance footer as its final non-blank line, including `body-tokens=<N>` (`N >= 1`):
  `<!-- reflex: compiled skill=<safeName> sha256=<64hex> body-tokens=<N> -->`
- Default output state is `state: shadow`. Emitted pack files never default to `state: active`; `--state active` must be requested explicitly.

### 15.2 Thin pointer `SKILL.md` contract

- D1 emits a thin pointer `SKILL.md` preserving the source skill's `name:` and `description:` frontmatter, a one-line pointer to the compiled pack identity/state, a concise residual knowledge summary within the pointer character budget (default `1200` chars, configurable via `pointer-budget`), and the compiled provenance footer.
- Both the pack files and the thin pointer `SKILL.md` must pass `machinePathProblem`, `scrub(content) === content`, and `cc-skill-lint` (`lintText`). Skill lint rejects Node test watch flags without starting a watcher and bounds reporter probes with a timeout.

### 15.3 Optional declarative directives and lowering

Skills may include optional HTML-comment directives outside fenced code blocks and ordinary HTML comments (`key: value` or `key=value`; unknown keys, duplicate keys, duplicate profile blocks, unclosed directives, or invalid values fail closed). Nested ordinary comments are ignored without renumbering source citations.

- `<!-- reflex:profile ... -->` — `posture` (`advisory` | `shadow-guided` | `strict`), `fact` (`ok-fail` | `source`), `freshness` (`reentry` | `ttl`), `ttl` (`<n><s|m|h|t>`), `subagent` (`none` | `inherit` | `verify-rail` | `read-only`), `director` (`true` | `false`), `bricks` (comma-separated brick kinds), `triggers` (1–6 lowercase phrases), `scope` (`project` | `user` | `pack`), `pointer-budget` (integer chars).
- `<!-- reflex:step ... -->` — declares an observable workflow step (`name`, `command`/`tool`/`path`, `success`, `fail`, `requires`, `idempotent`, `may-fail`, `red-green`, `read-only`, `body`).
- `<!-- reflex:guard ... -->` — declares a `block`/`ask` guard (`command`/`tool`/`path`, `unless`, `when`, `action`, `body`). When `command`, `tool`, and `path` are all supplied, all three must match.
- `<!-- reflex:rule ... -->` — declares an explicit rule (`on`, `match`, `do`, `when`, `once`, `body`).
- `<!-- reflex:ignore -->` — excludes the immediately following non-blank line (or fenced code block if that line opens a fence) from automatic command/conditional extraction. Ignored prose and uncompiled prose prohibitions remain required residual guidance in the deterministic thin pointer; admission fails if that guidance cannot be included safely within budget.

Lowering semantics:
- Deterministic lowering interleaves explicit and inferred steps in source order. Numbered conditional commands without an explicit directive stay in residual guidance and are reported as inline conditional risks rather than mandatory steps.
- **Zero-step or `advisory` posture**: emits no empty flow; emits `on: prompt` `do: inject` guidance rules (plus `result`/`rule` injects) and the thin pointer `SKILL.md`. Advisory rejects explicit steps, guards, non-inject rule directives, and supplied IR steps or blocks instead of silently discarding them.
- **`shadow-guided` / `strict` posture**: emits a flow (or a `start: parent` child + root `run:` Director at `FLOW_DEPTH_CAP = 2` when `director: true`) with `ok:` transitions, optional `fail:` -> `ok:` red-green transitions, `ttl:` + `recap:` when `freshness: ttl`, `read:` + `source:` + `sets:` when `fact: source`, comma-AND `FlowMatcher` when `tool` combines with `command`/`path`, and `when: flow:<scope>/<id>[#<step>]` scoping on `block`/`ask` guards (`strict` also adds step-scoped anti-bypass guards).
- **`subagent` policy**: `inherit` emits a `tool~^(?:task|Task|agent|Agent)$` dispatch inject carrying `reflex-bind: flow=<scope>/<id>` (or `<scope>/<id>-child` when `director: true`, omitted when no flow is emitted); `verify-rail` additionally emits a `when: sub` companion subagent flow. `read-only` inherits no flow: dispatch guidance is `reflex-bind: write=none`, and a `when: sub` guard blocks mutation tools and all Bash calls, leaving read tools available.

### 15.4 Gate, `compile-report.json`, two-pass shadow safety, and `g2-readiness`

- Admission (`gate`) verifies verbatim `cites` anti-invention (`VERB_COMMANDS` allowed for named verbs), `body.length <= 400` on every flow step, `done`, `blocks`, and `moments`, `machinePathProblem` and `scrub` cleanliness on all pack files and thin pointer `SKILL.md`, `lintText` reporter/Node-22 checks, `parseReflex` / `inspectFlow` / `checkFlowInventory`, `when: flow:` target existence, and `state === "shadow"` when shadow mode is active.
- Model output is projected onto the closed IR schema before lowering. Hand-authored IR extensions must cite their matcher literals; explicit IR rules must match the source `reflex:rule` at the cited line. A narrowing `when: flow:` scope generated from the same IR's flow and step identities need not be quoted in the source, but must still resolve in the emitted inventory.
- `compile-report.json` retains `coverage: { lines, cited, residual }` while recording `mode`, `profile`, `sourceLines`, `diagnostics` (`SkillUpgradeDiagnostics`: `coveragePct`, `lineCoveragePct`, `observableStepCount`, `totalStepCount`, `unobservableSteps`, `inlineConditionalRisks`, `residualRatio`, `originalTokensEst`, `pointerTokensEst`, `tokenSavingsEstPct`, `directivesHonored`, `recommendations`), `shadowSafety`, and `thinPointer`.
- An admitted recompile removes obsolete root-level Markdown artifacts whose compiled provenance names the same skill. Other files are not cleaned up. A refused compile leaves prior output intact; its diagnostics remain available on stdout (`--json` for the full report).
- **Two-pass shadow safety (`scripts/compile/shadow-safety.ts`)**: Pass 1 checks the as-emitted shadow pack for zero interference (no active flow leakage, blocks, asks, or injections); Pass 2 checks an in-memory active copy against synthesized trajectories and optional `--replay <trace>` files. Pass 2 checks flow completion and false blocks/divergences, and reports `replayFlowActivationCount` and `replayRuleFireCount` from supplied traces. Supplied traces must activate an emitted flow if the pack has flows, or fire an emitted rule if it has only rules. These tests provide replay evidence, not proof of live-model efficacy or a substitute for a shadow week.
- **`g2-readiness` (`scripts/compile/g2-readiness.ts`)**: `schema: 1` remains unchanged (`one-flow-required`, `rule-not-inject`, isolated `inspectFlow`). `schema: 2` supports multi-flow `checkFlowInventory` (`flowCount >= 1`), `body-tokens>=1` provenance on emitted artifacts, `do: inject | block | ask` shadow rules, all-scope `when: flow:<scope>/<id>[#<step>]` validation (`flow-ref-missing`), and optional `kind: "pointer"` thin-pointer verification within budget (`pointerBudgetChars`, default `1200`).

## 16. Unified CLI (`reflex`)

The unified `reflex` CLI (`dist/reflex-cli.js`, published via `package.json` `bin: { "reflex": "./dist/reflex-cli.js" }`) is zero-dependency (Node builtins only, compatible with Node >=22 and Bun >=1.3) and contains zero `@oh-my-pi/*` or `src/omp/` imports.

### 16.1 Output envelope, global flags, and exit codes

- **`--json`**: Emits a single structured JSON envelope on stdout:
  - Success: `{ "ok": true, ... }`
  - Failure: `{ "ok": false, "exitCode": 1 | 2, "errors": [{ "code": "<CODE>", "file?": "<path>", "line?": <n>, "message": "<text>", "hint?": "<text>" }] }`
- **Global flags**: `--json`, `-h` / `--help` (root, group, or per-command help, also supporting `--json`), and `-V` / `--version` / `version`.
- **Non-interactive safety**: Mutating commands (`init`, `trust`, `pause`, `resume`, `learn`, `review`, `global`, `compile`, `tune`, `add`, `pack remove`) support `--dry-run` (zero filesystem writes) and `--yes` / `-y` (never blocking on TTY prompts when non-interactive).
- **Exit codes**:
  - `0` — Success.
  - `1` — Validation, check, verification, or runtime failure.
  - `2` — CLI usage or argument error (unknown flag, missing value, invalid choice, conflicting flags).

### 16.2 Host setup (`init`) and seven-host parity commands

- **`reflex init [--host auto|claude-code|codex|pi|omp|antigravity|hermes|openclaw] [--dry-run] [--yes] [--uninstall] [--plugin] [--local] [--dir <path>] [--json]`**: Resolves host descriptors centrally from `HOST_REGISTRY` (`src/hosts/registry.ts`, §17.1), auto-detects installed host directories (or project-local dirs when `--local` is supported), and installs or uninstalls hooks, extensions, or plugin bundles idempotently:
  - `claude-code`: `~/.claude/settings.json` (or `--local` `.claude/settings.json`) backup-protected merge via `dist/reflex-cc.js` (`--plugin` unsupported).
  - `codex`: `~/.codex/hooks.json` (or `--local` `.codex/hooks.json`, or `--plugin --dir <out>` emitting `.codex-plugin/plugin.json` + `hooks.json`) via `dist/reflex-hook.js --host codex`.
  - `pi`: `~/.pi/agent/extensions/reflex.js` (`dist/reflex-pi.js` + `reflex-hosts.json`; `--local` and `--plugin` unsupported).
  - `omp`: `~/.omp/agent/extensions/reflex.js` (`dist/reflex.js` + `reflex-hosts.json`; `--local` and `--plugin` unsupported).
  - `antigravity`: `~/.gemini/config/plugins/reflex/` (or `--local` `.agents/plugins/reflex/`, or `--plugin --dir <out>` emitting standalone `plugin.json` + `hooks.json` + `skills/reflex/SKILL.md`) via `dist/reflex-hook.js --host antigravity` (§17.3).
  - `hermes`: `~/.hermes/plugins/reflex/` (or `--local` `.hermes/plugins/reflex/`, or `--plugin --dir <out>` emitting standalone `plugin.yaml` + `__init__.py`) via `dist/reflex-hook.js --host hermes` (§17.4).
  - `openclaw`: `~/.openclaw/extensions/reflex/` (or `--plugin --dir <out>` emitting standalone `openclaw.plugin.json` + `package.json` + `reflex-openclaw.js` + `chunk-*.js` + `hosts.json`; `--local` unsupported) (§18).
  - Invalid flag combinations (`--plugin --uninstall`, `--plugin` on `claude-code`/`pi`/`omp`, `--local` on `pi`/`omp`/`openclaw`) exit `2`; symlinked targets (`SYMLINK_REFUSED`), malformed existing JSON/manifests (`MALFORMED_JSON`), or missing `dist/` bundles (`MISSING_DIST_BUNDLE`) fail closed with exit `1` before mutating disk.
- **Parity commands** (uniform across `omp`, `pi`, `claude-code`, `codex`, `antigravity`, `hermes`, and `openclaw`):
  - `reflex status [dir]` — loaded rules/flows, host capabilities, trust summary, pause flags, and active hook sessions across all hook/plugin hosts.
  - `reflex trust [dir]` — approves untrusted project `.md` rules, flows, and `.reflex/profiles.json` hashes in `<home>/trust.json`.
  - `reflex pause` / `reflex resume [--host all|auto|claude-code|codex|antigravity|hermes|openclaw]` — toggles global hook pause flags (`pausedKey` / `stateDir`).
  - `reflex check [path...]` — validates rules, flows (`E1`–`E7` via `checkFlowInventory`), `pack.json` manifests/dependencies, and `profiles.json`.
  - `reflex report [dir]` — summarizes logged blocks, overrides, followups, and flow runs (`--since`, `--followup`).
  - `reflex learn [dir]`, `reflex review [dir]`, `reflex distill [harness|dir]`, `reflex global [dir]`, `reflex export --day YYYY-MM-DD (--out <file> | --out-dir <dir>)` — offline learning, proposal review, harness distillation, cross-project promotion, and canonical `evidence-v1` export (`schemas/evidence-v1.schema.json`, whose `properties.runtime.enum` lists all 7 `KNOWN_HOSTS`).

### 16.3 Viral wedge (`compile`, `tune`, `flow graph`, `trace`)

- **`reflex compile <SKILL.md> [--out <dir>] [--deterministic] [--ir <file>] [--state shadow|active] [--replay <trace.jsonl>] [--pointer-budget <n>] [--dry-run] [--json]`**: Non-interactive by default (no `--yes` flag; supports `--dry-run`) deterministic D1 Skill-to-Flow compiler (§15) backed by `src/compile/`, defaulting to `state: shadow`.
- **`reflex tune [--out <dir>] [--rounds <n>] [--offline] [--no-benchmark] [--flow <path> --runs <dir>] [--sessions <dir>] [--state shadow|active] [--dry-run] [--yes] [--json]`**: Offline recursive tuner (`src/tune/`) with train/holdout regression guard and zero-interference checks.
- **`reflex flow graph <flow.md> [--scope project|user|pack] [--format stateDiagram-v2|stateDiagram|flowchart] [--home <dir>] [--json]`**: Runs static `E1`–`E7` verification (`src/core/graph.ts`) across the target flow and ambient `run:` inventory, emitting a Mermaid diagram (`--format stateDiagram` normalizes to `stateDiagram-v2`).
- **`reflex trace --event <prompt|tool|result|stop> [options] | --trace <file.jsonl> [options]`**: Simulates a signal or replays a JSONL transcript across host dialects (`--host auto|claude-code|codex|pi|omp|antigravity|hermes|openclaw`), resolving host-specific `toolAliases` and `ToolInputOptions` from `HOST_REGISTRY` and reporting fired rules, all skip reasons (`untrusted`, `when`, `unless`, `shadow`, `holdout`, `once`, `profile`, `paused`, `forecast`, `llm-offline`, `precedence`, `budget`), and flow state transitions.

### 16.4 Shareable pack registry (`add`, `pack`)

- **`reflex add <source> [--sha <sha>] [--ref <ref>] [--home <dir>] [--dry-run] [--yes] [--json]`**
- **`reflex pack list [--home <dir>] [--json]`**
- **`reflex pack verify [name...] [--home <dir>] [--json]`**
- **`reflex pack remove <name...> [--home <dir>] [--dry-run] [--yes] [--json]`**

All pack registry semantics (supported sources, transactional staging, mandatory `state: shadow` quarantine for third-party packs, `<home>/registry.json` provenance, and non-clobbering verification/removal) are governed by §7.2.

## 17. Platform Seam, Multi-Host Hook Runner & CLI-Plugin Hosts (Codex, Antigravity, Hermes)

### 17.1 Deep-module platform seam and central host registry

Host-neutral lifecycle evaluation, session-journal state, safe config-file mutations, and host metadata live behind shared internal seams with zero external dependencies:

- **`src/hooks/constants.ts`**: Defines the 8 internal `HOOK_EVENTS` (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PostToolBatch`, `Stop`, `SessionEnd`), the 9-value `EngineHookEvent` (adding `PostInvocation` for turn/prompt flush boundaries), and `resolveOsHome(env)` / `reflexHome(env)` (resolving `USERPROFILE`/`HOME` from `env` before `os.homedir()` so Bun on POSIX honors redirected `HOME` in tests and sandboxes).
- **`src/hooks/journal.ts`**: Append-only per-session journal under `<home>/<stateDir>/sessions/<id>.jsonl` with synchronous `withLock` (for CLI subprocess hooks) and non-blocking `withAsyncLock` (per-path promise queue + backoff for in-process concurrent hosts such as OpenClaw). Adds `deferInject`, `deferFlush`, and `readDeferredInjects` scoped since the latest `deferFlush`, `end`, or `start` entry (`sinceType`).
- **`src/hooks/config-fs.ts`**: Symlink-refusing (`SYMLINK_REFUSED`), BOM/CRLF/indent-preserving JSON/text inspection, unified diff formatting, raw backup creation, and atomic file replacement shared by `src/antigravity/settings.ts`, `src/hermes/settings.ts`, `src/openclaw/settings.ts`, and `src/cli/init.ts`.
- **`src/hooks/engine.ts`**: `HookDialect` normalizes host differences without duplicating rule/flow/evidence/journal logic:
  - `events`, `mapEvent?`, `parseInput?` (defaults to snake_case; custom mappers project host shapes onto canonical normalized fields), `isResultError?`, `isToolRefusal?`, `omitsToolStdout?` (signals omitted `PostToolUse` stdout as `ctx.stdout === undefined` to `HostProvider` hooks, §12.2), `toolInputOptions`.
  - Capability gates: `canVetoPrompt`, `canInjectPrompt?` (decoupled from `canVetoPrompt` for inject-only hosts), `canParseErrors`, `canEnforceStop`, `supportsToolAsk`, `supportsPostToolBatch`, `deferToolInject?`, `noticesOnPromptOnly?`.
  - Dual execution entry points: `runHookEngine(dialect, event, rawStdin, opts)` for JSON-stdin subprocess hooks and `runHookInput(dialect, event, rawInput, opts)` for in-process parsed payloads; both accept `HookOptions.providers` and `HookOptions.providerTimeoutMs` (§12.2).
  - When `deferToolInject: true`, `PreToolUse`, `PostToolUse`, and `PostToolUseFailure` injects and flow `stepText` append to the session journal via `deferInject` and flush once on `PostInvocation` or the next `UserPromptSubmit`, marked by `deferFlush`. When `noticesOnPromptOnly: true`, `SessionStart` leaves load/cap/untrusted/invalid notices buffered until the next prompt hook.
- **`src/hosts/registry.ts`**: `HOST_REGISTRY: Record<KnownHostName, HostDescriptor>` is the single source of truth for host detection (`detect`), installation/uninstallation (`install`/`uninstall`), `stateDir`, `journalPrefix`, `pausedKey`, `supportsLocal`, `supportsPlugin`, `hasGlobalPause`, and `toolInputOptions` consumed by `reflex init`, `reflex status`, `reflex pause`/`resume`, `reflex trace`, and `scripts/build.ts`.

### 17.2 Multi-host hook runner (`dist/reflex-hook.js`)

`src/hooks/cli.ts` builds to `dist/reflex-hook.js` (sharing `chunk-*.js` with `dist/reflex-cli.js` and `dist/reflex-cc.js`) and consolidates subprocess hook execution and per-host maintenance under `--host <codex|antigravity|hermes>` (defaulting to `codex`):

- `reflex-hook [--host <host>] [--home <dir>] [--kind <role>] [--provider <abs-path>]... [hook] <Event>` — reads hook JSON from stdin, resolves optional `--home` (overriding `REFLEX_HOME`) and `--kind` (default role when `REFLEX_KIND` is unset), loads any home-trusted `HostProvider` modules (`--provider` and `<REFLEX_HOME>/config.json` `providerModules`, §12.2), calls `runHookEngine`, writes optional JSON `stdout` / `stderr`, and exits `0` or `2` (never crashes on malformed stdin or internal error). `reflex-cc` accepts the same `--home`, `--kind`, and `--provider` flags before `hook <Event>` or maintenance subcommands.
- `reflex-hook [--host <host>] status [dir]` — inspects rules, trust, resolved host capabilities, and active session flows.
- `reflex-hook [--host <host>] trust [dir]` — approves untrusted `.reflex/` files in `<home>/trust.json`.
- `reflex-hook [--host <host>] pause | resume` — toggles `<home>/<stateDir>/paused` and rotates `judge-epoch`.
- `reflex-hook [--host <host>] hooks-json [script-path]` (`settings` alias) and `plugin-json` — emit `hooks.json` / `plugin.json` for `codex` and `antigravity`; exit `2` for `--host hermes` (which uses `plugin.yaml` + `__init__.py`).

### 17.3 Antigravity plugin (`src/antigravity/`)

- **Adapter & wire events (`src/antigravity/adapter.ts`)**: Invoked via `node <home>/runtime/reflex-hook.js --host antigravity hook <Event>`.

| Antigravity event | Engine event | Stdin normalization | Output / delivery |
|---|---|---|---|
| `SessionStart` | `SessionStart` | `conversationId` -> `session_id`, `workspacePaths[0]` -> `cwd`, `agent.kind === "sub"` -> `agent_id` | `{ injectSteps: [{ systemMessage: { systemMessage } }] }` when notices exist |
| `PreInvocation` | `UserPromptSubmit` | `lastUserInput` -> `prompt` | Block/ask: `{ injectSteps: [{ errorMessage: { userMessage } }], terminationBehavior: "terminate" }`; inject + deferred flush + notices: `{ injectSteps: [..., { ephemeralMessage }] }` |
| `PreToolUse` | `PreToolUse` | `toolCall.name`, `toolCall.args`, `stepIdx` | Block: `{ decision: "deny", reason }`; Ask: `{ decision: "ask", reason }`; injects defer to journal |
| `PostToolUse` | `PostToolUse` | `toolCall`, `rejected`, `error` (`tool_response: {}` — stdout omitted) | Observer-only `{ exitCode: 0 }` (never consumes notices); injects defer to journal |
| `PostInvocation` | `PostInvocation` | `conversationId`, `workspacePaths[0]` | Flushes deferred tool/flow injects + unseen notices via `{ injectSteps }` |
| `Stop` | `Stop` | `lastAssistantMessage`, `continuationActive` / `stopHookActive` | Block/ask/inject: `{ decision: "continue", reason }` |

- **Canonical tool aliases (`data/hosts.json` & `ANTIGRAVITY_TOOL_INPUT_OPTIONS`)**: `run_command`->`bash`, `view_file`->`read`, `read_file`->`read`, `write_to_file`->`write`, `write_file`->`write`, `replace_file_content`->`edit`, `multi_replace_file_content`->`edit`, `edit_file`->`edit`, `list_dir`->`read`, `find_by_name`->`find`, `grep_search`->`grep`, `invoke_subagent`->`task`. Command keys: `command`, `CommandLine`; path keys: `file_path`, `path`, `Path`, `TargetFile`, `AbsolutePath`, `DirectoryPath`, `SearchDirectory`, `SearchPath`; content keys: `content`, `new_string`, `Content`, `Replacement`, `CodeContent`, `ReplacementContent`, `Prompt`; dispatch tools: `invoke_subagent`, `Task`, `Agent`. Common protojson `modelName` (fallback `model`) and `toolCall.id` (fallback when `stepIdx` is absent) are normalized alongside `continuationActive` / `stopHookActive`.
- **Bundle & install paths (`src/antigravity/settings.ts`)**: Generates `plugin.json` (`$schema: "https://antigravity.google/schemas/v1/plugin.json"`, `name: "reflex"`, `displayName: "Reflex"`, `version: "0.3.0"`), root `hooks.json` (`{ "reflex": { SessionStart, PreInvocation, PreToolUse, PostToolUse, PostInvocation, Stop } }`, with `{ matcher: "*", hooks: [...] }` on `PreToolUse`/`PostToolUse`), and optional `skills/reflex/SKILL.md`.
  - Global: `~/.gemini/config/plugins/reflex/` (honoring `ANTIGRAVITY_CONFIG_DIR`, `GEMINI_CONFIG`, `GEMINI_CONFIG_DIR`, then `resolveOsHome(env)`).
  - Local (`--local`): `<dir>/.agents/plugins/reflex/`.
  - Standalone (`--plugin --dir <out>`): `<out>/plugin.json`, `<out>/hooks.json`, `<out>/skills/reflex/SKILL.md` (with `reflex-hook.js` installed to `<REFLEX_HOME>/runtime/reflex-hook.js`).
- **Honest capability limits**: `PostToolUse` omits tool stdout (`tool_response: {}`), so `on: result` stdout matchers, `FACT` blocks, and `ok:` stdout-text conditions do not receive command output (only `error`/`rejected` failure flags are observable via `isResultError`/`isToolRefusal`); `antigravityDialect.omitsToolStdout = true` surfaces this explicitly to `HostProvider` hooks as `ctx.stdout === undefined` so external-state providers can query out-of-band state instead of parsing stdout (§12.2); `PreToolUse`/`PostToolUse` injects defer to `PostInvocation` or next `PreInvocation`; `supportsPostToolBatch: false`; `nativeToolChoice: "unknown"`.

### 17.4 Hermes Agent plugin (`src/hermes/`)

- **Adapter & thin Python bridge (`src/hermes/adapter.ts`, `src/hermes/settings.ts`)**: Generates a Manifest v2 `plugin.yaml` (`manifest_version: 2`, `kind: standalone`, `provides_hooks` listing the 6 events) and a ~100-LOC stdlib-only Python `__init__.py` bridge (`json`, `os`, `shutil`, `subprocess` only; zero Reflex parsing or evaluation in Python) that shells out to `node <REFLEX_HOME>/runtime/reflex-hook.js --host hermes hook <Event>` with `REFLEX_NODE`/`REFLEX_HOOK_SCRIPT` env overrides and fails open (`None`, never raises) if `node` or `reflex-hook.js` is absent, times out, or emits invalid JSON.

| Hermes event | Engine event | Input normalization | Output / delivery |
|---|---|---|---|
| `on_session_start` | `SessionStart` | `session_id`, `cwd`, `agent_id` / `parent_session_id`, `model` | Observer-only (`None`); notices deferred to `pre_llm_call` (`noticesOnPromptOnly: true`) |
| `pre_llm_call` | `UserPromptSubmit` | `user_message` / `prompt` -> `prompt` | Inject + deferred tool/flow injects + unseen notices -> `{ context }` |
| `pre_tool_call` | `PreToolUse` | `tool_name`, `args` -> `tool_input`, `tool_call_id` -> `tool_use_id` | Block or fail-closed Ask -> `{ action: "block", message }`; injects defer to journal |
| `post_tool_call` | `PostToolUse` | `tool_name`, `args`, `result`, `status`, `error_type`, `error_message`, `error` | Observer-only (`None`, never consumes notices); injects defer to journal |
| `post_llm_call` | `Stop` | `assistant_response` / `response` / `assistant_message` / `last_assistant_message` / `text` | Observer-only (`stopTiming: "none"`, returns `None`) |
| `on_session_end` | `SessionEnd` | `session_id`, `cwd` | Observer-only (`None`), writes `end` log row |

- **Canonical tool aliases (`data/hosts.json` & `HERMES_TOOL_INPUT_OPTIONS`)**: `terminal`->`bash`, `read_file`->`read`, `write_file`->`write`, `patch`->`edit`, `search_files`->`grep`, `delegate_task`->`task`. Command keys: `command`, `cmd`; path keys: `file_path`, `path`, `target`; content keys: `content`, `patch`, `new_string`; dispatch tools: `delegate_task`, `Task`, `Agent`.
- **Install paths**:
  - Global: `~/.hermes/plugins/reflex/` (honoring `HERMES_HOME`, then `resolveOsHome(env)`).
  - Local (`--local`): `<dir>/.hermes/plugins/reflex/`.
  - Standalone (`--plugin --dir <out>`): `<out>/plugin.yaml` and `<out>/__init__.py` (plus `<REFLEX_HOME>/runtime/reflex-hook.js`).
- **Honest capability limits**: `promptVeto: "none"` (`pre_llm_call` is inject-only; `on: prompt` blocks/asks do not abort LLM calls); `supportsToolAsk: false` (`do: ask` on tools fails closed to `{ action: "block", message }` with `(needs confirmation, no UI)` and logs `delivered: false`); `stopTiming: "none"` (`post_llm_call` is observer-only and cannot block completion); `post_tool_call` is observer-only and cannot inject immediately (tool/flow injects defer to `pre_llm_call`).
- **Host enablement (Hermes 0.19.0+)**: User plugins are opt-in by default; enable Reflex via `hermes plugins enable reflex` (or list `reflex` under `plugins.enabled` in `~/.hermes/config.yaml`).

## 18. OpenClaw In-Process Plugin & Cross-Host Capability Matrix

### 18.1 Architecture and standalone extension bundle (`src/openclaw/`, `dist/reflex-openclaw.js`)

OpenClaw plugins run in-process inside the OpenClaw Gateway/Node runtime. `src/openclaw/index.ts` builds via `scripts/build.ts` (`SPLIT_TARGETS`) into a zero-dependency Node ESM bundle (`dist/reflex-openclaw.js` sharing `chunk-*.js` and `hosts.json`) exporting `{ id: "reflex", name: "Reflex", register(api) }`, `register`, `runOpenClawHook`, and installer helpers:

- Each `api.on(hookName, async (event, ctx) => ...)` invocation merges `(event, ctx)` per call with zero shared mutable per-session state in module scope and executes `runHookInput(openclawDialect, hookName, payload)` directly in-process.
- Concurrent sessions sharing one OpenClaw process are isolated by `sessionKey` (resolved from `ctx.sessionKey ?? ctx.sessionId ?? event.sessionKey ?? event.sessionId`) and serialized per journal path using `withAsyncLock` (`src/hooks/journal.ts`) without blocking the Node event loop.
- `agent_id` is populated **only** when an explicit subagent marker is present (`parentSessionKey`, `parent_session_id`, or `isSubagent === true` / `subagent === true`); a main session's `ctx.agentId` (such as `"main"`) never triggers subagent isolation.

### 18.2 Wire mapping and input normalization (`src/openclaw/adapter.ts`)

| OpenClaw event | Engine event | Normalized fields | Return value from `api.on(...)` |
|---|---|---|---|
| `session_start` | `SessionStart` | `sessionKey` -> `session_id`, `workspaceDir` -> `cwd`, explicit subagent markers -> `agent_id` | `undefined` (observer-only; notices buffered) |
| `before_prompt_build` | `UserPromptSubmit` | `prompt` / `userMessage` / last user message in `messages` | `{ prependContext }` with unseen notices + prompt inject + deferred tool/flow injects, else `undefined` |
| `before_tool_call` | `PreToolUse` | `toolName`, `params` -> `tool_input`, `toolCallId` -> `tool_use_id` | `{ block: true, blockReason }` on block or fail-closed ask; else `undefined` (injects defer to journal) |
| `after_tool_call` | `PostToolUse` | `toolName`, `params`, `toolCallId`, `result`, `error` (`isResultError` if `error` truthy) | `undefined` (observer-only, never consumes notices; injects defer to journal) |
| `agent_end` | `Stop` | `lastAssistantMessage` / last assistant message in `messages` | `undefined` (`stopTiming: "none"`, observer-only) |
| `session_end` | `SessionEnd` | `sessionKey`, `workspaceDir` | `undefined`, writes `end` log row |

- **Canonical tool aliases (`data/hosts.json` & `OPENCLAW_TOOL_INPUT_OPTIONS`)**: `exec`->`bash`, `read`->`read`, `write`->`write`, `edit`->`edit`, `apply_patch`->`edit`, `grep`->`grep`, `find`->`find`, `glob`->`find`. Command keys: `command`, `cmd`; path keys: `file_path`, `path`, `notebook_path`; content keys: `content`, `new_string`, `newText`, `patch`, `new_source`; dispatch tools: `sessions_spawn`, `Task`, `Agent`.

### 18.3 Packaging, install paths & honest capability limits (`src/openclaw/settings.ts`)

- **Package layout**: `openclaw.plugin.json` (`id: "reflex"`, `version: "0.3.0"`, `configSchema` with optional `home` string), `package.json` (`name: "reflex-openclaw"`, `"type": "module"`, `"openclaw": { "extensions": ["./reflex-openclaw.js"] }`), and self-contained `reflex-openclaw.js` + `chunk-*.js` + `hosts.json` copied from `dist/` (with `assertSafeDir`/`assertSafeFile` symlink checks and stale-chunk pruning).
- **Install paths**:
  - Global: `~/.openclaw/extensions/reflex/` (honoring `OPENCLAW_STATE_DIR` directly, then `<OPENCLAW_HOME>/.openclaw`, then `<resolveOsHome(env)>/.openclaw`).
  - Standalone (`--plugin --dir <out>`): writes the self-contained package directly to `<out>/`.
  - Project-local (`--local`) is unsupported (`reflex init --host openclaw --local` exits `2`).
- **Honest capability limits**: `promptVeto: "none"` (`before_prompt_build` supports `{ prependContext }` injection only); `supportsToolAsk: false` (no verified OpenClaw approval-UI contract in repo/SDK, so `do: ask` on `before_tool_call` fails closed to `{ block: true, blockReason }` with `(needs confirmation, no UI)` and logs `delivered: false`); `stopTiming: "none"` (`agent_end` is observer-only and cannot block completion); `after_tool_call` is observer-only and cannot inject immediately (tool/flow injects defer via journal and flush on `before_prompt_build`); `nativeToolChoice: "unknown"`.
- **Host hook grants (OpenClaw 2026.11.13+)**: `before_tool_call` and `after_tool_call` fire out of the box; prompt injection (`before_prompt_build`) and assistant-text observation (`agent_end`) require `plugins.entries.reflex.hooks.allowPromptModification: true` and `allowConversationAccess: true` in OpenClaw config.

### 18.4 Seven-host capability matrix & contract sync

| Host (`KNOWN_HOSTS`) | Mechanism & bundle | Install paths (`--local` / `--plugin`) | Tool `ask` | Prompt veto / inject | Tool result text | Stop enforcement |
|---|---|---|---|---|---|---|
| `omp` | In-process TS (`dist/reflex.js`) | `~/.omp/agent/extensions/` (`--local`: no, `--plugin`: no) | Interactive UI | Veto + inject (`omp-ingress`) | Full (`omp-bash-metadata-v1`) | Immediate (`main-final`) |
| `pi` | In-process TS (`dist/reflex-pi.js`) | `~/.pi/agent/extensions/` (`--local`: no, `--plugin`: no) | UI dialog / fail-closed | Veto + inject (`input-handled`) | Full (`is-error`) | Immediate (`main-final`) |
| `claude-code` | Subprocess hook (`dist/reflex-cc.js`) | `~/.claude/settings.json` (`--local`: `.claude/`, `--plugin`: no) | `permissionDecision: "ask"` | Veto + inject (`claude-code-submit`) | Full (`claude-code-hook`) | Immediate (`main-final`, cap 8) |
| `codex` | Subprocess hook (`dist/reflex-hook.js --host codex`) | `~/.codex/hooks.json` (`--local`: `.codex/`, `--plugin`: `.codex-plugin/`) | Fail-closed deny | Exit-2 veto + inject (`hook-exit2`) | Stripped edit + Bash text (`hook-result`) | Immediate (`main-final`) |
| `antigravity` | Subprocess hook (`dist/reflex-hook.js --host antigravity`) | `~/.gemini/config/plugins/reflex/` (`--local`: `.agents/plugins/reflex/`, `--plugin`: yes) | `decision: "ask"` | `terminate` veto + `injectSteps` (`hook-submit`) | Omitted stdout; `error`/`rejected` flags (`hook-result`) | Immediate (`main-final`) |
| `hermes` | Python bridge -> `reflex-hook.js --host hermes` | `~/.hermes/plugins/reflex/` (`--local`: `.hermes/plugins/reflex/`, `--plugin`: yes) | Fail-closed block | Inject only `{ context }` (`promptVeto: "none"`) | `result` + `status`/`error_*` (`hook-result`, observer-only) | Observer-only (`stopTiming: "none"`) |
| `openclaw` | In-process ESM (`dist/reflex-openclaw.js`) | `~/.openclaw/extensions/reflex/` (`--local`: no, `--plugin`: yes) | Fail-closed block | Inject only `{ prependContext }` (`promptVeto: "none"`) | `result` + `error` (`hook-result`, observer-only) | Observer-only (`stopTiming: "none"`) |

`KNOWN_HOSTS` in `src/types.ts`, `schemas/evidence-v1.schema.json` (`properties.runtime.enum`), `data/hosts.json`, `conformance/hosts.jsonl`, and `HOST_REGISTRY` in `src/hosts/registry.ts` all pin this exact 7-host set.

## 19. Portable Agent Bundles (`agent.json` & `reflex bundle`)

A Reflex Agent Bundle packages a specialist agent's persona, skills, Reflex packs, role profiles (`profiles.json` with `$ROOT` portable write roots), local helper tools, and self-contained Reflex runtime into a single drop-in directory that works immediately when an agent host is launched inside it (no global installation or manual `reflex trust` required).

### 19.1 Blueprint manifest (`agent.json`) and lockfile (`bundle-manifest.json`)

- **Manifest (`schemas/agent-bundle.schema.json`, `src/bundle/manifest.ts`):** Strict duplicate-key-free JSON (`schema: "reflex.agent"`, `version: 1`) declaring `name`, `displayName`, optional `description`, `reflexMin`, `defaultKind`, `hosts` (subset of `claude-code`, `codex`, `antigravity`, `hermes`, `openclaw`; default `["claude-code"]`), `persona`, `skills` (`{ id, path, compile?, state? }`), `packs`, `profiles`, `config`, `mcp`, `agents`, `tools`, `workspaceDirs`, and `seedFiles`. All paths must be safe relative paths (no leading slash, drive prefix, or `..`); symlinks are refused.
- **Assembled drop-in layout (`src/bundle/builder.ts`):**
  - `.reflex-home/runtime/` — self-contained Reflex runtime (`reflex-cc.js` / `reflex-hook.js` / `reflex-openclaw.js`, shared `chunk-*.js`, `hosts.json`, ESM `package.json`).
  - `.reflex-home/packs/<name>/` — bundled packs (plus any compiled skill packs when `compile: true`).
  - `.reflex-home/profiles.json` — role write roots (`$ROOT/...`), pack allowlists, and auto-activated flows.
  - `.reflex-home/bundle-manifest.json` — `BundleLockV1` (`schema: "reflex.bundle.lock"`, `version: 1`) recording metadata and SHA-256 digests of every bundled file.
  - `.claude/skills/<id>/SKILL.md` (for `claude-code`) and `.agents/skills/<id>/SKILL.md` (for `codex`, `antigravity`, `hermes`, `openclaw`) — bundled or compiled thin-pointer skills.
  - `.claude/settings.json`, `.codex/hooks.json`, `.agents/plugins/reflex/`, `.hermes/plugins/reflex/`, and `.openclaw/extensions/reflex/` (as configured in `hosts`) — portable relative hook/plugin wiring pointing at `.reflex-home/runtime/` with `--home .reflex-home` and optional `--kind <defaultKind>`.
  - `AGENTS.md` (cross-host persona + roster) and `CLAUDE.md` (when `claude-code` is targeted).
- **CLI (`reflex bundle`, `src/cli/bundle.ts`):**
  - `reflex bundle build <source> --out <dir> [--host <h1,h2>] [--force] [--dry-run] [--json]` — assembles and fail-closed verifies the bundle (loading all rules/flows `E1`–`E7`, pack manifests/deps, `profiles.json`, `defaultKind`, every bundled `.claude/agents/*.md` subagent role against `profiles.json`, and every `pairsWithSkill` link).
  - `reflex bundle verify [dir] [--json]` — checks SHA-256 lockfile integrity, host config syntax, full Reflex inventory load (`E1`–`E7`), `profiles.json`, subagent role alignment, and paired skills.
  - `reflex bundle inspect [dir] [--json]` — prints the bundle's persona metadata, roles, subagents, packs, skills, tools, and loaded rule/flow counts.



