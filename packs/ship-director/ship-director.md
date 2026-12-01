---
flow: 1
start: prompt text~^\s*(?:use|start|run)[ \t]+ship-director(?=$|\s)
ttl: 4t
---
## facts
checkpoint: ok
shipped: yes

## shipped
when: shipped=yes
terminal: done
Ship Director completed: TDD, checkpoint, preflight, and ship all succeeded.

## tdd
when: tdd-child=?
run: pack/tdd-child
Run the red-green TDD subroutine before checkpointing and shipping.

## checkpoint
when: tdd-child=done, checkpoint=?
act: tool~^bash$,command~^(?![^\r\n]*(?:[ \t]|=)['"]?--?(?:h|help|version)(?=$|[ \t='"#]))[ \t]*(?:pnpm|npm|bun)[ \t]+(?:run[ \t]+)?(?:typecheck|lint)(?:[ \t]+[^\r\n;&|<>()\x60$\\]*)?$
ok: => checkpoint=ok
recap: Checkpoint expired (ttl: 4t): re-run typecheck or lint before shipping.
Run typecheck or lint as a bounded 4-tool-call checkpoint before preflight and ship.

## preflight
when: checkpoint=ok, preflight-check=?
run: pack/preflight-check
Run the preflight subroutine (clean tree + full build/test checks) before shipping.

## ship
when: checkpoint=ok, preflight-check=done, shipped=?
act: cmd "git push",tool~^bash$,command~^[^;&|<>()\x60$\\\r\n]+$ | cmd "gh pr create|merge|ready",tool~^bash$,command~^[^;&|<>()\x60$\\\r\n]+$
ok: => shipped=yes
TDD, checkpoint, and preflight passed. Push the branch or open the PR now. If the command fails, correct the cause and retry it. If the checkpoint expires, refresh it before retrying.
