---
flow: 1
start: parent
---
## facts
phase: no-red | red | green

## passed
when: phase=green
terminal: done
TDD red-green cycle passed.

## repro
when: phase=?
act: tool~^bash$,command~^(?!.*[ \t='"]--?(co(llect-?only)?|h(elp)?|version)\b)(?=[^;&|<>()\x60$\\\r\n]*$)\s*(\w+=[\w./:-]*\s+)*((pnpm|npm|bun)\s+(run\s+)?test|(uv\s+run\s+)?(python\s+-m\s+)?pytest|vitest|(cargo|go)\s+test)\s+(--\s+)?((-k|-t|-run|--test|--filter|--testNamePattern)[\t =]+)?[^-\s#].*$
ok: => phase=no-red
fail: text~(?:^|\n)[ \t]*(?:\x1b\[[\d;]*m)*(?:[1-9]\d*\s+fail\b|FAIL(?:ED)?\b|---\s+FAIL:|test result:\s+FAILED\b)|\b[1-9]\d*\s+(?:tests?\s+)?failed\b => phase=red
recap: Run a targeted test and observe it fail before editing implementation files.
Run a targeted test and observe its failure before editing implementation. Pass a test path or filter, e.g. `bun test test/app.test.ts` or `pytest -k regression`.

## repro-no-red
when: phase=no-red
act: tool~^bash$,command~^(?!.*[ \t='"]--?(co(llect-?only)?|h(elp)?|version)\b)(?=[^;&|<>()\x60$\\\r\n]*$)\s*(\w+=[\w./:-]*\s+)*((pnpm|npm|bun)\s+(run\s+)?test|(uv\s+run\s+)?(python\s+-m\s+)?pytest|vitest|(cargo|go)\s+test)\s+(--\s+)?((-k|-t|-run|--test|--filter|--testNamePattern)[\t =]+)?[^-\s#].*$
ok: => phase=no-red
fail: text~(?:^|\n)[ \t]*(?:\x1b\[[\d;]*m)*(?:[1-9]\d*\s+fail\b|FAIL(?:ED)?\b|---\s+FAIL:|test result:\s+FAILED\b)|\b[1-9]\d*\s+(?:tests?\s+)?failed\b => phase=red
Invalid reproduction: the targeted test passed; no red observed. Write or select a test that reproduces the failure and run it before editing implementation.

## green
when: phase=red
act: tool~^bash$,command~^(?![^\r\n]*(?:[ \t]|=)['"]?--?(?:co|collect-?only|h|help|version)(?=$|[ \t='"#]))[ \t]*(?:[A-Z_]\w*=[\w./:-]*[ \t]+)*(?:(?:pnpm|npm|bun)[ \t]+(?:run[ \t]+)?test|(?:uv[ \t]+run[ \t]+)?(?:python[ \t]+-m[ \t]+)?pytest|vitest|cargo[ \t]+test|go[ \t]+test)(?:[ \t]+[^\r\n;&|<>()\x60$\\]*)?$
ok: => phase=green
fail: => phase=red
recap: Re-run the test suite until it passes.
Failure reproduced. Now implement the fix and re-run the test suite until it passes.
