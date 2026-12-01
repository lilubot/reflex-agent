---
on: tool
match: path~package\.json$
do: inject
---

Runtime dependencies stay at zero — this project is intended to ship on node builtins only. Additions belong in `devDependencies` if they are build/test-only, or in a feature branch with a design note. Adding to `dependencies` requires a maintainer review.
