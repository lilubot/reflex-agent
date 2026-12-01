---
name: loop-on-ci
description: Watch PR checks and fix failures until green, using gh pr checks as the source of truth. Use when a PR needs to be iterated to green CI.
---

# Loop on CI

<!-- reflex:profile posture: strict; fact: ok-fail; freshness: ttl; ttl: 4t; director: true; bricks: flow, when-flow, ttl, director; triggers: loop-on-ci, watch pr, green ci; scope: pack; pointer-budget: 1400 -->

<!-- reflex:ignore -->
`gh pr checks` covers every PR-attached check; `gh run list` only covers GitHub Actions.

<!-- reflex:step name=resolve-pr command="gh pr view --json number,url,headRefName" idempotent=true body="Resolve the active PR and head branch via `gh pr view --json number,url,headRefName`." -->
1. Resolve the PR via `gh pr view --json number,url,headRefName`.

<!-- reflex:step name=inspect-checks command="gh pr checks --json name,bucket,state,workflow,link" idempotent=true body="Inspect check states with `gh pr checks --json name,bucket,state,workflow,link`." -->
2. Inspect checks before waiting: `gh pr checks --json name,bucket,state,workflow,link`.

<!-- reflex:step name=watch-checks command="gh pr checks --watch --fail-fast" idempotent=true body="Watch pending checks with `gh pr checks --watch --fail-fast` until green or first failure." -->
3. Watch pending checks via `gh pr checks --watch --fail-fast`.

## Guardrails

<!-- reflex:guard command="git commit --no-verify" when="flow:pack/loop-on-ci" action=block body="Never bypass git hooks with `--no-verify` while looping on CI." -->
- Never bypass hooks (`--no-verify`).
<!-- reflex:guard command="git merge" when="flow:pack/loop-on-ci" action=block body="Never merge main into the branch during CI watch; report conflicts or unrelated failures to Lead." -->
<!-- reflex:guard command="git rebase" when="flow:pack/loop-on-ci" action=block body="Never rebase main into the branch during CI watch; report conflicts or unrelated failures to Lead." -->
<!-- reflex:ignore -->
- Never merge or rebase main into the branch; if a failure is unrelated, report it to Lead and stop.

## Output

- Current CI status, failure summary, and PR URL once green.
