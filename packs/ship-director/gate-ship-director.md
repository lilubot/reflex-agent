---
on: tool
match: cmd "git push",tool~^bash$ | cmd "gh pr create|merge|ready",tool~^bash$
when: flow:pack/ship-director, !flow:pack/ship-director#ship
do: block
---

Ship Director is active and has not reached `#ship` yet. Complete the TDD, `ttl: 4t` checkpoint, and preflight stages before pushing or opening a PR.
