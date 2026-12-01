---
on: tool
match: cmd "git push|reset|clean|rebase",tool~^bash$ | cmd "rm|mv|chmod|kubectl",tool~^bash$ | cmd "terraform apply",tool~^bash$
when: flow:pack/quarantine-latch
do: ask
---

Quarantine latch is active: confirm this state-changing shell command before executing.
