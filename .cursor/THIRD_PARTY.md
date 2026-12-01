# Third-party skills and rules

Copied 2026-10-21. Upstream skills and this repo both use `main` as the default branch, so no branch names were renamed; every other adaptation is listed per skill below.

## cursor/plugins — cursor-team-kit

- License: MIT
- Copyright (c) 2026 Cursor
- Commit: `190d28736eff128ec94f502a22c7fe0c4b56cd37`
- License file: https://github.com/cursor/plugins/blob/190d28736eff128ec94f502a22c7fe0c4b56cd37/cursor-team-kit/LICENSE

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

| Skill | Upstream | What changed from that commit |
| --- | --- | --- |
| `new-branch-and-pr` | https://github.com/cursor/plugins/tree/190d28736eff128ec94f502a22c7fe0c4b56cd37/cursor-team-kit/skills/new-branch-and-pr | PR must be opened with `gh pr create --draft`; added "never mark ready, never merge"; verification notes must include commands and output; dropped the Trigger section and folded it into the description. |
| `fix-ci` | https://github.com/cursor/plugins/tree/190d28736eff128ec94f502a22c7fe0c4b56cd37/cursor-team-kit/skills/fix-ci | Added `gh run view --log-failed`; dropped the Trigger section; wording tightened. |
| `loop-on-ci` | https://github.com/cursor/plugins/tree/190d28736eff128ec94f502a22c7fe0c4b56cd37/cursor-team-kit/skills/loop-on-ci | Replaced "merge latest main instead of bloating the PR" with "never merge or rebase main; report the conflict or status to Lead and stop"; output ends with a green PR URL or a blocker reported to Lead; commands inlined into steps. |
| `get-pr-comments` | https://github.com/cursor/plugins/tree/190d28736eff128ec94f502a22c7fe0c4b56cd37/cursor-team-kit/skills/get-pr-comments | Added concrete `gh` commands for review and discussion comments; dropped the Trigger section. |
| `check-compiler-errors` | https://github.com/cursor/plugins/tree/190d28736eff128ec94f502a22c7fe0c4b56cd37/cursor-team-kit/skills/check-compiler-errors | Points at package.json, Makefile, or AGENTS.md for commands; status must include command output; dropped the Trigger section. |

## ast-grep/agent-skill

- License: MIT. The agent-skill repo has no LICENSE file. Its README says the skill follows ast-grep's MIT license. ast-grep itself is MIT, Copyright (c) 2022 Herrington Darkholme (https://github.com/ast-grep/ast-grep/blob/0.51.0/LICENSE).
- Commit: `f2175aff21f20cfb8e2db30c28febeb3a2d42b61`
- Upstream: https://github.com/ast-grep/agent-skill/tree/f2175aff21f20cfb8e2db30c28febeb3a2d42b61/ast-grep/skills/outline
- Installed as: `.cursor/skills/ast-grep-outline/SKILL.md`
- What changed from that commit: condensed the use-case sections and argument guide (dropped the `--type` member note and `--json=stream`), and kept the limits. Changed-file review uses NUL-delimited paths and GNU `xargs` in the explicitly Linux-only recipe instead of shell expansion. The skill name is unchanged.
- Binary: `.cursor/environment.json` installs ast-grep 0.51.0 in Cursor cloud Linux environments only. Local installs: Windows `winget install ast-grep.ast-grep`, macOS `brew install ast-grep`, any OS with pnpm `pnpm add -g @ast-grep/cli`. `outline` needs 0.44.0+.
- Download integrity: the Linux archive SHA-256 pins in `.cursor/environment.json` come from the [0.51.0 release API](https://api.github.com/repos/ast-grep/ast-grep/releases/tags/0.51.0). The installer verifies the archive before extraction or privileged installation, fails closed on mismatch, and removes its temporary directory on exit. Non-Linux shells skip this cloud-only installer; use the local installation commands above.
- Trust boundary: the hashes are committed literals, not fetched or regenerated during installation. They pin the release reviewed when this configuration was updated; they are not independent publisher attestations. `sudo install -m 0755` copies the verified binary without executing it or setting a setuid bit.

## DietrichGebert/ponytail

- License: MIT
- Copyright (c) 2026 DietrichGebert
- Commit: `09c434ab73ca43761c5d8b0c5d341926c2fba710`
- Upstream: https://github.com/DietrichGebert/ponytail/blob/09c434ab73ca43761c5d8b0c5d341926c2fba710/.cursor/rules/ponytail.mdc
- License file: https://github.com/DietrichGebert/ponytail/blob/09c434ab73ca43761c5d8b0c5d341926c2fba710/LICENSE
- Installed as: `.cursor/rules/ponytail.mdc`
- What changed: nothing. Byte-identical copy.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Not upstream

`targeted-tests` was written for this bundle. It is not a third-party copy.
