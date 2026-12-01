---
on: tool
match: tool~^(?:task|agent)$
when: flow:pack/ship-director
do: inject
---

Ship Director active: on OMP, use one task per dispatch with `reflex-bind: flow=pack/subagent-checklist` (optionally `write=<abs-root>` or `write=none`). Claude Code workers use `when: sub` rails only.
