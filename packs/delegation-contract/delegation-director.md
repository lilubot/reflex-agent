---
flow: 1
start: prompt text~^\s*(?:use|start|run)[ \t]+(?:delegation-contract|delegate-work)(?=$|\s)
---
## facts
dispatched: ok | failed

## escalate
when: dispatched=failed
terminal: user
owner: user
Delegated task dispatch failed. Inspect the error and decide with the user.

## complete
when: subagent-checklist=done
terminal: done
Delegation contract fulfilled and verified.

## dispatch
when: dispatched=?
act: tool~^(?:task|agent)$
ok: => dispatched=ok
fail: => dispatched=failed
Dispatch one worker per call. Put one `reflex-bind:` line in its task text (for example, `reflex-bind: write=/repo; flow=pack/subagent-checklist`). Do not use a separate context section. Only OMP inherits the flow and write binding; Claude Code workers use `when: sub` rails.

## review
when: dispatched=ok, subagent-checklist=?
run: pack/subagent-checklist
Verify the delegated result via subagent-checklist.
