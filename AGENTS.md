# Reflex — agent notes

- A reflex is data (one `.md` file). The runtime is the only code. Never add a code path a reflex file could trigger.
- Zero runtime dependencies. Node builtins only. Hand-written frontmatter parser; no YAML lib.
- `src/types.ts` is the contract. Change it only with a reason in the commit message, and update `docs/SPEC.md` in the same commit.
- Runtime handlers never throw into the host: validate at load, return `undefined` on internal error. OMP `tool_call` fails closed on exceptions.
- Windows-first: `node:path` everywhere, CRLF-tolerant parsing, no bash in scripts that must run on Windows.
- Tests: `bun test` (root `test/`), temp dirs only, never the real `~/.reflex`. Package management: `pnpm`.
- One runtime: TypeScript (`src/`), hosting Claude Code (`src/claude-code/`), Codex CLI (`src/codex/`), Vanilla Pi (`src/pi/`), OMP (`src/omp/`), Antigravity (`src/antigravity/`), Hermes (`src/hermes/`), and OpenClaw (`src/openclaw/`). Behavior is pinned by `conformance/*.jsonl`; change a case there first, then make the runtime pass. Never edit an expectation to make an implementation pass.
- Check before claiming done: `pnpm check` (`pnpm typecheck`, `pnpm build`, `pnpm test`, plus any configured repo checks).
- Agent skills live in `.cursor/skills/`.
