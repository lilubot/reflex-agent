---
name: fix-ci
description: Find failing PR checks, read their logs, and apply focused fixes. Use when a branch or PR's CI is failing.
---

# Fix CI

1. Resolve the active PR and run `gh pr checks --json name,bucket,state,workflow,link`.
2. Take the first failing job and extract the first actionable error. Use `gh run view <run-id> --log-failed` for GitHub Actions; otherwise follow the check link to find the failing command or service.
3. Apply the smallest safe fix.
4. Push, re-run `gh pr checks`, and repeat until green.

## Guardrails

- Fix one actionable failure at a time.
- Prefer minimal, low-risk changes over refactors.
- `gh pr checks` is the source of truth for overall CI state.

## Output

- Failing job and root error
- Fixes applied, in order
- Current CI status and next action
