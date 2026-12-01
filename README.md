<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/wordmark-dark.svg" />
    <img src="brand/wordmark.svg" alt="Reflex" width="260" />
  </picture>
</p>

<p align="center">
  Deterministic guardrails and verified workflows for coding agents — one zero-dependency TypeScript runtime across Claude Code, OpenAI Codex CLI, Vanilla Pi, and OMP.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/lilubot/reflex-agent" alt="License: MIT" /></a>
  <a href="https://github.com/lilubot/reflex-agent/releases/latest"><img src="https://img.shields.io/github/v/release/lilubot/reflex-agent" alt="Latest release" /></a>
</p>

---

## Why Reflex

- **Rules fire at the moment that matters.** A plain `.md` rule blocks, injects, or asks on a prompt, tool call, tool result, or stop, instead of hoping the agent remembers a skill read at session start.
- **Workflows are verified, not hoped for.** Multi-step flows are checked for reachability and deadlocks at load time and advance only on observed facts, such as a passing test run after the last edit.
- **One runtime, four hosts, zero dependencies.** The same rules run on Claude Code, OpenAI Codex CLI, Vanilla Pi, and OMP from a Node-builtins-only runtime, and every rule is scored against a holdout so the ones that don't help get retired.

<p align="center">
  <img src="docs/demos/reflex-demo.svg" alt="Terminal demo: a Markdown rule blocks npm install, then a verified flow is installed and graphed" width="760" />
</p>

Skills tell an agent what to do at session start. Reflex enforces what matters at the moment a prompt, tool call, tool result, or stop fires — and measures whether each rule earns its keep. Every rule and flow is a plain `.md` file (`data`, never executable code), pinned by 31 conformance suites (1,616 cases) and backed by a zero-dependency Node/TypeScript runtime.

## A Rule and a Flow

Grammar v1.1 rules match parsed command invocations, path globs, and structured tool arguments with `unless:` exclusions:

```markdown
---
on: tool
match: cmd "npm" | cmd "npx"
unless: cmd "npm --version"
do: block
when: has:package.json
---
This repository uses pnpm. Run the same command with `pnpm` or `pnpm dlx`.
```

Multi-step workflows (`flow: 1`) verify reachability (`E1`–`E7`) at load time and advance only on observed facts:

```markdown
---
flow: 1
start: tool tool~^(?:edit|write|ast_edit)$,path_glob:src/**
---
## facts
verified: yes | stale

## verified
when: verified=yes
terminal: done
Verification passed; edit latch cleared.

## verify
when: verified=?|stale
act: cmd "bun test" | cmd "pnpm check"
ok: => verified=yes
fail: => verified=stale
Code changed after the last passing check. Run `bun test` or `pnpm check` and confirm it passes.
```

Role profiles (`profiles.json`) and parameterized sub-flows (`run: pack/child(key=value)`) scope packs, flows, and write roots by agent role (`when: kind:<role>`):

```json
{
  "kinds": {
    "reviewer": { "write": "none", "packs": ["git-safety"] },
    "implementer": { "write": ["~/work/repo"], "packs": ["verify-latch", "tdd-rail"] }
  }
}
```

## Quickstart (Four Hosts)

Requires Node >= 22 (or Bun >= 1.3). No Python, YAML parser, or background daemon.

Install the release tarball from GitHub (Reflex is not published to the npm registry):

```sh
npm install -g https://github.com/lilubot/reflex-agent/releases/download/v0.2.0/reflex-0.2.0.tgz
reflex init --host auto --dry-run --json
reflex init --host auto --yes
```

Or build from source (requires `pnpm`):

```sh
git clone https://github.com/lilubot/reflex-agent.git
cd reflex-agent
pnpm install
pnpm build
node dist/reflex-cli.js init --host auto --dry-run --json
node dist/reflex-cli.js init --host auto --yes
```

From a checkout, every `reflex` command below runs as `node dist/reflex-cli.js`; `pnpm link --global` puts `reflex` on your `PATH`.

`reflex init` detects installed hosts and configures each non-destructively:
- **Claude Code** (`~/.claude/settings.json` or `--local .claude/`): backup-protected hook merger via `dist/reflex-cc.js` (`Bash`->`bash`, `Edit`/`Write`->`edit`).
- **OpenAI Codex CLI** (`~/.codex/` or `--local` / `--plugin`): `hooks.json` with `shell`/`exec_command`->`bash` and `apply_patch`->`edit` aliasing and exit-code-`2` stderr blocks via `dist/reflex-hook.js`.
- **Vanilla Pi** (`~/.pi/agent/extensions/reflex.js`): stock Pi extension adapter (`dist/reflex-pi.js`).
- **OMP** (`~/.omp/agent/extensions/reflex.js`): in-process extension (`dist/reflex.js`) with `HostProvider` extension seam.

Drop a project rule in `.reflex/`, approve its SHA-256 hash, validate, and trace a signal in under five seconds:

```sh
reflex trust . --yes --json
reflex check . --json
reflex trace --event tool --tool bash --command "npm install" --dir . --json
reflex trace --event tool --tool bash --command "pnpm install" --dir . --json
```

Compile an existing `SKILL.md` into `state: shadow` flows, inspect its Mermaid state graph, and install packs safely:

```sh
reflex compile path/to/SKILL.md --deterministic --out ./compiled --json
reflex flow graph ./compiled/my-flow.md --json
reflex add node-pnpm --dry-run --json
```

## For AI Agents

Read [`llms.txt`](llms.txt) for the complete zero-ambiguity Grammar v1.1, Flow v1, `when:`, `profiles.json`, and `pack.json` cheat sheet plus copy-paste templates. Load [`skills/reflex/SKILL.md`](skills/reflex/SKILL.md) for non-interactive setup (`--dry-run --json` / `--yes --json`) and `<5s` self-verification (`reflex check` / `reflex trace`), or [`skills/reflex-behavior-studio/SKILL.md`](skills/reflex-behavior-studio/SKILL.md) to compile and tune skills. Machine-readable schemas live in [`schemas/pack.schema.json`](schemas/pack.schema.json), [`schemas/profiles.schema.json`](schemas/profiles.schema.json), and [`schemas/evidence-v1.schema.json`](schemas/evidence-v1.schema.json).

## CLI Reference

Every command supports `--json` (`{ ok, ... }` with structured `{ code, file, line, message, hint }` errors) and exits `0` (ok), `1` (validation/runtime failure), or `2` (usage error). Mutating commands support `--dry-run` and `--yes`:

| Command | Purpose |
|---|---|
| `reflex init` | Auto-detect `claude-code`, `codex`, `pi`, `omp` and install or `--uninstall` hooks/extensions |
| `reflex status [dir]` / `reflex trust [dir]` | Inspect loaded rules, untrusted hashes, pause state, and approve `.reflex/` hashes |
| `reflex pause` / `reflex resume` | Suppress or restore hook actions across Claude Code and Codex while keeping logging active |
| `reflex check [path...]` | Validate rules, flows (`E1`–`E7`), `profiles.json`, and `pack.json` manifests |
| `reflex trace` | Simulate a single signal or replay a JSONL transcript with full match/skip diagnostics |
| `reflex compile <SKILL.md>` | Lower a skill deterministically (`--deterministic`) into shadow flows/rules + thin pointer |
| `reflex flow graph <flow.md>` | Verify `E1`–`E7` across ambient `run:` dependencies and emit a Mermaid diagram |
| `reflex tune` | Run offline recursive flow/pack tuning with train/holdout regression checks |
| `reflex add` / `reflex pack list\|verify\|remove` | Install, verify SHA-256 + `pack.json` dependencies, and manage packs (`state: shadow` for third-party) |
| `reflex report` / `learn` / `review` / `distill` / `global` / `export` | Score holdout evidence, mine failure signatures, review proposals, and export `evidence-v1` envelopes |

## Built-in Packs (`packs/`)

All 12 packs ship with `pack.json` manifests (39 `.md` files total) and regression corpora pinned in `conformance/packs.jsonl`:

| Pack | Purpose |
|---|---|
| `node-pnpm`, `python-uv` | Enforce `pnpm` (`has:package.json`) and `uv` (`has:pyproject.toml`) toolchains |
| `git-safety`, `kill-switch` | Block destructive git operations, force pushes, catastrophic wipes, and `DROP DATABASE` |
| `verify-latch`, `tdd-rail` | Invalidate verification on edits until tests pass; enforce red-before-green test reproduction |
| `quarantine-latch`, `ttl-checkpoint` | Freeze writes after sensitive infrastructure edits; require fresh checks within `ttl: Nt` |
| `delegation-contract`, `subagent-bind` | Enforce `reflex-bind:` write roots, subagent flow inheritance, and `when: sub` verification |
| `release-subroutines`, `ship-director` | Composable clean-tree/check subroutines and a Director composing `tdd-rail` + `release-subroutines` |

## Empirical Evidence (Measured — Including What Failed)

Experimental lab harnesses live in the companion `reflex-lab` repository. Results below come from preregistered runs and corpus backtests (`docs/ROADMAP.md`):

| Experiment | Measured Result | What Held vs. What Failed |
|---|---|---|
| Scoping vs. delivery (W7, W8) | Inline conditionals leaked in 28% of trap runs; gated sections and Reflex injects leaked in `0 / 378` | Scoping is the primary lever; a gated section and an inject measured equal when properly isolated |
| Skill compiler (G1–G1d, Claude Code) | G1d passed `58/60` vs. `60/60` at `28%` of full-skill tokens (token reduction held across all 4 rounds: 52%, 49%, 43%, 28%) | G1, G1b, and G1c failed (`52/60` in G1c when a skill grepped default Node test output); OMP G1 remains open |
| NO-OP line pruning (Phase C) | Removed 6 verified NO-OP lines (`1,287` -> `808` bytes, `-37%` doc size); `-5.5%` run cost on Sonnet replication | Validated on one benchmark family; other prompts require their own ablation |
| Pooled distillation vs. project fixes | Pooled cross-project distillation: `48/87` (`55%`) helpful, `0` wrong on second half (2026-11-10 rerun); `#55`: `8/24` admitted (`26%` helpful, `0` wrong) | Per-project fix-command mining was `1%` helpful (`113 / 10,277` fires) and stopped; Phase B real-session base rates BR1 (`W=1`) and BR2 (`W=4`) failed the `W>=5` bar |
| Harness kill test (G0) | `+1.38` failed edits saved per pair (`40` pairs) on the targeted `never displayed` rule | Zero call or token savings on that task; 3 other rules lacked triggering tasks |

## Security Model

- **Data-only `.md` files**: reflexes and flows cannot execute code, shell out, or read files outside the host's signal surface.
- **Explicit trust boundaries**: repo-local `.reflex/*.md` and `.reflex/profiles.json` are skipped until approved by SHA-256 hash in `<home>/trust.json`. User (`<home>/*.md`) and pack (`<home>/packs/`) scopes are home-owned and auto-trusted.
- **Shadow quarantine by default**: `reflex add` forces third-party packs to `state: shadow`, verifies `pack.json` dependencies and SHA-256 digests, and tracks provenance in `<home>/registry.json`. Learned files default to `state: shadow` and `learnedWrites: "review"`.
- **Zero runtime dependencies**: Node builtins only, hand-written frontmatter parser, bounded NFA regex compiler (`<=300` chars), and fail-closed `tool_call` exception handling. Local logs redact known secret patterns heuristically, not exhaustively; treat `<home>/log/` as sensitive. See [`SECURITY.md`](SECURITY.md).

## Architecture & Prior Art

Reflex separates host-neutral evaluation and state (`src/core/`, `src/runtime/`, `src/hooks/`) from thin host adapters (`src/omp/`, `src/pi/`, `src/claude-code/`, `src/codex/`) and delegates host-specific claims or ledger integrations through the `HostProvider` interface ([SPEC §12.2](docs/SPEC.md#122-host-providers)). Behavioral contracts are pinned in `conformance/*.jsonl` (31 suites, 1,616 cases).

### Measurement & Pruning Loop

1. **Mine (`reflex learn`)**: deterministic error-signature and correction mining creates `state: shadow` candidates (never active) in `<home>/learned/` and `<home>/learned/_harness/`.
2. **Promote (`promoteAfter: 3`)**: counts distinct sessions, not repeated fires in one session; strong unassisted recovery vetoes promotion.
3. **Holdout (`holdout: 0.2`)**: deterministic hash-keyed holdout compares treated vs. control recovery across at least `outcomeMinSamples: 5` sessions per arm.
4. **Retire (`tombstones.json`)**: rules that fail to beat control or stay idle for 30 days are proposed for deletion (under `autonomy` policy) and recorded in `<home>/tombstones.json` so log rotation never resurrects them.

### Prior Art

- **Hookify** — rule files for Claude Code, without holdout scoring, flows, or cross-host portability.
- **pi-yaml-hooks** — Pi-specific YAML hooks, coupled to one host and code-adjacent.
- **rulesync** — syncs static editor configs; solves file distribution, not runtime gating or outcome measurement.
- **lefthook** — git hook runner; operates at commit time rather than agent tool/prompt/stop boundaries.

## Documentation

- [`docs/SPEC.md`](docs/SPEC.md) — Normative runtime, grammar, flow, CLI, and `HostProvider` specification (`src/types.ts` contract)
- [`docs/ROADMAP.md`](docs/ROADMAP.md) — Gate ledger, historical evidence, and open empirical gates
- [`docs/just-in-time-procedures/README.md`](docs/just-in-time-procedures/README.md) — Just-in-time delivery design patterns and limits
- [`docs/claude-code-acceptance.md`](docs/claude-code-acceptance.md) — Live Claude Code hook acceptance suite (`25` scenarios)
- [`docs/demos/README.md`](docs/demos/README.md) — Reproducible offline demonstrations (hooks, `compile`/`flow graph`, shadow quarantine and `report`)
- [`docs/LOGO.md`](docs/LOGO.md) — Brand geometry and light/dark embedding guide
- [`CONTRIBUTING.md`](CONTRIBUTING.md) | [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) | [`SECURITY.md`](SECURITY.md) | [`CHANGELOG.md`](CHANGELOG.md)

Reflex is released under the [MIT License](LICENSE).
