---
flow: 1
start: prompt text~\bship\b
---
## facts
tested: yes

## verify
when: tested=?
act: tool~^bash$,command~^pnpm test\b
ok: => tested=yes
Run `pnpm test` before shipping.

## shipped
when: tested=yes
terminal: done
Verification complete; ready to ship.
