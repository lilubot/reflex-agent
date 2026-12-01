---
name: targeted-tests
description: Run only the tests related to the files you changed. Use after editing code, before reporting results.
---

# Targeted tests

<!-- reflex:profile posture: strict; fact: ok-fail; freshness: ttl; ttl: 3t; bricks: flow, when-flow, comma-and, ttl, tdd-rail; triggers: targeted-tests, related tests, run tests; scope: pack; pointer-budget: 1400 -->

<!-- reflex:step name=changed-files command="git diff --name-only" idempotent=true body="List changed files via `git diff --name-only origin/main...HEAD` before selecting test targets." -->
1. Inspect changed files via `git diff --name-only origin/main...HEAD`.

<!-- reflex:step name=run-targeted command="bun test" idempotent=true body="Run `bun test <touched-or-matching-test-files>` and paste the exact output summary." -->
2. Run `bun test` on the touched or matching test files.

<!-- reflex:ignore -->
- Other repo runners (only when configured): `pnpm exec vitest related <files> --run`, `pnpm exec jest --findRelatedTests <files>`.

## Guardrails

<!-- reflex:guard command="git commit" when="flow:pack/targeted-tests#s1-changed-files" action=block body="Inspect changed files and run targeted tests before committing." -->
<!-- reflex:ignore -->
- If no related tests exist, say so explicitly and never claim tests pass without pasting command output.

## Output

- Command run and exact test output summary.
