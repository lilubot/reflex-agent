---
flow: 1
start: prompt go
---
## facts
from: command~^tool\b
x: a | b

## census
when: x=?
act: command~^tool census
sets: x
Run census.

## ok
when: x=a
terminal: done
Done.

## ask
when: x=b
terminal: user
Ask.
