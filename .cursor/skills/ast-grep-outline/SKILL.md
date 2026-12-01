---
name: ast-grep-outline
description: Use when exploring or modifying a codebase and you need a cheap structural map of files, directories, imports, exports, or direct members before reading full source.
---

# ast-grep outline

`ast-grep outline` prints a compact, line-numbered map of source: top-level items (imports, functions, classes, structs, interfaces, enums) and their direct members. It is syntax-only and cheap, so run it before any full file read.

Read in stages: find candidate files with `rg` or file names, outline them, then open only the line range the outline points to.

```shell
ast-grep outline <file>                          # table of contents
ast-grep outline <file> --items imports          # dependencies
ast-grep outline <dir> --items exports           # public surface of a subtree
ast-grep outline <dir> --type struct,enum,function
ast-grep outline <file> --match <symbol> --type class --view expanded   # members of one symbol
ast-grep outline <dir> --items imports --view signatures                # who imports what
```

Changed-file review in Cursor's Linux cloud shell (Bash and GNU `xargs`); empty diffs do not scan the tree, and whitespace in paths stays intact:

```bash
set -o pipefail
git diff --name-only -z --diff-filter=ACMR HEAD | xargs -0 -r ast-grep outline --items exports --
```

- `--items`: `structure` (file default), `exports` (dir default), `imports`, `all`.
- `--view`: `names` < `signatures` < `digest` < `expanded` (one line per member).
- `--match <REGEX>`: filter top-level items by name; never matches members.
- `--pub-members`: hide private members.

Limits: no reference resolution, types, re-export chains, or call graph. Use `ast-grep run`, `rg`, or the compiler for those, then outline what they find.
