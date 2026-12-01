---
flow: 1
start: prompt text~\bshared-batch\b
---
## facts
from: command~^tool (start|read|write)\b
shared: command~^tool read\b
stage: work | done
a: no | yes      # free: settable from any bound call
b: no | yes

## finish
when: stage=done
terminal: done
Done.

## open
when: stage=?
act: command~^tool start\b
sets: stage
Run `tool start`.

## wrap
when: stage=work, a=yes, b=yes
act: command~^tool (read|write)\b
sets: stage
Both recorded. Run `tool write done`.

## work
when: stage=work
act: command~^tool (read|write)\b
sets: stage
Read freely in parallel; write one at a time.
