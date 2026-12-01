---
name: ast-grep-outline
description: Use when exploring or modifying a codebase and you need a cheap structural map of files, directories, imports, exports, or direct members before reading full source.
---

# ast-grep outline

<!-- reflex:profile posture: shadow-guided; fact: source; freshness: ttl; ttl: 3t; bricks: flow, ttl; triggers: ast-grep-outline, outline, structural map; scope: pack; pointer-budget: 1400 -->

<!-- reflex:ignore -->
`ast-grep outline` prints a compact, line-numbered map of source before reading full files.

<!-- reflex:step name=outline command="ast-grep outline" read-only=true idempotent=true body="Run `ast-grep outline <file-or-dir>` for a cheap structural map before reading full source." -->
1. Run `ast-grep outline <file>` (or `<dir>`) to obtain top-level items and direct members.

<!-- reflex:step name=inspect-range tool="read" path="^(?:src|test|scripts|lib)/" idempotent=true body="Read only the targeted line range identified by `ast-grep outline`." -->
2. Open only the specific line range in the `read` tool that the outline points to.

<!-- reflex:ignore -->
```shell
ast-grep outline <file>                          # table of contents
ast-grep outline <file> --items imports          # dependencies
ast-grep outline <dir> --items exports           # public surface of a subtree
ast-grep outline <dir> --type struct,enum,function
ast-grep outline <file> --match <symbol> --type class --view expanded
ast-grep outline <dir> --items imports --view signatures
```

<!-- reflex:ignore -->
```bash
set -o pipefail
git diff --name-only -z --diff-filter=ACMR HEAD | xargs -0 -r ast-grep outline --items exports --
```

## Output

- Outline summary and targeted line ranges read.
