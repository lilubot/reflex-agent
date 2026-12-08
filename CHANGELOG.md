# Changelog

All notable changes to Reflex are documented in this file.

## [0.3.0] - 2026-12-08

### Added
- **Seven-host support (`antigravity`, `hermes`, `openclaw`)** on the unified hook platform:
  - **Antigravity** (`dist/reflex-hook.js --host antigravity`): `PreInvocation` veto, `PreToolUse` deny/ask, `PostToolUse` omitted-stdout handling, `Stop` continuation, and standalone plugin export (`reflex init --host antigravity --plugin`).
  - **Hermes Agent** (`dist/reflex-hook.js --host hermes`): `plugin.yaml` + stdlib-only Python bridge with `pre_llm_call` context injection and `pre_tool_call` blocking.
  - **OpenClaw** (`dist/reflex-openclaw.js`): in-process ESM plugin with `ctx.sessionKey` isolation, `before_tool_call` / `after_tool_call`, and `before_prompt_build` deferred injects.
- **Portable Agent Bundle framework (`agent.json` & `reflex bundle`)**: package rules, packs, and role profiles into shareable, verifiable multi-role agent bundles (`reflex bundle build`, `reflex bundle verify`, `reflex bundle inspect`).
- **Host & runtime diagnostics (`reflex doctor`)**: inspect host registrations, plugin health, trust status, and configuration issues from the CLI.
- **Portable `--home` / `--kind` flags & `$ROOT` write roots**: pass `--home` and `--kind` explicitly to hook runners and resolve `$ROOT` relative to the active repository root in `profiles.json` write-root lists.
- **Subagent role pinning (`SubagentStart` / `SubagentStop`)**: pin subagent `kind` automatically from host `agent_type` metadata and wire `SubagentStart` / `SubagentStop` lifecycle hooks.
- **Expanded `HostProvider` seams across OMP and hook-engine hosts**: `keepBlockedForTurn` keeps a spent `once: session` tool block armed for sibling calls of one host turn; `blockForTool` marks an eligible unmatched `do: block` tool rule firing; tool contexts expose `toolHistory`, `getBranch()`, and `warn()`; `onSignal` may be async and is awaited; hook-engine hosts support `HostProvider` and omitted-stdout tool results.
- **`count>=N` and `repeat>=N` line matchers**: single-pass per-line counters for `session_tools` and `tools` on `on: stop` rules.
- **Shell control-flow & heredoc lexing in `cmd` matcher**: unwraps shell control-flow keywords (`if`, `then`, `elif`, `else`, `do`, `while`, `until`, `!`, etc.) before matching commands, lexes heredocs (quoted opaque; unquoted scans command substitutions), and preserves newlines before closing `)` in subshell residuals.

### Changed
- Snapshot restore migrates legacy outer `ledger*` fields into the neutral `ext.host` key; `host` and `_reflex` are reserved provider ids.
- Raised release tarball size ceiling to 600 KB to accommodate the seven-host build.

### Fixed
- **`reflex trace` subagent replay**: replays `when: sub` flows in subagent scope and reports scope-based skips cleanly.
- **Subshell heredoc residuals**: preserves the trailing newline before a closing `)` when a subshell residual ends on a heredoc delimiter.

## [0.2.0] - 2026-11-30

### Added
- **Four-host day-one support** via shared lifecycle modules (`src/runtime/`, `src/hooks/`, `data/hosts.json`):
  - **Claude Code** (`dist/reflex-cc.js`): backup-protected, idempotent `~/.claude/settings.json` merger/unmerger with dry-run diff preview and malformed JSON refusal.
  - **OpenAI Codex CLI** (`dist/reflex-hook.js`): `hooks.json` + optional `.codex-plugin/plugin.json` generator, `shell`/`exec_command`->`bash` and `apply_patch`->`edit` tool aliasing, exit code `2` + stderr block path.
  - **Vanilla Pi** (`dist/reflex-pi.js`): stock Pi extension adapter compatible with `@mariozechner/pi-coding-agent` / `@earendil-works/pi-coding-agent`.
  - **OMP** (`dist/reflex.js`): in-process extension adapter using the extracted `HostProvider` seam.
- **Unified `reflex` CLI** (`dist/reflex-cli.js`, `bin: { "reflex": "./dist/reflex-cli.js" }`):
  - `init` (auto-detecting all 4 hosts), `status`, `trust`, `pause`, `resume`, `check`, `report`, `learn`, `review`, `distill`, `global`, `export`.
  - `compile` (deterministic D1 Skill-to-Flow lowering), `tune` (offline recursive tuning with train/holdout regression guard), `flow graph` (static `E1`–`E7` check + Mermaid output), and `trace` (signal/transcript match & skip diagnostics).
  - `add` and `pack list|verify|remove` with automatic `pack.json` dependency resolution, SHA-256 provenance (`<home>/registry.json`), and mandatory `state: shadow` quarantine for third-party packs.
  - Consistent `--json`, `--dry-run`, `--yes`, and exit codes `0` / `1` / `2` across all commands.
- **Grammar v1.1, roles, and manifests**:
  - `unless:` exclusions, argv-aware `cmd "..."`, `path_glob:`, structured `args.<dotpath>~`, and bounded Thompson NFA regex validation (`src/core/nfa.ts`).
  - `when: kind:<role>`, `when: model~<regex>`, `when: env:<name>`, `profiles.json` (`schemas/profiles.schema.json`), `reflex-bind: kind=<role>`, and parameterized `run: scope/child(k=v)` flows.
  - `pack.json` manifests (`schemas/pack.schema.json`) across all 12 built-in packs (`39` `.md` files) pinned by `conformance/packs.jsonl` (`244` rows; `31` conformance suites / `1,616` cases total).
- **Agent-ready docs and skills**: root `llms.txt`, `skills/reflex/SKILL.md`, `skills/reflex-behavior-studio/SKILL.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md` (Contributor Covenant 2.1), `SECURITY.md`, light/dark `brand/*.svg` assets, a `brand/social-preview.png` card, and a regenerable README terminal demo (`docs/demos/record-cast.mjs`).
- **Log rotation and `HostProvider` seam**: 16 MiB JSONL log rotation preserving permanent `<home>/tombstones.json` entries, generic `HostProvider` + `FlowRunSnapshot.ext` (with legacy `ledger*` snapshot restore), and `config.sessionBoundPatterns`.

### Changed
- Extracted experimental lab harnesses (`lab/`, `docs/lab/`, `docs/RSI-RUNBOOK.md`, lab A/B and live-stream scripts) into the companion `reflex-lab` repository.
- Extracted orchestrator-specific thread-attach and ledger-close integration out of `src/` into downstream integrations via `HostProvider`.
