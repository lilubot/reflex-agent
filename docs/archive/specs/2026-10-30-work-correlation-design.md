# Work correlation: `thread` / `task` on log rows (design)

Status 2026-10-30: implemented for the TypeScript runtime (`src/loop/work.ts`, the OMP
`append` helper, `loadConfig`, `checkRow`), with SPEC §9 and §10 landed and the 48 cases in
`conformance/work.jsonl`, plus the harvest backfill (rollout step 2: `--work-pattern`) and the
Claude Code host, which journals the binding across its per-event hook processes (SPEC §9, §14.1).
SPEC is authoritative; this document keeps the reasoning. Not yet done: the ledger outcome
join (step 4). One line of the drafted SPEC text was narrowed when it landed: an invalid
`workPattern` in config falls back like any other key (no status message); the harvest flag
refuses it instead.

## Why

Outcome scoring (SPEC §10.2) judges a rule by whether a session *recovered*, which the
roadmap calls a proxy. Hosts that run work through a ledger already know, per task,
the acceptance criteria and the recorded outcome. The orchestrator's ledger names the session
that ran a task (`target_agent: omp-session-…`), but Reflex rows carry no task identity,
so the two cannot be joined except by guessing from timestamps.

This change lets a log row say which unit of work it belongs to. It adds no behavior:
mining, delivery, holdout and verdicts ignore the new fields. A later, separate change
can join them to external outcomes.

## Constraints

- **No host-specific code.** Reflex stays generic. The binding comes from a configured
  pattern, which is data, never from knowledge of the orchestrator's tag formats.
- **Old readers must keep working.** A new row `kind` would be rejected as
  `invalid log row` by every deployed runtime (readers check `kind` against a fixed
  set), marking the pool incomplete and disabling harness delivery. Optional
  fields on existing rows are ignored by old readers, so this design adds fields only.
- **Off by default.** With no pattern configured nothing changes, byte for byte.

## Proposed SPEC text

### §9 Log shape: row list

Add `thread?, task?` to these rows (others unchanged):

```ts
{ ts, kind: "prompt", text, session?, root?, thread?, task? }
{ ts, kind: "stop",   text, sourceTruncated, session?, root?, thread?, task? }
{ ts, kind: "tool",   tool, command?, path?, args?, call?, session?, root?, thread?, task? }
{ ts, kind: "result", tool, error, text, call?, session?, root?, thread?, task? }
{ ts, kind: "fired",  reflex, hash, event, action, shadow, delivered, snippet, call?, holdout?, session?, root?, thread?, task? }
{ ts, kind: "flow",   flow, hash, event, step?, facts?, delivered?, reason?, call?, session?, root?, thread?, task? }
```

`session`, `end`, `override` and `verdict` rows never carry them.

### §9 Log shape: new paragraph, after "Worktree isolation"

**Work correlation (`thread`, `task`).** When `workPattern` (§10) is set, each writer
session holds an optional *work binding* `{thread, task?}`. Every `prompt` evaluates the
pattern against its text: the first 20,000 UTF-16 units (the evaluator's input cap),
before scrubbing and the 300-unit field cap. Only the **first** match is considered. It
sets the binding when its `thread` value, and its `task` value when that group
participated, are both valid; otherwise the prompt binds nothing and later matches are
not searched. When the prompt is longer than 20,000 units, a match that ends inside the
last 256 units of the window also binds nothing, because the window may have cut an id
into a different valid id (`thr_abcdefghij` into `thr_abcdefghi`); valid values are at
most 128 units each, so patterns whose optional tail after `thread` spans at most 256
units cannot be cut into a wrong binding. A prompt that binds nothing leaves the binding
unchanged, so follow-up prompts in the same task need not repeat the id. A new binding
replaces the old one whole: a match without `task` clears the previous task. The binding is cleared whenever the writer identity rotates
(session start, switch, branch or tree navigation, §9), and it is never inherited by
another writer session, sub-agents included.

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

Harvest replays (`scripts/harvest.ts --work-pattern <source>`, `loadOmpHistory`'s `workPattern`)
bind exactly as a live writer would: the pattern runs on each prompt's original text, before
scrubbing and the field cap, rows are stamped in the order the replay emits them (including the
synthesized `stop` rows), and every session header starts unbound. Without the option, harvested
rows are unbound. An invalid `--work-pattern` is refused before any history is read.

### §10 Config: `DEFAULT_CONFIG`

```ts
  workPattern: "",      // §9 work correlation; "" = off
```

### §10 Config: new paragraph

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

## `src/types.ts`

- Add `thread?: string; task?: string` to the `prompt`, `stop`, `tool`, `result`,
  `fired` and `flow` members of `LogRow`.
- Add `workPattern: string` to `Config` and `workPattern: ""` to `DEFAULT_CONFIG`.

The commit message carries the reason for both contract changes.

## Conformance (lands first)

Written: `conformance/pending/work.jsonl`, 46 rows (48 since #195's review added two lookahead-capture window cases). It sits in `pending/` because both
conformance drivers require every top-level `conformance/*.jsonl` to be registered and
fully replayed; the implementing change moves it to `conformance/work.jsonl` and adds
its driver. Three row kinds:

- `bind` (26 rows, 28 after review): an optional `pattern` (absent = the default `""`) and ordered
  `events`. An event is `{"prompt": text, "pad"?, "padAfter"?}` (the prompt text is
  `pad` dots, then `prompt`, then `padAfter` dots), `{"tool": "bash"}`,
  `{"result": "bash"}` or `{"switch": true}`. Every event except `switch` carries
  `bind`: the `[thread, task]` stamped on the row that event writes, or `null` for unbound.
- `config` (11 rows): a `workPattern` `value` and the `effective` pattern after
  validation (`""` = off).
- `row` (9 rows): a log `row` and whether readers accept it (`valid`).

Covered: off by default and when empty; the three orchestrator forms; sticky binding and
whole-binding replacement; switch clears; unbound before the first prompt; first match
only; case preserved under a case-insensitive match; invalid captures (leading `-`, 129
units, `/`, a value the scrubber redacts, an invalid `task`); the 300-unit field cap;
the window edges (exactly 20,000 units, guard-band edge at 19,744, inside the band, a
cut id, beyond the window); config fallbacks (non-string, no `thread`, `task` only, 300
versus 301 units, a dialect-rejected `\k`, `thread` twice, an extra group name, a `field~` prefix); and row
validity, including fields ignored on `verdict` rows.

Every expectation was checked against a throwaway reference binder using JavaScript
regex semantics (the dialect's reference), with the product `parseMatcher` and `scrub`:
45 of 45 held; the `field~` case was added after review (#194). The binder is not product code and is not committed.

## Implementation notes (checked 2026-10-30)

The example pattern parses with `parseMatcher` and captures `thr_abcdefgh`/`k1`,
`thr_abcdefgh`/`round6-design` and `thr_reflex-round6-design` from the three orchestrator forms;
`thr_short` does not match. The Hermes port's matcher could not have served captures as
is (it searches case-folded text and drops JS group names); with the Hermes runtime
being removed that no longer applies.

## Rollout

1. Move `conformance/pending/work.jsonl` to `conformance/work.jsonl` and register its
   driver, then the runtime, SPEC and `types.ts` in one change. `pnpm check` green.
2. Done: harvest backfill takes `--work-pattern <source>` (harvest has no home config to
   read) and stamps historical rows like a live writer; the summary line reports how many
   sessions bound.
3. Orchestrator: bump `reflex/pin.json` past the change and set `workPattern` in the seat
   launcher's rendered `config.json` and in each host's `<home>/config.json`.
4. Separate, later change: a read-only join from bound rows to ledger task outcomes, as
   an extra outcome source in `/reflex report`. It is out of scope here and needs its
   own design, including how ledger outcomes are fetched without adding a runtime
   dependency.

## Open questions

- **First or last match.** Decided 2026-10-30: first match. A prompt such as
  "successor of thr_A, now thr_B" binds `thr_A`.
- **Environment binding.** the orchestrator also passes `ACME_THREAD_ID` in some processes'
  environment, which the prompt never shows. A `workEnv` key naming one variable could
  bind at session start. Deferred: it is host-process state.
- **Sub-agents.** Delegated sub-agents bind only from their own prompts. If the orchestrator's
  dispatch brief always carries the ref this is enough; otherwise the parent binding
  would need to be passed explicitly, which this design does not do.
