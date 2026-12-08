# Security Policy

## Trust Model

Reflex separates declarative rule files from the TypeScript runtime (`src/`):

- **Data-only `.md` files**: Reflexes and flows are parsed by a hand-written frontmatter parser (`src/core/parse.ts`, `src/core/flow.ts`). They cannot execute code, import modules, or spawn processes.
- **Regex safety**: Deterministic matchers are capped at 300 characters (`INPUT_CAP = 20,000` UTF-16 code units) and validated by a bounded Thompson NFA compiler (`src/core/nfa.ts`) to prevent catastrophic backtracking (ReDoS).
- **Project scope requires explicit hash approval**: Files under `<repo>/.reflex/*.md` and `<repo>/.reflex/profiles.json` are skipped on load until their SHA-256 content hashes are approved in `<home>/trust.json` (`reflex trust`). Editing a file changes its hash and invalidates prior approval.
- **Home-owned scopes**: `<home>/*.md` (`user`), `<home>/packs/<name>/*.md` (`pack`), and `<home>/learned/_harness/*.md` (`harness`) live under `REFLEX_HOME` (default `~/.reflex`) and are auto-trusted.
- **Third-party pack quarantine**: `reflex add` forces third-party packs to `state: shadow`, verifies `pack.json` manifests and SHA-256 digests, checks flows (`E1`–`E7`) and precision corpora, and records provenance in `<home>/registry.json`.
- **Fail-closed tool guards**: Runtime handlers never throw into the host; an exception inside an OMP `tool_call` guard fails closed (blocks the call).

## Known Limits and Operational Hygiene

- **Not a kernel sandbox**: `cmd "..."`, `path_glob:`, and `subagent-bind` (`outside~`) inspect tool arguments and paths at hook boundaries; shell scripts invoked indirectly (`bash script.sh`) or external clients outside the host are not intercepted.
- **Local logs are sensitive**: `<home>/log/*.jsonl` records bounded tool inputs and outputs (capped at 300 UTF-16 units) with heuristic credential redaction (`conformance/scrub.jsonl`). Arbitrary secrets can still remain; never publish raw logs, and treat `<home>/log/` as private. `reflex pause` stops actions, not logging.
- **Local LLM judge is opt-in**: `match: llm:` is disabled by default (`llmJudgeEnabled: false`). When enabled in `<home>/config.json`, requests are restricted to loopback HTTP (`127.0.0.1` or `[::1]`) with bounded timeouts, no proxy/redirects, and no credential access.

## Reporting a Vulnerability

Do not open public issues with exploit details or sensitive logs. Report security issues privately via GitHub Security Advisories at `https://github.com/lilubot/reflex-agent/security/advisories/new`. Include the Reflex version (`reflex --version`), host adapter (`claude-code`, `codex`, `pi`, `omp`, `antigravity`, `hermes`, or `openclaw`), minimal reproduction steps, and expected vs. observed behavior.
