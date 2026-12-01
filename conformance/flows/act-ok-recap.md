---
flow: 1
start: prompt text~begin batch
---
## facts
stage: event|work|end|done
d_a: no|yes
d_b: no|yes

## closed
when: stage=done
terminal: done
Done.

## finish
when: stage=end
act: command~^tool finish\b
ok: => stage=done
Run tool finish.

## wrap
when: stage=work, d_a=yes, d_b=yes
act: command~^tool advance\b
ok: => stage=event
Run tool advance.

## work
when: stage=work
act: command~^tool (mark|look) (a|b)\b
recap: Mark a and b.
ok: command~\bmark a\b => d_a=yes
ok: command~\bmark b\b => d_b=yes
Mark a and b with tool mark; look first if unsure.

## open
when: stage=event|?
act: command~^tool read\b
recap: Read.
ok: text~"end": true => stage=end
ok: text~"duplicate": false => stage=work, d_a=no, d_b=no
Run tool read to apply the next envelope.
