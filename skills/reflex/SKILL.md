---
name: reflex
description: Set up Reflex across Claude Code, Codex CLI, Vanilla Pi, OMP, Antigravity, Hermes Agent, and OpenClaw, author Grammar v1.1 rules and Flow v1 workflows, compile SKILL.md files into shadow flows, and self-verify with reflex check and reflex trace.
---

# Reflex

Reflex enforces declarative guardrails and step-gated workflows from plain `.md` files with zero runtime dependencies. Hand-written project files live in `.reflex/*.md` and require explicit hash approval before acting; third-party packs installed via `reflex add` are forced to `state: shadow`.

## 1. Detect and Initialize Hosts

Inspect planned hook or extension changes first, then apply non-interactively:

```sh
reflex init --host auto --dry-run --json
reflex init --host auto --yes --json
reflex status . --json
```

All commands emit `{ ok, ... }` with `--json` and exit `0` on success, `1` on validation or runtime failure, and `2` on CLI usage errors. Never pass `--home` to `reflex check`; set `REFLEX_HOME` instead.

## 2. Author Rules and Flows

Use Grammar v1.1 matchers (`cmd "..."`, `path_glob:`, `args.<dotpath>~`) and `unless:` instead of fragile raw regexes:

```markdown
---
on: tool
match: cmd "npm" | cmd "npx"
unless: cmd "npm --version"
do: block
when: has:package.json
---
Use `pnpm` or `pnpm dlx` in this repository.
```

Reference `llms.txt` for the complete list of valid frontmatter keys, event `MATCH_FIELDS`, `when:` clauses (`has:`, `remote~`, `failed`, `sub`, `flow:`, `!flow:`, `kind:`, `model~`, `env:`), Flow v1 step keys, `profiles.json`, and `pack.json`.

## 3. Self-Verify Before Finishing

Every rule or flow change must pass static validation, a positive hit trace, a negative non-hit trace, and hash trust approval:

```sh
reflex trust . --yes --json
reflex check . --json
reflex trace --event tool --tool bash --command "npm install" --dir . --json
reflex trace --event tool --tool bash --command "pnpm install" --dir . --json
```

For flows, inspect the verified state machine (`E1`–`E7`) as Mermaid:

```sh
reflex flow graph .reflex/my-flow.md --json
```

## 4. Compile Skills and Manage Packs

Compile an existing `SKILL.md` deterministically into `state: shadow` flows and rules:

```sh
reflex compile path/to/SKILL.md --deterministic --out ./compiled --json
reflex check --scope pack ./compiled --json
```

Install built-in or shareable packs (third-party packs always install as `state: shadow`):

```sh
reflex add node-pnpm --dry-run --json
reflex add node-pnpm --yes --json
reflex pack verify --json
```
