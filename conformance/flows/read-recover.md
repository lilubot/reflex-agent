---
flow: 1
start: prompt text~\bmerge-due\b
ttl: 30m
---
## facts
from: command~^stew\b
escalate: yes                  # free: `stew escalate "<reason>"`
pr: open | merged
landed: yes | no
journal: current | stale

## escalated
when: escalate=yes
terminal: user
Escalated. Report the reason and stop.

## census
when: pr=?
read: command~\bstew census\b
sets: pr, landed, journal
Run `stew census`.

## verify-landed
when: pr=merged, landed=no
read: command~\bstew census\b
sets: pr, landed, journal
Merged but not yet landed: re-run `stew census`.

## journal-landed
when: pr=merged, landed=yes, journal=stale
act: command~\bstew journal\b
sets: journal
Journal the landing with `stew journal`.

## merged
when: pr=merged, landed=yes, journal=current
terminal: done
Merged and journaled.

## merge
when: pr=open
act: command~\bstew merge\b
sets: pr, landed, journal
Run `stew merge`.

## never
merge when pr!=open
