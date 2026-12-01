---
name: new-branch-and-pr
description: Create a fresh branch, complete the work, and open a draft pull request. Use when starting work that ships through a branch and PR.
---

# New branch and PR

1. Make sure the working tree is clean, or handle what's there explicitly.
2. Create a descriptive branch from the latest main.
3. Implement the change and its tests.
4. Commit focused changes and push the branch.
5. Open the PR as a draft: `gh pr create --draft --title "..." --body "..."`. Never open a ready-for-review PR, never mark it ready, never merge.

## Guardrails

- One change set per branch.
- Put verification notes (commands run and their output) in the PR body.

## Output

- Branch name
- PR summary and test notes
- Draft PR URL
