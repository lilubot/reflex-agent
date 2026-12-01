---
name: migration-check
description: Safely run database schema migrations and verify status before merge.
---
# Migration Check

1. Inspect pending migrations with `pnpm db:status`.
2. Apply migrations in staging with `pnpm db:migrate`.
3. Verify schema integrity with `pnpm db:verify`.

Never run `git reset --hard` during a migration window.
If output contains `drift detected`, halt and reconcile the schema snapshot first.
