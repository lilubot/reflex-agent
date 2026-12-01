---
name: targeted-tests
description: Run only the tests related to the files you changed. Use after editing code, before reporting results.
---

# Targeted tests

Get changed files: `git diff --name-only origin/main...HEAD` (plus uncommitted).

- Vitest: `pnpm exec vitest related <files> --run`
- Jest: `pnpm exec jest --findRelatedTests <files>`
- Bun (no related-tests mode): `bun test <touched or matching test files>`.

Use the runner the repo already uses. If no related tests exist, say so.

Never claim tests pass without pasting the command and its output summary. A failure is a result: report it.
