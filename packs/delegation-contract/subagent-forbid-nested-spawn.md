---
on: tool
match: tool~^(?:task|agent)$
when: sub, flow:pack/subagent-verify-rail#check
do: block
---

Subagent verification rail active: verify your own edits with tests or typecheck before spawning nested subagent tasks.
