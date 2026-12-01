---
name: get-pr-comments
description: Fetch and summarize review comments on the active pull request. Use when you need an actionable list of PR feedback.
---

# Get PR comments

1. Resolve the active PR: `gh pr view --json number,url`.
2. Fetch discussion comments with `gh pr view --comments` and all inline review comments with `gh api --paginate repos/{owner}/{repo}/pulls/<number>/comments`; pagination prevents silently dropping feedback after the first page.
3. Group feedback by severity and actionability.

## Output

- Grouped feedback summary
- Action list ordered by priority
- Open questions that still need clarification
