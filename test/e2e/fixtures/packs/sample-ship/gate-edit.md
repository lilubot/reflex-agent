---
on: tool
match: tool~^(?:edit|write)$
when: flow:pack/ship-flow#verify
do: block
---
Finish `pnpm test` in `verify` before editing files during ship.
