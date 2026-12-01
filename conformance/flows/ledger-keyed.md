---
flow: 1
start: tool command~acme orch (open|dispatched)\b
key: thread
---
## facts
phase: dispatch | work | progress | closed

## await
when: phase=?
silent: true
act: command~acme orch (open|dispatched)\b
ok: command~orch open\b, text~"status": ?"open" => phase=dispatch
ok: command~orch dispatched\b, text~"event_id" => phase=work
Waiting for an attributable ledger receipt.

## dispatch
when: phase=dispatch
act: command~acme orch dispatched\b
ok: text~"event_id" => phase=work
Thread opened. Define and dispatch the task.

## work
when: phase=work
act: command~acme orch (progress|heartbeat|complete)\b
ok: command~orch complete\b, text~"outcome": ?"succeeded" => phase=closed
ok: command~orch (progress|heartbeat)\b => phase=progress
Task dispatched. Journal progress or completion before you stop.

## progressed
when: phase=progress
silent: true
act: command~acme orch (progress|heartbeat|complete)\b
ok: command~orch complete\b, text~"outcome": ?"succeeded" => phase=closed
ok: => phase=progress
Progress journaled; complete the task when it is done.

## closed
when: phase=closed
terminal: done
Ledger journaled.
