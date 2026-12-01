---
flow: 1
start: tool tool~^(?:edit|write|ast_edit)$,path~(?:^|[\\/])(?:migrations|infra|deploy|secrets)[\\/]
ttl: 4t
---
## facts
inspected: yes
cleared: yes

## cleared
when: cleared=yes
terminal: done
Quarantine latch cleared.

## freeze
when: inspected=?
act: tool~^bash$,command~^(?![^\r\n]*(?:[ \t]|=)['"]?--?(?:h|help|version)(?=$|[ \t='"#]))[ \t]*git(?:[ \t]+(?:-[pP]|--(?:no-pager|paginate)|-[cC][ \t]+(?:"[^"\r\n;&|<>()\x60$\\]*"|'[^'\r\n;&|<>()\x60$\\]*'|[^\s'";&|<>()\x60$\\]+)))*[ \t]+(?:diff|status)(?:[ \t]+[^\r\n;&|<>()\x60$\\]*)?$
ok: => inspected=yes
recap: Quarantine freeze active: inspect diff or status before further edits.
Sensitive path touched (`migrations/`, `infra/`, `deploy/`, `secrets/`). Edits are frozen until you inspect with `git diff` or `git status`.

## review
when: inspected=yes, cleared=?
act: tool~^bash$,command~^(?![^\r\n]*(?:[ \t]|=)['"]?--?(?:co|collect-?only|h|help|version)(?=$|[ \t='"#]))[ \t]*(?:(?:pnpm|npm|bun)[ \t]+(?:run[ \t]+)?(?:test|check)|pytest|terraform[ \t]+plan)(?:[ \t]+[^\r\n;&|<>()\x60$\\]*)?$
ok: => cleared=yes
recap: Quarantine review expires in 3 tool calls: run checks to clear.
Diff inspected. Run verification checks (`pnpm test`, `pytest`, `terraform plan`) within 3 tool calls to clear quarantine, or freeze re-arms.
