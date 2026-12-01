---
name: new-branch-and-pr
description: Create a fresh branch, complete the work, and open a draft pull request. Use when starting work that ships through a branch and PR.
---

# New branch and PR

<!-- reflex:profile posture: strict; fact: ok-fail; freshness: ttl; ttl: 4t; director: true; subagent: verify-rail; bricks: flow, when-flow, comma-and, ttl, director, subagent; triggers: new-branch-and-pr, draft pr, new branch; scope: pack; pointer-budget: 1400 -->

<!-- reflex:step name=check-tree command="git status --short" idempotent=true body="Verify the working tree status with `git status --short` before branching." -->
1. Run `git status --short` to inspect the working tree.

<!-- reflex:step name=create-branch command="git checkout -b" idempotent=false body="Create a descriptive branch from latest main with `git checkout -b <branch>`." -->
2. Create a descriptive branch with `git checkout -b`.

<!-- reflex:step name=implement-change tool="edit|write|ast_edit" path="^(?:src|test)/" idempotent=false body="Implement the change and its tests under `src/` and `test/`." -->
3. Implement the change and its tests.

<!-- reflex:step name=verify-tests command="bun test" idempotent=true body="Run `bun test` to verify changes pass before committing and opening a draft PR." -->
4. Run `bun test` to verify the implementation.

<!-- reflex:step name=commit-and-push command="git commit" idempotent=false body="Commit focused changes (`git commit`) and push the branch." -->
5. Commit focused changes and push the branch.

<!-- reflex:step name=open-draft-pr command="gh pr create --draft" requires="--draft" idempotent=false body="Open the PR as a draft via `gh pr create --draft --title \"...\" --body \"...\"`." -->
6. Open the PR as a draft: `gh pr create --draft`.

## Guardrails

<!-- reflex:guard command="gh pr create" unless="--draft" when="flow:pack/new-branch-and-pr" action=block body="Never open a ready-for-review PR; always pass `--draft`." -->
<!-- reflex:guard command="gh pr ready" when="flow:pack/new-branch-and-pr" action=block body="Never mark the PR ready during `new-branch-and-pr`." -->
<!-- reflex:guard command="gh pr merge" when="flow:pack/new-branch-and-pr" action=block body="Never merge the PR during `new-branch-and-pr`." -->
- Never open a ready-for-review PR, never mark it ready, never merge.

## Output

- Branch name, PR summary, test notes, and draft PR URL.
