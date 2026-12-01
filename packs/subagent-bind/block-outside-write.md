---
on: tool
match: outside~(?:^|\n)(?:edit|write|ast_edit)\s
do: block
state: shadow
---

This write targets a path outside the roots this task was bound to. Use an absolute path inside a bound root. If the task genuinely needs this file, stop and report it to the agent that dispatched you instead of working around the refusal — do not switch to the shell.
