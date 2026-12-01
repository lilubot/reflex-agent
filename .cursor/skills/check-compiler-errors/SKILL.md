---
name: check-compiler-errors
description: Run the repo's compile and type-check commands and report or fix failures. Use when compile or type errors block validation or CI.
---

# Check compiler errors

1. Run the repo's compile and type-check commands (from package.json scripts, Makefile, or AGENTS.md).
2. Summarize errors by file and type.
3. Fix the highest-confidence issues first.
4. Re-run until clean or blocked.

## Output

- Compile and type-check status, with the command output
- Errors grouped by file and category
- Fixes applied and remaining blockers
