---
flow: 1
start: parent
---
## facts
tree: clean | retry | rechecked
build: pass | retry
tests: pass | retry

## preflight-ok
when: tree=rechecked, build=pass, tests=pass
terminal: done
Preflight passed: clean working tree and passing build/test checks.

## check-tree
when: tree=?
act: tool~^bash$,command~^[ \t]*git[ \t]+status[ \t]+(?:(?:-u(?:all|normal)|--untracked-files=(?:all|normal))[ \t]+--porcelain(?:=v[12])?|--porcelain(?:=v[12])?[ \t]+(?:-u(?:all|normal)|--untracked-files=(?:all|normal)))[ \t]*$
ok: text~^\s*$ => tree=clean
ok: => tree=retry
fail: => tree=retry
Run `git status --porcelain --untracked-files=all` to confirm the whole working tree is clean before PR/release checks.

## retry-tree
when: tree=retry
act: tool~^bash$,command~^[ \t]*git[ \t]+status[ \t]+(?:(?:-u(?:all|normal)|--untracked-files=(?:all|normal))[ \t]+--porcelain(?:=v[12])?|--porcelain(?:=v[12])?[ \t]+(?:-u(?:all|normal)|--untracked-files=(?:all|normal)))[ \t]*$
ok: text~^\s*$ => tree=clean
ok: => tree=retry
fail: => tree=retry
Preflight is not clear: the tree is dirty, status failed, or checks failed. Correct the cause, then rerun `git status --porcelain --untracked-files=all` and the checks.

## recheck-tree
when: tree=clean, build=pass, tests=pass
act: tool~^bash$,command~^[ \t]*git[ \t]+status[ \t]+(?:(?:-u(?:all|normal)|--untracked-files=(?:all|normal))[ \t]+--porcelain(?:=v[12])?|--porcelain(?:=v[12])?[ \t]+(?:-u(?:all|normal)|--untracked-files=(?:all|normal)))[ \t]*$
ok: text~^\s*$ => tree=rechecked
ok: => tree=retry, build=retry, tests=retry
fail: => tree=retry, build=retry, tests=retry
Build and tests passed. Rerun `git status --porcelain --untracked-files=all` to ensure they left the whole working tree clean.

## run-checks
when: tree=clean
act: tool~^bash$,command~^(?!.*[ \t='"]--?(?:co|collect-?only|h|help|version|dry-run|list)\b)(?=[^;&|<>()\x60$\\\r\n]*$)\s*(?:pnpm\s+(?:run\s+)?check\s*|(?:(?:pnpm|npm|bun)\s+(?:run\s+)?(?:test|build)|(?:uv\s+run\s+)?(?:python\s+-m\s+)?pytest|cargo\s+(?:test|build)|go\s+test)(?:\s.*)?)$
ok: command~^[ \t]*pnpm[ \t]+(?:run[ \t]+)?check[ \t]*$ => build=pass, tests=pass
ok: command~^[ \t]*(?:(?:pnpm|npm|bun)[ \t]+(?:run[ \t]+)?|cargo[ \t]+)build(?:[ \t]|$) => build=pass
ok: => tests=pass
fail: => tree=retry, build=retry, tests=retry
Run the full build and test suite, or `pnpm check` if that script runs both. For strict same-revision evidence, use the combined command: separate invocations have a whole-tree postcheck but are not bound to the same HEAD.
