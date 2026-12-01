---
on: tool
match: tool~^bash$,command~(?:^|[\n;&|(])[ \t]*(?:deploy|release|kubectl[ \t]+apply|helm[ \t]+upgrade)\b
when: flow:pack/approval-checkpoint#checkpoint
do: block
---

Approval checkpoint missing or expired. Run a passing verification checkpoint before deploying.
