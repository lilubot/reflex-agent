---
flow: 1
start: tool tool~^(?:edit|write|ast_edit)$,path~\.(?:[jt]sx?|mjs|cjs|py|rs|go|sh)$
---
## facts
verified: yes | stale

## verified
when: verified=yes
terminal: done
Verification passed; edit latch cleared.

## verify
when: verified=?|stale
act: tool~^bash$,command~^(?!.*[ \t='"]--?(co(llect-?only)?|h(elp)?|version)\b)(?=[^;&|<>()\x60$\\\r\n]*$)\s*(\w+=[\w./:-]*\s+)*((npm|bun|yarn|pnpm(\s+(-r|-?-?recursive))?)\s+(run\s+)?(test|check|typecheck)|(uv\s+run\s+)?(python\s+-m\s+(pytest|unittest)|pytest)|(npx\s+|pnpm\s+exec\s+)?vitest|(make|cargo|go)\s+test)(?=\s|$)
ok: => verified=yes
fail: => verified=stale
recap: Run the test or check suite and see it pass before shipping or stopping.
Code changed after the last passing check. Run a standalone project test or check command and confirm it passes. A dedicated typecheck counts; compound shell commands do not.
