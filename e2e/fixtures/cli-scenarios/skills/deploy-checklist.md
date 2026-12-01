---
name: deploy-checklist
description: Safe release checklist with preflight verification and push guard.
---

# Deploy Checklist

<!-- reflex:profile posture: strict; fact: ok-fail; freshness: ttl; ttl: 4t; triggers: deploy checklist, release deploy; scope: pack -->

<!-- reflex:step name=preflight command="pnpm test" idempotent=true body="Run `pnpm test` to verify all checks pass before pushing." -->
1. Run `pnpm test` to confirm tests pass.

<!-- reflex:step name=deploy-push command="git push" idempotent=false body="Push the release branch with `git push` after preflight passes." -->
2. Push the release branch with `git push`.

## Guardrails

<!-- reflex:guard command="git push --force" when="flow:pack/deploy-checklist" action=block body="Never run `git push --force` during deployment." -->
<!-- reflex:ignore -->
- Never force-push during deployment.
