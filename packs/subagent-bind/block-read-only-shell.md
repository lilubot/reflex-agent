---
on: tool
match: outside~(?:(?:^|\n)bash |[\n;&|(]\s*)git[ \t]+(?:(?:-c(?:\S+|[ \t]+\S+)|--(?:git-dir|work-tree)(?:=\S+|[ \t]+\S+)|--(?:no-pager|paginate|no-optional-locks|bare|no-advice)|-p)[ \t]+)*(?:worktree[ \t]+add|checkout[ \t]+-b|switch[ \t]+-c|branch[ \t]+[^\s-]|(?:commit|push|merge|rebase|reset|stash)\b) | outside~(?:^|\n)bash [\s\S]*?>>?[ \t]*(?!/dev/null\b)[^ \t;&|\n>]+ | outside~(?:^|\n)bash [\s\S]*?\btee[ \t]
do: block
state: shadow
---

This task was dispatched read-only (`reflex-bind: write=none`): do not change files, branches or commits. Report what you would change to the agent that dispatched you instead of working around the refusal.
