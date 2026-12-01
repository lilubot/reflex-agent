---
flow: 1
start: prompt text~^\s*(?:use|start|run)[ \t]+(?:pr-release-gate|prepare-release|pre-pr-gate)(?=$|\s)
---
## facts
shipped: yes

## released
when: shipped=yes
terminal: done
PR/release subroutine completed.

## run-preflight
when: preflight-check=?
run: pack/preflight-check
Run the preflight subroutine to verify a clean working tree and passing checks.

## publish
when: preflight-check=done, shipped=?
act: cmd "gh pr create|ready",tool~^bash$,command~^[^;&|<>()\x60$\\\r\n]+$ | cmd "git tag",tool~^bash$,command~^[^;&|<>()\x60$\\\r\n]+$ | cmd "pnpm|npm publish",tool~^bash$,command~^[^;&|<>()\x60$\\\r\n]+$
ok: => shipped=yes
Preflight passed. Open the PR, tag, or publish now. If the command fails, correct the cause and retry it here.
