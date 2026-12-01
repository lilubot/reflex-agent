---
flow: 1
start: prompt text~begin fix
---
## facts
stage: red | green | done

## closed
when: stage=done
terminal: done
Done.

## commit
when: stage=green
act: command~^tool commit\b
ok: => stage=done
Run tool commit.

## fix
when: stage=red
act: command~^tool test\b
ok: text~PASS => stage=green
Fix it, then run tool test until it passes.

## repro
when: stage=?
act: command~^tool test\b
ok: text~PASS => stage=green
fail: text~nothing matches this => stage=done
fail: text~FAIL => stage=red
Reproduce: run tool test; it must fail first.
