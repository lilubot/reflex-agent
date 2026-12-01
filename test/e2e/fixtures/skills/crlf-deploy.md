---
name: crlf-deploy
description: Build and verify release artifact before tagging.
---
# CRLF Release Deploy

1. Run `pnpm build` to verify compilation.
2. Run `pnpm test` to verify all checks pass.
3. Tag release with `git tag -a v1.0.0 -m "release"`.

Never run `git push --force` to release branches.
