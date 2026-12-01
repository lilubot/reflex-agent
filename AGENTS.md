# Reflex — agent notes

- A reflex is data (one `.md` file). The runtime is the only code. Never add a code path a reflex file could trigger.
- Zero runtime dependencies. Node builtins only. Hand-written frontmatter parser; no YAML lib.
- `src/types.ts` is the contract. Change it only with a reason in the commit message, and update `docs/SPEC.md` in the same commit.
- Runtime handlers never throw into the host: validate at load, return `undefined` on internal error. OMP `tool_call` fails closed on exceptions.
- Windows-first: `node:path` everywhere, CRLF-tolerant parsing, no bash in scripts that must run on Windows.
- Tests: `bun test` (root `test/`), temp dirs only, never the real `~/.reflex`. Package management: `pnpm`.
- One runtime: TypeScript (`src/`), hosting OMP (`src/omp/`) and Claude Code hooks (`src/claude-code/`, installed to `<REFLEX_HOME>/runtime/reflex-cc.js`). Behavior is pinned by `conformance/*.jsonl`; change a case there first, then make the runtime pass. Never edit an expectation to make an implementation pass.
- Check before claiming done: `pnpm check` (typecheck, test, OCR receipt and complex-workflow tooling via `uv`, build). `ci.yml` runs the same steps; both stay until a ratified workflow change drops them.
- Agent skills live in `.cursor/skills/`.
