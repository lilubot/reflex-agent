---
name: get-pr-comments
description: Fetch and summarize review comments on the active pull request. Use when you need an actionable list of PR feedback.
---

# Get PR comments

<!-- reflex:profile posture: shadow-guided; fact: source; freshness: ttl; ttl: 3t; subagent: read-only; bricks: flow, ttl, subagent; triggers: get-pr-comments, pr comments, review feedback; scope: pack; pointer-budget: 1400 -->

<!-- reflex:step name=resolve-pr command="gh pr view --json number,url" read-only=true idempotent=true body="Resolve the active PR via `gh pr view --json number,url`." -->
1. Resolve the active PR with `gh pr view --json number,url`.

<!-- reflex:step name=fetch-comments command="gh pr view --comments" read-only=true idempotent=true body="Fetch discussion comments with `gh pr view --comments`." -->
2. Fetch discussion comments using `gh pr view --comments`.

<!-- reflex:step name=fetch-inline command="gh api --paginate" read-only=true idempotent=true body="Fetch all paginated inline review comments via `gh api --paginate`." -->
3. Fetch all inline review comments with `gh api --paginate repos/{owner}/{repo}/pulls/<number>/comments`.

## Output

- Grouped feedback summary and action list ordered by priority.
