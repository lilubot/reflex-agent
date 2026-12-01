# Contributing to Reflex

Reflex is a zero-dependency TypeScript runtime that loads plain Markdown guardrails and verified workflows across Claude Code, OpenAI Codex CLI, Vanilla Pi, and OMP.

Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md). Report security issues privately as described in [`SECURITY.md`](SECURITY.md).

## Architectural Invariants

1. **Data-only rules**: Every reflex and flow is a `.md` file (`on:`, `match:`, `do:`, or `flow: 1`). Never add a code path that a reflex file could execute.
2. **Zero runtime dependencies**: Node built-in modules only in `src/` and `dist/`. Frontmatter parsing is hand-written; do not add YAML or external runtime packages.
3. **Contract-first changes**:
   - `src/types.ts` is the runtime contract. Any change requires a clear reason in the commit message and an update to [`docs/SPEC.md`](docs/SPEC.md) in the same commit.
   - Behavioral changes must be pinned in `conformance/*.jsonl` (31 suites, 1,616 cases) before updating runtime code. Never edit an existing conformance expectation merely to make an implementation pass.
4. **Fail-open host boundary, fail-closed blocks**: Runtime handlers never throw into the host (`undefined` on internal error). OMP `tool_call` fails closed on exceptions.
5. **Windows-first**: Use `node:path` everywhere, tolerate `\r\n` line endings in parsers and scripts, and avoid bash-only logic in cross-platform code and tests.
6. **Temp isolation in tests**: Tests must run in isolated temp directories (`mkdtempSync`) and never touch the user's real `~/.reflex` or host config directories.

## Local Development

Requires Node >= 22, Bun >= 1.3, and `pnpm`.

```sh
pnpm install
pnpm check
```

`pnpm check` runs:
- `pnpm typecheck` (`tsc --noEmit`)
- `pnpm build` (`bun scripts/build.ts` emitting `dist/`)
- `pnpm test` (`bun test --timeout 30000`, including `conformance/*.jsonl`)

Additional verification checks:

```sh
REFLEX_REQUIRE_ARTIFACT=1 bun test --timeout 30000 test/omp/flow.test.ts
node dist/reflex-cli.js check . --json
```

## Packs, Skills, and Lab Boundary

- Built-in packs live under `packs/<name>/` with a valid [`pack.json`](schemas/pack.schema.json) manifest and regression cases in `conformance/packs.jsonl`.
- Research harnesses, A/B benchmarks, and live-stream experiments belong in the companion `reflex-lab` repository — do not import `lab/` modules or add Python/`uv` dependencies here.
- Keep documentation concrete and free of unverified performance claims or private environment paths (release exports are scanned for private paths before publishing).
