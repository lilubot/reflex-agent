---
on: tool
match: cmd "gh pr create|merge|ready",tool~^bash$ | cmd "git tag",tool~^bash$ | cmd "npm|pnpm publish",tool~^bash$
when: flow:pack/pr-release-gate, !flow:pack/pr-release-gate#publish
do: block
---

Release subroutine is running preflight checks. Complete clean-tree and test/build verification before creating a PR, tagging, or publishing.
