---
on: tool
match: command~^(pnpm|bun) test\b
do: inject
---

Run `bun test` from the repo root so the bunfig.toml applies and `test/**/*.test.ts` is discovered. `pnpm test` delegates to the same script but the runner output is consistent with CI only when invoked via `bun test` directly.
