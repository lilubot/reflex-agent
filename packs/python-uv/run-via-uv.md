---
on: tool
match: command~(?:^|[\n;&|(]\s*)(?:python3?(?:\.exe)?|py(?:\s+-\d+(?:\.\d+)?)?)\b(?![^;&|\n]*\buv\b)
do: inject
when: has:pyproject.toml
---

This project uses `uv`. Run scripts and tools with `uv run <cmd>` so the venv and lockfile are respected. Bare `python` skips both.
