---
on: tool
match: cmd "git push -f|--force|--force-with-lease|--force-if-includes" | cmd "git push",command~^[^\n]*\bgit\b[^#;&|\n]*[ \t]["']?\+\S
do: ask
---

Force push rewrites remote history. Confirm the branch is yours alone, or that everyone sharing it knows to reset.
