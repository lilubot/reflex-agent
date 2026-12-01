# Why We Stopped Putting Rules in CLAUDE.md (And Measured 1,000+ Agent Runs Instead)

Instructions in `CLAUDE.md` and `AGENTS.md` are write-only memory. You add a paragraph after an agent ships broken code or pushes the wrong branch, watch it work for two sessions, and assume the problem is solved. Two weeks later the file is five hundred lines long, conditional exceptions bleed into unrelated tasks, and nobody can tell which sentence helps and which sentence quietly taxes every turn.

We built Reflex to move procedural behavior out of always-on prompt prose and into a small, verifiable runtime layer. Skills are what an agent knows; reflexes are what it does without thinking—and can prove it should.

Before treating any of this as settled design, we ran more than 1,000 preregistered controlled runs across Claude Haiku and Claude Sonnet, replayed 3,000-session and 1,145-session corpora, and audited real-session mining base rates. Some pieces worked cleanly. Others failed against our own preregistered bars and changed the architecture.

---

## The Failure Mode: Context Bleed and Unbounded Hooks

Prose rules fail in two opposite directions depending on where you put them:

1. **Always-on prompt rules leak across conditions.** In long sessions, turn-1 rules compete with diffs, logs, and stack traces. Worse, conditional rules written inline in a shared prompt file ("do X unless Y") trigger in runs where Y does not apply, or leak the exception into strict cases where it is forbidden.
2. **Naive shell hooks trap the agent.** The obvious replacement is a pre-tool regex script that blocks commands until something else happens. Without formal state-machine verification, a missing transition or compound shell wrapper (`env ...`, `git -C ...`, `cmd1 && cmd2`) either misses the call or traps the model in a dead end where every stop attempt is refused.

Reflex separates **declarative behavior data** (markdown files with strict frontmatter) from a **zero-dependency TypeScript runtime** (`node` built-ins only, hand-written frontmatter parser, no YAML library). A `.md` file is never executed; it cannot add a code path. The runtime parses rules and state flows at load time, verifies every flow statically before a single tool runs, evaluates signals deterministically at hook time, and measures outcomes with a held-out control arm.

---

## Grammar v1.1: Replacing Negative-Lookahead Regex Walls

Early reflex rules suffered from the same fragility as handwritten shell hooks: 200-character regexes trying to parse shell syntax and file paths with negative lookaheads.

In `v0.2.0`, Grammar v1.1 introduces four structural primitives in `src/core/parse.ts`, `src/core/cmd-match.ts`, and `src/core/glob.ts`:

- `cmd "..."`: argv-aware command matching that unwraps `nohup`, `time`, `builtin`, `command`, `env`, `sudo`, `sh -c` / `bash -c` (up to `MAX_SUBSHELL_DEPTH = 8`), and `git -C` / `-c` flags before matching tokens and `|` alternations.
- `path_glob:...`: linear-time segment dynamic programming with Windows/POSIX slash normalization (rejecting `***` and unclosed `[` at parse time).
- `unless:`: explicit exclusions evaluated at shell-segment granularity, so an exemption on the first segment of `cmd1 && cmd2` does not exempt `cmd2`.
- `args.<dotpath>~<regex>`: structured dot-path matching on MCP or tool argument objects (capped at 16 segments, rejecting `__proto__`, `constructor`, and `prototype`).

The practical difference is visible in the built-in [packs/](../packs/). Here is `packs/tdd-rail/block-impl-before-red.md` before and after Grammar v1.1:

```diff
--- a/packs/tdd-rail/block-impl-before-red.md
+++ b/packs/tdd-rail/block-impl-before-red.md
@@ -1,6 +1,7 @@
 ---
 on: tool
-match: tool~^(?:edit|write|ast_edit)$,path~^(?!.*(?:^|[\\/])(?:[^\\/]+\.(?:test|spec)\.[^\\/.]+|test_[^\\/]+\.py|[^\\/]+_test\.(?:py|go))$).*(?:^|[\\/])(?:src|lib|app)[\\/](?!(?:[^\\/]+[\\/])*(?:__tests__|__specs__)[\\/])
+match: tool~^(?:edit|write|ast_edit)$,path_glob:**/src/** | tool~^(?:edit|write|ast_edit)$,path_glob:**/lib/** | tool~^(?:edit|write|ast_edit)$,path_glob:**/app/**
+unless: path_glob:**/*.test.* | path_glob:**/*.spec.* | path_glob:**/test_*.py | path_glob:**/*_test.py | path_glob:**/*_test.go | path_glob:**/src/**/__tests__/** | path_glob:**/lib/**/__tests__/** | path_glob:**/app/**/__tests__/** | path_glob:**/src/**/__specs__/** | path_glob:**/lib/**/__specs__/** | path_glob:**/app/**/__specs__/**
 when: flow:pack/tdd-child, !flow:pack/tdd-child#green
 do: block
 ---
```

And `packs/ship-director/gate-ship-director.md`:

```diff
--- a/packs/ship-director/gate-ship-director.md
+++ b/packs/ship-director/gate-ship-director.md
@@ -1,6 +1,6 @@
 ---
 on: tool
-match: tool~^bash$,command~(?:^|[\n;&|(])[ \t]*(?:git(?:[ \t]+(?:(?:-[cC][ \t]+|--(?:git-dir|work-tree|namespace|config-env|attr-source|super-prefix)[\t =])(?:'[^'\n]*'|"[^"\n]*"|[^\s;&|]+)|-[pP]|--[^\s;&|]+))*[ \t]+push|gh[ \t]+pr[ \t]+(?:create|merge|ready))\b
+match: cmd "git push",tool~^bash$ | cmd "gh pr create|merge|ready",tool~^bash$
 when: flow:pack/ship-director, !flow:pack/ship-director#ship
 do: block
 ---
```

Every regex that remains in a `field~regex` or `args.<dotpath>~regex` matcher passes through a bounded Thompson NFA and Product-NFA (`G²`) ReDoS validator (`src/core/nfa.ts`) at load time (`MAX_CHAR_STATES = 512`, `MAX_THOMPSON_NODES = 2048`, `MAX_PRODUCT_VISITS = 8192`). Patterns with quadratic or exponential backtracking are rejected before they ever see tool output, and runtime matching caps every field at `20,000` characters (`INPUT_CAP`).

Role and environment scoping follow the same rule: `when: kind:<role>`, `when: model~<regex>`, and `when: env:<name>` gate rules and flows against optional `profiles.json` role definitions (project `.reflex/profiles.json` requires SHA-256 hash trust, while user `<home>/profiles.json` is auto-trusted).

---

## Verified Flows (`E1`–`E7`): Guarantees Before Execution

Single-shot rules prevent isolated mistakes, but real engineering gates—like "edits clear only after a standalone test pass, not a compound shell command" (`packs/verify-latch/verify-latch.md`) or "implement only after observing a red test, then typecheck, preflight, and ship" (`packs/ship-director/ship-director.md`)—are multi-step workflows.

A Reflex `flow: 1` document declares typed finite-domain `## facts`, guarded steps (`when:`), tool actions (`act:`) or observations (`read:`), `ok:`/`fail:` transitions, `FACT name=value` blocks, optional `ttl:` expiration, and parameterized subroutines (`run: pack/child(key=value)`).

Before any flow enters an active session, `src/core/flow.ts` runs exhaustive breadth-first verification over the reachable state space against hard bounds (`MAX_STEPS = 32`, `MAX_FACTS = 16`, `MAX_VALUES = 16`, `MAX_SPACE = 262,144` states, `MAX_TRANSITIONS = 4,194,304` pre-edge transitions, subroutine stack depth `2` across at most `32` resolved definitions):

| Check | Property Verified | What It Prevents |
|---|---|---|
| `E1` | Structural validity, resource caps, `source:` ownership, parameter types | State explosion, malformed `when:`/`ok:`/`fail:` syntax, stack depth > 2 |
| `E2` | Total step guard coverage (`currentStep() !== undefined`) | Mid-flow deadlocks where no step matches the current facts |
| `E3` | Step reachability (`perStep[step] > 0`) | Dead steps that can never execute |
| `E4` | Terminal reachability over **`act:` edges only** | Dead ends masked by `read:` loops, free-fact escape hatches, or `ttl:` expiry |
| `E5` | `## never` safety invariants across all reachable states | Entering forbidden combinations (such as shipping while verification is stale) |
| `E6` | Acyclic `run:` subroutine call graph | Mutual recursion between parent and child flows |
| `E7` | Child terminal reachability and branch coverage | Parent branches waiting on child return outcomes (`done`/`wait`/`user`) that the child can never emit |

The `E4` detail matters in practice: `read:` transitions, free-fact escape hatches, and `ttl:` expirations are excluded from the `E4` least-fixpoint check. A flow cannot pass verification by hoping a timer expires or an external fact happens to change; the agent must have an observable `act:` path to a terminal state (`done`, `wait`, or `user`).

Two CLI commands expose this directly:

- `reflex compile <SKILL.md>` deterministically lowers structured procedural markdown into a `state: shadow` verified flow, a Mermaid diagram, and a thin-pointer `SKILL.md` (zero LLM calls).
- `reflex flow graph <flow.md>` emits `stateDiagram-v2` (or `flowchart`) output for any flow, expanding nested `run:` subroutines such as `packs/ship-director/ship-director.md` (`32` reachable states, `123` transitions, `0` errors).

---

## One Core, Four Hosts: In-Process Extensions vs. Process-per-Hook

Coding-agent hosts do not share an extension model. Some run extensions in-process across a session; others spawn a fresh subprocess per hook event. Reflex splits the runtime cleanly along that boundary (`docs/SPEC.md`):

- **Pure Core (`src/core/`)**: Frontmatter parser, Grammar v1.1 evaluator, `E1`–`E7` static verifier, `pack.json` dependency resolver, `profiles.json` loader, and `data/hosts.json` capability matrix.
- **Host-Neutral Flow Runtime (`src/runtime/`)**: Stateful flow engine (`flow-runtime.ts`, `resolve.ts`, `session-store.ts`) with zero host-SDK imports. Host integrations attach through `HostProvider` (`src/types.ts`), where `exemptTool` and `beforeBlock` fail **closed** on timeout/error (`3,000 ms` bound) and `enrichRefusal` fails **open** while preserving `— reflex <scope>/<id>` attribution. `FlowRunSnapshot.ext` carries host-specific extension state across reloads.
- **Process-per-Hook Engine (`src/hooks/`)**: Append-only session journal replay under directory locks, holdout evaluation, flow binding, and incremental verdict cursors.

Four hosts ship on day one:

| Host | Runtime Mode | Adapter & Key Dialects |
|---|---|---|
| **Claude Code** | Process-per-hook (`reflex-cc.js`) | Tool aliases (`Bash`→`bash`, `Write`/`Edit`/`MultiEdit`→`edit`), `PostToolUseFailure`, `PreToolUse` `ask`, backup-protected idempotent `~/.claude/settings.json` merger/unmerger |
| **OpenAI Codex CLI** | Process-per-hook (`reflex-hook.js`) | Tool aliases (`shell`/`exec_command`→`bash`, `apply_patch`→`edit`), `PostToolUse`, exit code `2` + stderr block path, deferred `systemMessage` notices, `hooks.json` + optional `.codex-plugin/plugin.json` |
| **Vanilla Pi** | In-process (`reflex-pi.js`) | Stock Pi extension API (`agent_before_settle`/`agent_end`, `{ action: "handled" }`, 2-arg `setLabel` guard) |
| **OMP (Oh My Pi)** | In-process (`reflex.js`) | Background `async-result` intake, `getClaim` for `key:` flows, branch/fork session entries |

Security boundaries are enforced at load and install time: repository-local `.reflex/*.md` and `.reflex/profiles.json` load only after explicit SHA-256 approval (`reflex trust`), third-party packs installed via `reflex add` are quarantined to `state: shadow` regardless of what their frontmatter requests, and runtime handlers never throw unhandled exceptions into the host.

---

## Measured Self-Learning: Holdout, Verdicts, and Tombstones

If a rule is wrong or redundant, it should leave the system automatically rather than lingering in a prompt file forever. Reflex tracks rule utility with three mechanisms (`src/loop/`):

1. **Shadow Admission (`state: shadow`)**: Newly mined, compiled, and third-party rules log when they *would* have fired without modifying host behavior. Rules mined from logs require at least `2` distinct writer sessions (`ADMIT_SESSIONS = 2`), `<= 10%` false matches on success output (`ADMIT_SUCCESS_SHARE = 0.1`), and `>= 60%` failure share for prevention rules (`PREVENT_FAIL_SHARE = 0.6`).
2. **20% Deterministic Holdout (`holdout: 0.2`)**: Active learned injects and learned `on: stop` blocks hash `(session, rule.hash)` with SHA-256 to withhold delivery in `20%` of sessions, creating a local control arm.
3. **Permanent Tombstones Across Log Rotation**: When `outcomeVerdict` (`outcomeMinSamples = 5`) finds that treated sessions recover no better than control—or that followed suggestions fail more than they succeed (`followedFail > followedOk`)—the rule is deleted and its identity is written as a `verdict` row. Before rotating or pruning `16 MiB` JSONL log segments (`MAX_LOG_BYTES = 16 MiB`, `MAX_LOG_FILES = 4`), `src/loop/log.ts` extracts all `verdict` rows into `<home>/tombstones.json` under a directory lock so a retired rule identity cannot resurrect after rotation.

---

## What 1,000+ Preregistered Runs Actually Showed

Every figure below comes from preregistered experiments and corpus replays run during development. We include the negative results alongside the wins because they shaped `v0.2.0` just as strongly.

| Study | Scale & Model | Measured Result | Honest Caveat / What Did *Not* Work |
|---|---|---|---|
| **`cc-workflow` W7** (timing vs. text revision) | `480` runs, Claude Haiku (`$4.28`, `0` infra errors) | `reflex-v4` **93/96** vs. `compact-v4` **82/96** (**+11.5 pts**, 95% CI `[+1.0, +25.0]`, cost ratio `1.009`). Static arms leaked carry exceptions into `35%–65%` of strict traps; Reflex leaked **0/56**. | **H2 not shown**: timed `compact-inject` (`85/96`) did not clearly beat static `compact-v4` (`82/96`). Flow-only without injects scored **47/96** (missed `48/48` carry cases). |
| **`cc-workflow` W8** (scoping vs. delivery) | `576` runs, Claude Haiku (`$5.16`, `0` infra errors) | Inline `compact` leaked exceptions in **28%** (`36/114` trap decisions, `49/72` strict). Scoped arms leaked **0/378** (`0%`). `compact-gated` scored `70/72` strict (**+29.2 pts**); `reflex-v4` hit **143/144** (`72/72` strict, `71/72` carry). | **Scoping, not delivery, was the primary lever**: a well-gated static `CLAUDE.md` section (`compact-scoped` `71/72`) matched timed injects (`compact-gated` `70/72`). |
| **Skill Decompiler G1d** (`compile`) | `120` runs, Claude Haiku, Node `26.12.0` (`$0.61`) | **PASS**: **58/60** treatment vs. **60/60** control at **28.4%** total tokens (`rollout`: `85k` vs. `683k–792k` tokens; median turns `5` vs. `36.5–42`). | **G1–G1c failed first**: v0 decompiler (`51/80`) would have false-blocked `48/77` passing runs; G1c failed (`52/60`) because its check grepped Node 22 TAP output that changed on Node 26; `2/20` `i18n-key` runs still refused to commit after 3 stop blocks. |
| **Phase C Pruning** (Haiku + Sonnet) | `1,920` Haiku runs (`$17.13`) + `192` Sonnet runs (`$18.04`) | Removing 6 NO-OP prose rules cut instruction size by **37%** (`1,287 → 808 B`), saved **5.6% cost** on Haiku (`115/120` strict, `118/120` carry vs. `114/120`, `116/120`) and **5.5% cost** on Sonnet (`48/48` strict, `47/48` carry vs. `44/48`). | Refused tool calls rose (`60 → 215` Haiku, `24 → 64` Sonnet), and models recovered every time. Deterministic runtime checks carried the load—prose restating those checks was pure overhead. |
| **Cross-Project Distillation** | `3,000`-session OMP corpus + `1,145`-session rerun | `3,000` corpus: **8/24** rules admitted; on unseen sessions **26% helpful** (`41/159`, `0` wrong, `11%` errors covered). `1,145` rerun: **3/5** admitted on split 1 → **55% helpful** (`48/87`, `0` wrong, `145` failed calls saved, `35%` errors covered) on split 2. | Deterministic single-project fix mining was **1% helpful** (`113/10,277` fires). User-correction mining hit **567 fires / 0 helpful** before `>= 2`-session gating. Adding 15 extra brief-written rules yielded `0` helpful, `1` wrong. |
| **`cc-tickets` K1–K2** (second task family) | `341` runs incl. pilots (`$4.86`) | Measured overhead boundary where Haiku already follows a fixed checklist (`30/30` baseline). | **0 violations prevented** across `122` shadow runs, **+3% to +7% cost**, and hard stop gates amplified rare unseeable edge cases (`5` abandoned tickets vs. `1` slip; led directly to `fail:` flow support). |
| **Base-Rate Mining BR1 & BR2** | `206` main sessions (BR1) + `868` subagent sessions (BR2) | Real-session yield of unattended single-session failure mining (`W = 1` in BR1; `W = 4` in BR2). | **Both failed** preregistered bar `W >= 5`. `44%–54%` of proposals edited code, tests, or docs outside Reflex's reach; `3/4` written files in BR2 were always-on prompt injects (`0` tool-time rules after post-BR2 fix). |
| **Live Claude Code Acceptance** | `25` scenarios × `3` repeats (`$0.112`) | **75/75 pass** (`105s` wall time) against live Claude Code hooks. | Requires isolated hook timing and `PostToolUseFailure` parity; no live acceptance check substitutes for `E1`–`E7` static verification. |

Three operational conclusions fell out of these numbers:

1. **Deterministic checks beat duplicate prose.** When a runtime gate catches bad edits or premature commits, repeating the rule in `CLAUDE.md` buys nothing and costs tokens (`Phase C`: `-37%` prose, `-5.5%` to `-5.6%` cost).
2. **Do not enforce workflows the model already obeys.** Adding a flow where baseline compliance is already `100%` adds latency and cost (`+3%–7%` in `cc-tickets`) without preventing failures.
3. **Mine across projects, not from isolated single-session errors.** Single-session mining failed its own base-rate bar twice (`BR1`, `BR2`), whereas clustering recurring tool errors across sessions and gating them with a held-out replay reached `55%` helpfulness with `0` wrong fires.

---

## Try It in 30 Seconds

Three offline, self-verifying Node scripts in [docs/demos/](demos/README.md) run the `verify-latch` flow, `reflex compile` + `reflex flow graph`, and shadow-quarantined `reflex add` + `reflex report` inside isolated temporary directories:

```bash
pnpm install && pnpm build
node docs/demos/run-all.mjs
```

To inspect your own project without modifying any host configuration:

```bash
reflex init --host auto --dry-run --json
reflex check --json
reflex trace --event tool --tool bash --command "git push --force" --json
```

See [README.md](../README.md) for installation across all four hosts and [docs/SPEC.md](SPEC.md) for the complete grammar, flow verification, and telemetry contracts.
