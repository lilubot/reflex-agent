---
flow: 1
start: prompt text~^\s*(?:use|start|run)[ \t]+(?:tdd-rail|red-green[ \t]+tdd)(?=$|\s)
---
## facts

## done
when: tdd-child=done
terminal: done
TDD rail complete: failing test reproduced before edit and passing after fix.

## run-tdd
when: tdd-child=?
run: pack/tdd-child
Execute the red-green TDD cycle via tdd-child.
