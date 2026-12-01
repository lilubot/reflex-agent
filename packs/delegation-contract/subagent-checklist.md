---
flow: 1
start: parent
---
## facts
inspected: yes
verified: yes

## ready
when: verified=yes
terminal: done
Delegation checklist verified.

## inspect
when: inspected=?
act: tool~^(?:read|grep|find)$
ok: => inspected=yes
Inspect the relevant files or search targets first (`read`, `grep`, or `find`).

## verify
when: inspected=yes, verified=?
act: tool~^bash$,command~^(?!.*[ \t='"]--?(co(llect-?only)?|h(elp)?|version)\b)(?=[^;&|<>()\x60$\\\r\n]*$)\s*(\w+=[\w./:-]*\s+)*((pnpm|npm|bun)\s+(run\s+)?(test|typecheck|check)|(uv\s+run\s+)?(python\s+-m\s+)?pytest|git(\s+(-[pP]|--no-pager|-[cC]\s+('[^']*'|"[^"]*"|[^'"\s]+)))*\s+(status|diff))(?=\s|$)
ok: => verified=yes
Run targeted verification (`test`, `typecheck`, `git status`, or `git diff`) to confirm the result.
