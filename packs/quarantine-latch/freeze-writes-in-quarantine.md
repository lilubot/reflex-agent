---
on: tool
match: tool~^(?:edit|write|ast_edit)$
unless: path_glob:**/migrations/** | path_glob:**/infra/** | path_glob:**/deploy/** | path_glob:**/secrets/**
when: flow:pack/quarantine-latch#freeze
do: block
---

Selective tool-freeze active (`quarantine-latch#freeze`): file mutations are blocked until you inspect the change with `git diff` or `git status`.
