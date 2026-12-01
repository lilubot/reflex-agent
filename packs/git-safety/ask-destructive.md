---
on: tool
match: cmd "rm -r|--recursive -f|--force" | cmd "git reset --hard"
do: ask
---

Destructive command. Confirm you have a clean stash or remote branch to recover from.
