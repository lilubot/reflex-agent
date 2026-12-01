---
on: result
match: text~(?:^|\n)[ \t]*\[?ERR_PNPM_(?!RECURSIVE_RUN_|NO_SCRIPT)[A-Z0-9_]+
do: inject
when: has:package.json
---

pnpm install just failed. Read the `ERR_PNPM` line above — it usually names the package and the version that broke the lockfile. If the lockfile is stale, run `pnpm install`; if it is frozen on CI, drop `--frozen-lockfile` for local debugging.
