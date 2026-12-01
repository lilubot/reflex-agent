---
on: tool
match: cmd "rm|mv|cp|chmod|chown|mkdir|rmdir|touch|truncate|tee|install|ln|patch|dd",tool~^bash$ | cmd "sed|perl -i|--in-place",tool~^bash$ | cmd "sed|perl",tool~^bash$,command~(?:^|\s)-[a-z]*i\.\S+
when: flow:pack/quarantine-latch#freeze
do: block
---

Quarantine freeze is active: inspect the change with `git diff` or `git status` before writing files from the shell.
