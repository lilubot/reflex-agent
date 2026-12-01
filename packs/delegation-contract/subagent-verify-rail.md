---
flow: 1
start: tool tool~^(?:edit|write|ast_edit)$
when: sub
---
## facts
checked: ok | bad

## fin
when: checked=ok
terminal: done
Subagent verification rail satisfied.

## check
when: checked=?|bad
act: tool~^bash$,command~^(?![^\r\n]*(?:[ \t]|=)['"]?--?(?:co|collect-?only|h|help|version)(?=$|[ \t='"#]))[ \t]*(?:[A-Z_]\w*=[\w./:-]*[ \t]+)*(?:(?:pnpm|npm|bun)[ \t]+(?:run[ \t]+)?(?:test|typecheck|check)|(?:uv[ \t]+run[ \t]+)?(?:python[ \t]+-m[ \t]+)?pytest|vitest|(?:cargo|go)[ \t]+test)(?:[ \t]+[^\r\n;&|<>()\x60$\\]*)?$
ok: => checked=ok
fail: => checked=bad
recap: Run targeted tests or typecheck after subagent edits.
Subagent verification rail: you modified files in a delegated task. Run the targeted test or typecheck command and pass before finishing.
