---
on: tool
match: tool~^bash$,command~^(?:\\[^\r\n]|'[^']*'|"(?:\\[^\r\n]|[^"\\])*"|[^'"\\])*?(?<!>)(?:<>|>>(?!>)|>\||>(?![>|]))[ \t]*(?![ \t]|&(?:-|\d+)(?=[\s;&|)]|$)|["']?/dev/null["']?(?=[\s;&|)]|$))\S
when: flow:pack/quarantine-latch#freeze
do: block
---

Quarantine freeze is active: inspect the change with `git diff` or `git status` before redirecting shell output to a file.
