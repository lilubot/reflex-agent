---
on: tool
match: cmd "git clean -f|--force"
unless: command~^git(?:[ \t]+-C[ \t]+\S+)*[ \t]+clean(?:[ \t]+-(?:[a-df-mo-z]+|(?:[a-df-mo-z]*e[ \t]*|-exclude(?:=|[ \t]+))(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"'\\]+)|-[a-cf-z][a-z-]*(?:=\S+)?))*[ \t]+-(?:[a-df-mo-z]*n\S*|-dry-run)(?:[ \t]|$)
do: ask
---

`git clean` with force deletes untracked files permanently; git keeps no copy. Run it with `-n` first to see what would go, or confirm nothing untracked is worth keeping.
