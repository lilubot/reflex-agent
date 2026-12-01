---
name: tdd-guard
description: Enforce red-green TDD before committing changes.
---
# TDD Guard

1. Run the test suite with `pnpm test` to confirm a failing baseline before editing.
2. Run `pnpm test` again after your fix and verify all tests pass.
3. Commit with `git commit -m "fix: ..."`.

Never run `git push --force` under any circumstances.
If output contains `FAIL`, inspect the failing assertion before changing unrelated files.
