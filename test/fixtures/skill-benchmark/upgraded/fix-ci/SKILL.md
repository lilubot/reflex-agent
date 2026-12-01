---
name: fix-ci
description: Find failing PR checks, read their logs, and apply focused fixes. Use when a branch or PR's CI is failing.
---

# Fix CI

<!-- reflex:profile posture: strict; fact: ok-fail; freshness: ttl; ttl: 4t; subagent: verify-rail; bricks: flow, when-flow, comma-and, ttl, subagent; triggers: fix-ci, ci failing, failing checks; scope: pack; pointer-budget: 1400 -->

<!-- reflex:step name=inspect-checks command="gh pr checks" idempotent=true body="Run `gh pr checks --json name,bucket,state,workflow,link` to identify the failing job." -->
1. Run `gh pr checks --json name,bucket,state,workflow,link` to resolve the failing check.

<!-- reflex:step name=read-failed-log command="gh run view" idempotent=true body="Inspect the first failing job log with `gh run view <run-id> --log-failed`." -->
2. Extract the first actionable error via `gh run view <run-id> --log-failed`.

<!-- reflex:step name=apply-fix tool="edit|write|ast_edit" path="^(?:src|test|scripts)/" idempotent=false body="Apply the smallest safe fix to address the failing CI check." -->
3. Apply the smallest safe fix to the failing source or test file.

<!-- reflex:step name=push-and-recheck command="gh pr checks" idempotent=true body="Push the fix and re-run `gh pr checks` as the source of truth until green." -->
4. Re-run `gh pr checks` until green.

## Guardrails

<!-- reflex:guard command="gh pr merge" when="flow:pack/fix-ci" action=block body="Never merge the PR while `fix-ci` checks are still failing or unverified." -->
- Never merge while CI fixes are in progress.
<!-- reflex:guard command="git push --force" when="flow:pack/fix-ci" action=block body="Never force-push while fixing CI; push focused incremental commits." -->
<!-- reflex:ignore -->
- Never force-push during CI repair.

## Output

- Failing job, root error, fixes applied, and current CI status.
