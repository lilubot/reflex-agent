# Changelog

All notable changes to Reflex are documented in this file.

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
- **Agent-ready docs and skills**: root `llms.txt`, `skills/reflex/SKILL.md`, `skills/reflex-behavior-studio/SKILL.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md` (Contributor Covenant 2.1), `SECURITY.md`, light/dark `brand/*.svg` assets, a `brand/social-preview.png` card, a regenerable README terminal demo (`docs/demos/record-cast.mjs`), and `test/repo-hygiene.test.ts`.
- **Log rotation and `HostProvider` seam**: 16 MiB JSONL log rotation preserving permanent `<home>/tombstones.json` entries, generic `HostProvider` + `FlowRunSnapshot.ext` (with legacy `ledger*` snapshot restore), and `config.sessionBoundPatterns`.

### Changed
- Extracted experimental lab harnesses (`lab/`, `docs/lab/`, `docs/RSI-RUNBOOK.md`, lab A/B and live-stream scripts) into the companion `reflex-lab` repository.
- Extracted orchestrator-specific thread-attach and ledger-close integration out of `src/` into the downstream orchestrator via `HostProvider`.
- CI runs on the private development repository's self-hosted runners; the public mirror ships without CI. Python and `uv` are needed only for internal tooling that is not part of the public release.
