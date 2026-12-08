# Contributing to Reflex

Reflex is a zero-dependency TypeScript runtime that loads plain Markdown guardrails and verified workflows across Claude Code, OpenAI Codex CLI, Vanilla Pi, OMP, Antigravity, Hermes Agent, and OpenClaw.

Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md). Report security issues privately as described in [`SECURITY.md`](SECURITY.md).

## This repository is a release mirror

The public repository, [reflex-agent](https://github.com/lilubot/reflex-agent), is a read-only mirror of Reflex releases.
Each release is published there from the project's private development repository as a single commit, so `main` holds one
commit per release and nothing there is edited by hand.

- **Pull requests are not accepted here.** A change merged into this repository would not reach the source, and the
  next release would overwrite it.
- **Bugs and feature requests** go to [Issues](https://github.com/lilubot/reflex-agent/issues).
- **Security reports** go through [private vulnerability reporting](https://github.com/lilubot/reflex-agent/security/advisories/new),
  never a public issue. [`SECURITY.md`](SECURITY.md) says what to include.

## Architectural Invariants

1. **Data-only rules**: Every reflex and flow is a `.md` file (`on:`, `match:`, `do:`, or `flow: 1`). Never add a code path that a reflex file could execute.
2. **Zero runtime dependencies**: Node built-in modules only in `src/` and `dist/`. Frontmatter parsing is hand-written; do not add YAML or external runtime packages (even Python bridges such as `src/hermes/` must stay stdlib-only).
3. **Contract-first changes**:
   - `src/types.ts` is the runtime contract (`KNOWN_HOSTS`, `LogRow`, etc.). Any change requires a clear reason in the commit message and an update to [`docs/SPEC.md`](docs/SPEC.md) in the same commit.
   - Behavioral changes must be pinned in `conformance/*.jsonl` (34 suites, 1,656 cases) before updating runtime code. Never edit an existing conformance expectation merely to make an implementation pass.
4. **Fail-open host boundary, fail-closed blocks**: Runtime handlers never throw into the host (`undefined` or exit `0` on internal error). OMP `tool_call` fails closed on exceptions, and `do: ask` on hosts without a verified confirmation UI fails closed to a block.
5. **Windows-first**: Use `node:path` everywhere, tolerate `\r\n` line endings in parsers and scripts, keep `conformance/*.jsonl` and `conformance/*.md` LF-only, and avoid bash-only logic in cross-platform code and tests.
6. **Temp isolation in tests**: Tests must run in isolated temp directories (`mkdtempSync`) and never touch the user's real `~/.reflex` or host config directories (`~/.claude`, `~/.codex`, `~/.pi`, `~/.omp`, `~/.gemini`, `~/.hermes`, `~/.openclaw`). Because Bun on POSIX resolves `os.homedir()` from `/etc/passwd` rather than `HOME`, always resolve home directories through `resolveOsHome(env)` (`src/hooks/constants.ts`) and redirect `REFLEX_HOME`, `HOME`, `USERPROFILE`, and host-specific config env vars in every test sandbox.

## Platform Seam & Adding a Host

New hook- and plugin-based harnesses integrate through the shared deep-module platform seam rather than duplicating engine or CLI code:

1. **Contracts & Rulebook**: Register the host slug in `KNOWN_HOSTS` (`src/types.ts`), `schemas/evidence-v1.schema.json`, `data/hosts.json`, and `conformance/hosts.jsonl`.
2. **Conformance first**: Add `conformance/<host>.jsonl` covering wire events, tool aliases, error flags, `ask`/block semantics, deferred injects, pause suppression, and malformed payloads; wire it into `test/conformance.test.ts` (`CORPORA` + replay driver).
3. **Host Dialect (`src/<host>/adapter.ts`)**: Define a `HookDialect` over `src/hooks/engine.ts` (`events`, `mapEvent`, `parseInput`, `isResultError`, `toolInputOptions`, `canVetoPrompt`, `canInjectPrompt`, `deferToolInject`, `noticesOnPromptOnly`, `formatOutcome`), using `runHookEngine` for subprocess stdin hooks or `runHookInput` (with `withAsyncLock` in `src/hooks/journal.ts`) for in-process async plugins.
4. **Safe Installer & Registry (`src/<host>/settings.ts`, `src/hosts/registry.ts`)**: Use `src/hooks/config-fs.ts` (`assertSafeDir`, `assertSafeFile`, `atomicWriteBytes`, `writeRawBackup`, `formatUnifiedDiff`) so installs/uninstalls are idempotent, support `--dry-run`, and refuse symlinks or malformed JSON before mutating disk. Register the descriptor in `HOST_REGISTRY` and add the slug to `HOST_ORDER` (`src/hosts/registry.ts`), and add CLI-hook hosts to `HOOK_CLI_TARGETS` (`src/hooks/cli.ts`, built to `dist/reflex-hook.js`) or split ESM bundles to `SPLIT_TARGETS` (`scripts/build.ts`).
5. **Shared-Fixture & E2E Tests**: Validate against the canonical rules and flow in `test/hosts/shared-fixture.ts` (including failure/edge cases, malformed inputs, version skew, and idempotent install/uninstall), plus cross-host assertions in `test/hosts/parity.test.ts` and `test/cli/init-hosts.test.ts`.

## Local Development

Requires Node >= 22, Bun >= 1.3, and `pnpm`.

```sh
pnpm install
pnpm check
```

`pnpm check` runs:
- `pnpm typecheck` (`tsc --noEmit`)
- `pnpm build` (`bun scripts/build.ts` emitting `dist/`, including `dist/reflex-cli.js`, `dist/reflex-hook.js`, and `dist/reflex-openclaw.js`)
- `pnpm test` (`bun test --timeout 30000`, including `conformance/*.jsonl`)

Additional verification checks:

```sh
REFLEX_REQUIRE_ARTIFACT=1 bun test --timeout 30000 test/omp/flow.test.ts test/cli/cli.test.ts
node dist/reflex-cli.js check . --json
```

## Packs, Skills, and Lab Boundary

- Built-in packs live under `packs/<name>/` with a valid [`pack.json`](schemas/pack.schema.json) manifest and regression cases in `conformance/packs.jsonl`.
- Research harnesses, A/B benchmarks, and live-stream experiments belong in the companion `reflex-lab` repository — do not import `lab/` modules or add Python/`uv` dependencies here.
- Keep documentation concrete and free of unverified performance claims or private environment paths (release exports are scanned for private paths before publishing).
