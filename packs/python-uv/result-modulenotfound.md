---
on: result
match: text~(?:^|\n)(?:E\s+)?ModuleNotFoundError:
do: inject
when: has:pyproject.toml
---

`ModuleNotFoundError` in this project usually means a missing or unsynced dependency. Run `uv sync` to install from the lockfile, then retry. If the module is new, add it with `uv add <pkg>` instead of touching system Python.
