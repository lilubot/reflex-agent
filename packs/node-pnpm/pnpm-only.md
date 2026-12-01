---
on: tool
match: command~(?:^|[\n;&|(]\s*)(?:npm|npx)(?:\.cmd)?(?=\s|$)
do: block
when: has:package.json
---

This project uses pnpm. Run the same command with `pnpm` or `pnpm dlx`.
