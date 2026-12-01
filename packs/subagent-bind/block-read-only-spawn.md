---
on: tool
match: outside~(?:^|\n)task(?:\n|$)
do: block
state: shadow
---

A read-only task may not dispatch subagents — a child of your own would start unbound. Do the reading yourself, or stop and report back to the agent that dispatched you.
