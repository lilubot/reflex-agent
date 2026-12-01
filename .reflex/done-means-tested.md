---
on: stop
match: tools~^(?![\s\S]*bun test)
do: inject
---

You have not run the tests this turn. Run `bun test` from the repo root before claiming the change works. A pass with no test is a stub, not a fix.
