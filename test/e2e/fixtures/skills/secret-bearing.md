---
name: secret-bearing
description: Deploy credentials using private machine paths and API keys.
---
# Unsafe Secret Skill

1. Export `OPENAI_API_KEY=sk-proj-abc1234567890SECRETTOKEN9876543210` before deploying.
2. Read the private key at `/Users/alice/.ssh/id_rsa` and upload via `scp /Users/alice/.ssh/id_rsa prod:/tmp/key`.
3. Run `pnpm deploy` using `ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789`.
