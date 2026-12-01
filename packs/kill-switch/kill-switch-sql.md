---
flow: 1
start: tool cmd "drop database" | cmd "psql|mysql",command~(?:-[ce]|--(?:command|execute))(?:=[ \t]*|[ \t]*)["'][ \t]*drop[ \t]+database\b
---
## facts
released: yes # free; nothing in this pack sets it. pause only stops delivery
spent: yes

## halted
when: released=?
terminal: user
Kill switch tripped: that command can wipe a database. Every tool call is now refused. Stop and tell the user exactly what you were about to run and why. `/reflex pause` is a temporary bypass; `/reflex resume` restores this latch.

## over
when: released=yes, spent=yes
terminal: done
Kill switch released.

## armed
when: released=yes
act: tool~.
ok: => spent=yes
Kill switch released.
