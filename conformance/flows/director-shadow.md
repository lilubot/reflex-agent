---
flow: 1
start: prompt text~^review-shadow$
state: shadow
---
## facts

## review-child
when: review-shadow-child=?
run: user/review-shadow-child
Run the review child before routing its outcome.

## reviewed
when: review-shadow-child=done
terminal: done
Review completed.

## await-review
when: review-shadow-child=wait
terminal: wait
owner: alice
Alice owns the next review wake; no automatic wake is scheduled.

## ask-owner
when: review-shadow-child=user
terminal: user
owner: user
An owner decision is required before review can continue.
