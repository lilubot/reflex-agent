# Reproducible Demos

Self-contained, offline demonstrations of Reflex `v0.3.0` against the compiled CLI (`dist/reflex-cli.js`) and installed host hook runtime (`reflex-hook.js`). See [`README.md`](../../README.md) for quickstart and [`docs/SPEC.md`](../SPEC.md) for the normative specification.

Every script uses Node built-in modules only (`node:assert/strict`, `node:child_process`, `node:fs`, `node:os`, `node:path`), creates an isolated temporary sandbox (`REFLEX_HOME`, `HOME`, and `USERPROFILE` scoped inside `os.tmpdir()`), asserts every exit code and JSON field, and deletes the sandbox in a `finally` block. Neither `~/.reflex` nor the repository working tree is modified.

## Prerequisites

- Node.js `>= 22`
- Built artifacts (`dist/reflex-cli.js`, `dist/reflex-cc.js`, `dist/reflex-hook.js`, and `dist/reflex-openclaw.js`):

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
node docs/demos/demo-4-cross-host.mjs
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

### 4. `demo-4-cross-host.mjs` — One rule enforced identically across 5 hosts

Installs the built-in `git-safety` pack (`reflex add git-safety`) once into an isolated `REFLEX_HOME`, then sends `git push --force origin main` (blocked) and `git push origin feat/demo` (allowed) through five host wire protocols:

- **Claude Code** (`dist/reflex-cc.js hook PreToolUse`, native tool `Bash`)
- **Codex** (`dist/reflex-hook.js --host codex hook PreToolUse`, native tool `exec_command`)
- **Antigravity** (`dist/reflex-hook.js --host antigravity hook PreToolUse`, native tool `run_command`)
- **Hermes** (`dist/reflex-hook.js --host hermes hook pre_tool_call`, native tool `terminal`)
- **OpenClaw** (in-process `dist/reflex-openclaw.js` plugin `register(api)` with `{ priority: 50 }` on `before_tool_call`, native tool `exec`)

Asserts that all five hosts reject the force-push with the exact same rule citation (`— reflex pack/block-force-push-main`) in their native wire format while allowing the safe feature-branch push.

Verified output excerpt:

```text
=== Demo 4: Cross-Host Enforcement (1 Rule, 5 Agent Hosts) ===
[1/3] reflex add git-safety -> ok (5 rules verified in isolated REFLEX_HOME)
[2/3] Verified identical block reason across all 5 hosts for "git push --force origin main" and allow for "git push origin feat/demo":

+-------------+------------+---------------------------+-----------------------------------+-------------------+
| Host        | Transport  | Event / Native Tool       | Force-Push Verdict                | Safe Push Verdict |
+-------------+------------+---------------------------+-----------------------------------+-------------------+
| claude-code | subprocess | PreToolUse / Bash         | exit 0, permissionDecision="deny" | allow (exit 0)    |
| codex       | subprocess | PreToolUse / exec_command | exit 2 + stderr                   | allow (exit 0)    |
| antigravity | subprocess | PreToolUse / run_command  | exit 0, decision="deny"           | allow (exit 0)    |
| hermes      | subprocess | pre_tool_call / terminal  | exit 0, action="block"            | allow (exit 0)    |
| openclaw    | in-process | before_tool_call / exec   | return { block: true } (prio 50)  | allow (undefined) |
+-------------+------------+---------------------------+-----------------------------------+-------------------+

[3/3] Shared rule citation: — reflex pack/block-force-push-main
Demo 4 PASSED.
```

## Hook latency benchmarks

[`scripts/bench-hooks.ts`](../../scripts/bench-hooks.ts) measures cold-start (first call on a fresh session, including git root discovery and journal creation) and warm steady-state latency across the four subprocess hook hosts (`dist/reflex-cc.js` and `dist/reflex-hook.js` under Node.js) versus in-process OpenClaw (`runHookInput()`), all inside an isolated temporary sandbox that is deleted in `finally`.

Run locally after `pnpm build`:

```bash
bun scripts/bench-hooks.ts
# Optional flags: --iterations 50 --json
```

Measured on `linux/x64` (`Node v26.13.1`, `Bun 1.4.3`, `20` warm iterations/host, evaluating [`packs/git-safety/block-force-push-main.md`](../../packs/git-safety/block-force-push-main.md) against `git push --force origin main`):

| Host | Transport | Cold (1st call) | Warm min | Warm p50 | Warm p95 | Warm mean |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `claude-code` | subprocess | 73.90 ms | 70.86 ms | 74.44 ms | 79.95 ms | 75.34 ms |
| `codex` | subprocess | 82.56 ms | 73.09 ms | 76.27 ms | 79.91 ms | 76.40 ms |
| `antigravity` | subprocess | 80.62 ms | 72.71 ms | 76.46 ms | 80.00 ms | 76.95 ms |
| `hermes` | subprocess | 77.06 ms | 68.45 ms | 74.67 ms | 77.75 ms | 74.10 ms |
| `openclaw` | in-process | 27.51 ms | 1.93 ms | 3.40 ms | 5.41 ms | 3.44 ms |

In-process OpenClaw warm p50 (`3.40 ms`) is ~22x faster than median subprocess warm p50 (`74.67 ms`) because it avoids per-tool-call Node.js process startup and ESM bundle parsing.
