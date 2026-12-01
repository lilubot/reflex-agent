---
name: loop-on-ci
description: Watch PR checks and fix failures until green, using gh pr checks as the source of truth. Use when a PR needs to be iterated to green CI.
---

# Loop on CI

`gh pr checks` covers every PR-attached check; `gh run list` only covers GitHub Actions.

1. Resolve the PR: `gh pr view --json number,url,headRefName`.
2. Inspect checks before waiting: `gh pr checks --json name,bucket,state,workflow,link`.
3. Diagnose any failures first (`gh run view <run-id> --log-failed` for GitHub Actions).
4. If checks are pending, `gh pr checks --watch --fail-fast`.
5. After each push, re-run step 2 (the check set can change) and repeat until green.

## Guardrails

- Scope each fix to one failure cause.
- Never bypass hooks (`--no-verify`).
- Never merge or rebase main into the branch. If a failure is unrelated to the PR, looks fixed on main, or the branch has conflicts, report the conflict or status to Lead and stop.
- Flaky failure: retry once, then report the flake evidence.

## Output

- Current CI status
- Failure summary and fixes applied
- PR URL once green, or the blocker reported to Lead
