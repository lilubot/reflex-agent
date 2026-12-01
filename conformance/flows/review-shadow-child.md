---
flow: 1
start: parent
state: shadow
---
## facts
outcome: done | wait | user

## inspect
when: outcome=?
act: command~^tool review$
force: bash
ok: text~^done$ => outcome=done
ok: text~^wait$ => outcome=wait
ok: text~^user$ => outcome=user
Review the evidence and report done, wait or user.

## reviewed
when: outcome=done
terminal: done
Review completed.

## pending
when: outcome=wait
terminal: wait
owner: alice
Alice owns the missing review evidence.

## decision
when: outcome=user
terminal: user
owner: user
The review needs an owner decision.
