---
flow: 1
start: prompt text~\b(github-pr-gate|pr-gate-due)\b
ttl: 30m
---
## facts
from: command~(~|/Users/alice)/\.reflex/gatekeeper/(bin/gate|scripts/post_verdict\.py)\b
escalate: yes                          # agent ran `gate escalate "<reason>"`
pr: open | closed | draft              # live PR state
ci: green | pending | red              # required exact-head checks
findings: current | stale              # findings.json submitted for the live head
blocker: none | code_defect | other    # from findings plus census
verdict: none | PASS | HOLD | FAIL     # latest Gatekeeper verdict at the live head
doorbell: sent | none                  # Alice doorbell for the latest FAIL comment
journal: current | stale               # ledger holds the latest verdict at this head

## escalated
when: escalate=yes
terminal: user
Escalated. Report the reason you gave and stop.

## census
when: pr=?
act: command~/gatekeeper/bin/gate census\b
sets: pr, ci, findings, blocker, verdict, doorbell, journal
Run `gate census <repo> <pr>`. Every later step reads its facts.

## closed
when: pr=closed
terminal: done
Closed or merged. No retrospective clearance.

## draft
when: pr=draft
terminal: user
Draft PR. The draft path is not encoded in this flow; report the draft state and stop.

## wait
when: ci=pending
terminal: wait
Required checks are still running. Stop; the backstop wakes you.

## review
when: findings=stale
act: command~/gatekeeper/bin/gate findings\b
sets: findings, blocker
Review base...head. Classify every finding in findings.json, then run `gate findings <file>`.

## red-check
when: ci=red, blocker=none
terminal: user
A required check is red and no finding blocks it. No rule covers this; report it and stop.

## fail
when: blocker=code_defect, verdict!=FAIL
act: command~/post_verdict\.py\b.*--verdict FAIL\b
sets: verdict, doorbell, journal
Publish FAIL with post_verdict.py.

## doorbell
when: blocker=code_defect, doorbell=none
act: command~/gatekeeper/bin/gate doorbell\b
sets: doorbell
Send the one Alice doorbell for this FAIL with `gate doorbell`.

## hold
when: blocker=other, verdict!=HOLD
act: command~/post_verdict\.py\b.*--verdict HOLD\b
sets: verdict, journal
Publish HOLD naming each open blocker.

## pass
when: blocker=none, ci=green, verdict!=PASS
act: command~/post_verdict\.py\b.*--verdict PASS\b
sets: verdict, journal
Publish PASS. post_verdict re-ratifies loop-policy itself.

## journal
when: journal=stale
act: command~/gatekeeper/bin/gate journal\b
sets: journal
Journal the latest verdict with `gate journal`.

## passed
when: verdict=PASS, journal=current
terminal: done
PASS published and journaled. The PASS comment hands off to Steward.

## held
when: verdict=HOLD, journal=current
terminal: done
HOLD published and journaled.

## failed
when: verdict=FAIL, doorbell=sent, journal=current
terminal: done
FAIL published, Alice notified, journaled.

## never
pass when ci!=green
pass when blocker!=none
journal when verdict=none
passed when blocker!=none
held when blocker!=other
failed when blocker!=code_defect
