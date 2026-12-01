# Reproducible Demos

Self-contained, offline demonstrations of Reflex `v0.2.0` against the compiled CLI (`dist/reflex-cli.js`) and installed host hook runtime (`reflex-hook.js`). See [`README.md`](../../README.md) for quickstart and [`docs/SPEC.md`](../SPEC.md) for the normative specification.

Every script uses Node built-in modules only (`node:assert/strict`, `node:child_process`, `node:fs`, `node:os`, `node:path`), creates an isolated temporary sandbox (`REFLEX_HOME`, `HOME`, and `USERPROFILE` scoped inside `os.tmpdir()`), asserts every exit code and JSON field, and deletes the sandbox in a `finally` block. Neither `~/.reflex` nor the repository working tree is modified.

## Prerequisites

- Node.js `>= 22`
- Built artifacts (`dist/reflex-cli.js` and `dist/reflex-hook.js`):

```bash
pnpm install && pnpm build
```

## Run all demos

```bash
node docs/demos/run-all.mjs
```

Individual scripts can also be run directly:

```bash
node docs/demos/demo-1-verify-latch.mjs
node docs/demos/demo-2-compile-graph.mjs
node docs/demos/demo-3-shadow-report.mjs
```

## README terminal demo

[`reflex-demo.svg`](reflex-demo.svg) is rendered from [`reflex-demo.cast`](reflex-demo.cast), which [`record-cast.mjs`](record-cast.mjs) records by running the built CLI in a temp sandbox (`HOME`, `USERPROFILE` and `REFLEX_HOME` inside it, shown as `~`):

```bash
pnpm build
node docs/demos/record-cast.mjs
pnpm dlx svg-term-cli --in docs/demos/reflex-demo.cast --out docs/demos/reflex-demo.svg --window --no-cursor
```

## What each demo verifies

### 1. `demo-1-verify-latch.mjs` — Deterministic verification latch

Installs the Codex hook dialect into an isolated project (`reflex init --local --host codex --yes --json`), adds the built-in `verify-latch` pack (`reflex add verify-latch`), validates it with `reflex check` (reading `REFLEX_HOME` from the environment), previews activation with `reflex trace`, and drives `<REFLEX_HOME>/runtime/reflex-hook.js` over six real hook steps:

1. `PreToolUse` + `PostToolUse` (`apply_patch` on `src/math.ts`) arms `pack/verify-latch` at step `verify`.
2. Premature `Stop` exits `2` (`Flow verify-latch is at step "verify"`).
3. Premature `git commit -m wip` (`PreToolUse`) exits `2` (`Verification latch is armed`).
4. Compound command `npm test && echo ok` (`PreToolUse` + `PostToolUse`) is rejected as proof by `verify-latch`, so `Stop` still exits `2`.
5. Standalone `npm test` (`PreToolUse` + `PostToolUse` paired via `tool_use_id`) clears the latch (`step "verified": Verification passed; edit latch cleared.`).
6. Subsequent `Stop` and `git commit -m fix` both exit `0`.

*(Note: Codex CLI emits `PostToolUse` rather than `PostToolUseFailure`; Claude Code's `reflex-cc.js` dialect additionally consumes `PostToolUseFailure` to transition `fail: => verified=stale`.)*

### 2. `demo-2-compile-graph.mjs` — Skill compilation and static flow graphs

Writes a 16-line `SKILL.md` release checklist with an inline conditional clause and runs:

- `reflex compile SKILL.md --out <dir> --deterministic --dry-run --json` (verifies admission, `0` deadlocks, `0` errors, and no disk writes on `--dry-run`)
- `reflex compile SKILL.md --out <dir>` (emits `release-check.md` in `state: shadow`, `release-check.mmd`, thin pointer `SKILL.md`, `compile-report.json`, and `ir.json`)
- `reflex flow graph <dir>/release-check.md --format stateDiagram-v2`
- `reflex flow graph packs/ship-director/ship-director.md --format stateDiagram-v2 --json` (verifies nested `state tdd` and `state preflight` subroutines with `reachable=32`, `transitions=123`, `errors=0`)

Verified `reflex compile` output excerpt:

```text
+----------------------------------------------------------------------+
| reflex compile: ADMITTED (state=shadow, mode=deterministic)          |
+----------------------------------------------------------------------+
  Skill:       SKILL.md (sha256: 350dbe4cd128...)
  Coverage:    100% (3/3 steps), 0 unobservable step(s)
  Risk audit:  1 inline conditional risk(s)
  Verified:    4 states, 9 transitions, 0 deadlocks; shadow-safety: pass
  Tokens:      167 -> 165 est. tokens (1% saved; pointer 658/1200 chars)
  Files:       release-check.md, SKILL.md, release-check.mmd
```

### 3. `demo-3-shadow-report.mjs` — Third-party shadow quarantine, trace replay, and holdout reporting

Demonstrates the safety and measurement lifecycle:

1. `reflex init --local --dry-run --json` detects `.codex/` without mutating files.
2. `reflex add <local-pack> --yes --json` installs a third-party pack declaring `state: active` and rewrites it to `state: shadow` (`shadowForced: true`), confirmed by `reflex pack verify --json`.
3. `reflex trust` + `reflex check` validate a project rule in `.reflex/prefer-pnpm.md` (`REFLEX_HOME` from env).
4. `reflex trace --trace <file.jsonl> --json` replays a two-event transcript and reports `reason: "shadow"` skips for both rules.
5. Runs 15 isolated Codex hook sessions against an active learned inject rule (`20%` deterministic `sha256` holdout), then runs `reflex report` and `reflex report --json`.

Verified `reflex report` output excerpt:

```text
[6/6] reflex report -> matches=15, delivered=13, treated=13/13, control=2/2
reflex report — 1 project log(s), 1 active/recorded rule(s)
scope    id             state       treated  control  margin  last fired  treated mean USD  control mean USD  USD delta   elapsed delta  coverage treated/control
project  use-pnpm-test  collecting  13/5     2/5      —       2026-11-30  unmeasured        unmeasured        unmeasured  unmeasured     tokens_in:0/0 tokens_out:0/0 cost_usd:0/0 elapsed_ms:0/0
Session exposure deltas (treated - control); per-rule exposures are not additive and are not measured savings.
flow runs: no flow activity
```
