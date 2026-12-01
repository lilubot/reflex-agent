---
flow: 1
start: prompt text~^\s*(?:use|start|run)[ \t]+(?:deploy-checkpoint|ttl-checkpoint)(?=$|\s)
ttl: 3t
---
## facts
approved: yes
deployed: yes

## complete
when: deployed=yes
terminal: done
Deployment completed within the bounded checkpoint window.

## checkpoint
when: approved=?
act: tool~^bash$,command~^(?![^\r\n]*(?:[ \t]|=)['"]?--?(?:co|collect-?only|h|help|version)(?=$|[ \t='"#]))[ \t]*(?:pnpm|npm|bun)[ \t]+(?:run[ \t]+)?(?:test|check)(?:[ \t]+[^\r\n;&|<>()\x60$\\]*)?$
ok: => approved=yes
recap: Checkpoint missing or expired: run a fresh check.
Run `pnpm test` or `pnpm check`. The checkpoint is valid for the next two tool calls.

## execute
when: approved=yes, deployed=?
act: tool~^bash$,command~^[ \t]*(?:deploy|release|kubectl[ \t]+apply|helm[ \t]+upgrade)(?:[ \t]+[^\r\n;&|<>()\x60$\\]*)?$
ok: => deployed=yes
Execute the deployment within the next two tool calls after the checkpoint.
