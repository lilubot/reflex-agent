---
name: check-compiler-errors
description: Run the repo's compile and type-check commands and report or fix failures. Use when compile or type errors block validation or CI.
---

# Check compiler errors

<!-- reflex:profile posture: strict; fact: ok-fail; freshness: ttl; ttl: 4t; bricks: flow, when-flow, comma-and, ttl, tdd-rail; triggers: check-compiler-errors, typecheck, compiler errors; scope: pack; pointer-budget: 1400 -->

<!-- reflex:step name=typecheck command="tsc --noEmit" idempotent=true body="Run `tsc --noEmit` first to observe exact compiler/type errors before editing." -->
1. Run the repo type-check command `tsc --noEmit` to observe compiler errors.

<!-- reflex:step name=fix-errors tool="edit|write|ast_edit" path="^(?:src|test|scripts)/" idempotent=false body="Apply focused fixes to the reported files under `src/`, `test/`, or `scripts/`." -->
2. Apply focused fixes for the highest-confidence compiler errors.

<!-- reflex:step name=recheck command="tsc --noEmit" idempotent=true body="Re-run `tsc --noEmit` until clean before committing or reporting." -->
3. Re-run `tsc --noEmit` until clean.

<!-- reflex:guard command="git commit" when="flow:pack/check-compiler-errors#s1-typecheck" action=block body="Run `tsc --noEmit` to observe compiler status before committing changes." -->

## Output

- Compile and type-check status, fixes applied, and remaining blockers.
