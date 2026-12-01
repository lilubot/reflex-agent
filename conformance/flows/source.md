---
flow: 1
start: prompt text~^go$
---
## facts
from: command~^acme seat facts\b
work: ready | waiting

## census
when: work=?
read: command~^acme seat facts\b
source: acme seat facts
sets: work
Read current seat state with `acme seat facts --seat alice --reflex-run <run>`.

## waiting
when: work=waiting
terminal: wait
Wait for the scheduler.

## ready
when: work=ready
terminal: done
State is ready.
