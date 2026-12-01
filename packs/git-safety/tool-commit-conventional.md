---
on: tool
match: cmd "git commit"
do: inject
---

Use Conventional Commits: `type(scope): summary` — types are `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`, `build`, `ci`. Keep the subject under 72 chars, imperative mood, no trailing period. Add a body only when the diff can't be read off the subject.
