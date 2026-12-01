---
on: tool
match: path~(?:^|[\\/])package\.json$
do: inject
when: has:package.json
---

Editing `package.json`? Make sure `pnpm-lock.yaml` is committed. If you change `dependencies`, run `pnpm install` so the lockfile tracks the new resolution. CI fails on a stale lock; reviewers hate a hand-edited one.
