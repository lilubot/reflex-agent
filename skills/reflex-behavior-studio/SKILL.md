---
name: reflex-behavior-studio
description: Audit, upgrade, and compile Markdown agent skills into Reflex-grade flows and composable packs using declarative directives, brick stacking, and closed-loop shadow-safety replay. Use when designing, upgrading, compiling, or tuning Reflex skills and packs.
---

# Reflex Behavior Studio

<!-- reflex:profile posture: shadow-guided; fact: ok-fail; freshness: reentry; subagent: inherit; triggers: reflex-behavior-studio, upgrade skill, compile skill, reflex skill; scope: pack; pointer-budget: 1400 -->

Upgrade prose skills into deterministic, observable Reflex workflows and verified `state: shadow` packs.

## Authoring Rules

- Separate trigger scope cleanly in frontmatter `name:` and `description:`.
- Replace vague checks with observable shell commands or `<!-- reflex:step ... -->` declarations (`--test-reporter=tap`, `exit 0`, or structured tool/path proofs).
<!-- reflex:ignore -->
- Replace fragile inline prose conditionals ("if X then never Y") with `<!-- reflex:guard ... -->` or `<!-- reflex:rule ... -->` scoped via `when: flow:<scope>/<id>#<step>`.
- Move lengthy examples and background knowledge into `references/` (`references/directives.md`, `references/brick-playbook.md`, `references/closed-loop.md`) so the thin pointer `SKILL.md` stays lean.

## Workflow

<!-- reflex:step name=compile-skill command="reflex compile" idempotent=true body="Compile the target skill deterministically (`reflex compile <skill-path> --deterministic`) to inspect coverage, unobservable steps, and shadow safety." -->
1. **Compile & Audit Baseline**: Run `reflex compile <skill-path> --deterministic --out <out-dir> --json` to inspect `coveragePct`, `unobservableSteps`, `inlineConditionalRisks`, and `residualRatio`, then refine directives per `references/directives.md` and `references/brick-playbook.md`.

<!-- reflex:step name=flow-check command="reflex check --scope pack" idempotent=true body="Validate compiled flow inventories and multi-flow Director stacks with `reflex check --scope pack`." -->
2. **Static Verification**: Run `reflex check --scope pack <out-dir> --json` and `reflex flow graph <out-dir>/<flow>.md --json` to verify zero `E1`–`E7` errors, clean `scrub` / `machinePathProblem`, and valid `body-tokens=<N>` provenance.

<!-- reflex:step name=replay-tune command="reflex trace" idempotent=true body="Run `reflex trace` and `reflex tune` replay audits to confirm zero false blocks before promotion." -->
3. **Closed-Loop Replay & Tuning**: Run `reflex trace --trace <trace.jsonl> --dir . --json` and `reflex tune --offline --flow <out-dir> --runs <runs-dir> --json` per `references/closed-loop.md` (zero false blocks on valid trajectories, divergence audit, no-op pruning) before explicit promotion from `state: shadow`.

## Guardrails

<!-- reflex:guard command="gh pr merge" when="flow:pack/reflex-behavior-studio" action=block body="Never auto-promote or merge unverified compiled packs; keep compiled outputs in `state: shadow` until replay passes." -->
- Never promote a compiled pack to `state: active` without passing two-pass shadow safety and `reflex check --scope pack`.
<!-- reflex:ignore -->
- Never pass a directory to `node --test` (fails on Node 22); name explicit test files or pass `--test-reporter=tap` when parsing TAP lines.
