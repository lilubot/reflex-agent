---
on: tool
match: command~(?:^|[\n;&|(]\s*)(?:sudo\s+)?(?:pip3?(?:\.\d+)?(?:\.exe)?|(?:python3?(?:\.\d+)?(?:\.exe)?|py(?:\s+-\d+(?:\.\d+)?)?)\s+-m\s+pip)\s+install\b
do: block
when: has:pyproject.toml
---

This project uses `uv`. Add the dependency with `uv add <pkg>`; install everything declared with `uv sync`. `pip install` against the system Python breaks reproducibility and the lockfile.
