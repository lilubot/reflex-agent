---
on: tool
match: cmd "git commit|push|tag",tool~^bash$ | cmd "gh pr create|merge|ready",tool~^bash$ | cmd "npm|pnpm publish",tool~^bash$
when: flow:pack/verify-latch#verify
do: block
---

Verification latch is armed: code changed since the last passing check. Run the test suite and see it pass before committing, pushing, tagging, or publishing.
