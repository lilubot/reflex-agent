# Brick-Stacking Playbook

Compose simple atomic bricks into reliable workflows while keeping every flow in `state: shadow` until replay passes.

## 1. Edit-Invalidates-Green Latch (`verify-latch`)
- **Pattern**: Editing `src/` invalidates prior verification (`verified=?`), forcing a fresh test/typecheck pass before `git commit` or `git push`.
- **Bricks**: `start: tool tool~^(?:edit|write|ast_edit)$,path_glob:src/**` + `ok: => verified=yes` / `fail: => verified=stale` + `when: flow:pack/verify-latch` `do: block` on ship commands (`cmd "git commit" | cmd "git push"`).

## 2. Red-to-Green TDD Rail (`fail:` -> `ok:`)
- **Pattern**: Reproduce a failing test (`phase=red`) before allowing edits to implementation files, then require a passing run (`phase=green`).
- **Bricks**: `when: phase=?|red`, `fail: => phase=red`, `ok: => phase=green` + `block` rule gated on `when: flow:pack/tdd-child#repro` with comma-AND `tool~^(?:edit|write)$,path_glob:src/**`.
- **Directive**: `<!-- reflex:profile bricks: tdd-rail, when-flow, comma-and -->` + `<!-- reflex:step name=repro command="bun test" red-green=true -->`.

## 3. Bounded `ttl: Nt` Checkpoint (`ttl-checkpoint`)
- **Pattern**: Require a fresh typecheck/lint/test check valid for only `N` tool calls before a sensitive deploy/release step.
- **Bricks**: `ttl: 2t` (or `4t`), `recap:` reminder when expired, and a `block` rule gated on `when: flow:pack/approval-checkpoint#checkpoint`.
- **Directive**: `<!-- reflex:profile freshness: ttl; ttl: 3t -->`.

## 4. Selective Quarantine Latch (`quarantine-latch`)
- **Pattern**: Touching sensitive paths (`migrations/`, `infra/`, `deploy/`, `secrets/`) freezes edits elsewhere until `git diff`/`git status` and verification run.
- **Bricks**: Comma-AND `start: tool tool~^(?:edit|write)$,path_glob:**/migrations/**`, `ttl: 3t`, `when: flow:pack/quarantine-latch#freeze` selective write freeze, `when: flow:pack/quarantine-latch` `do: ask` on destructive shell commands.

## 5. Zero-Escape Subagent Contract (`delegation-contract`)
- **Pattern**: Ensure dispatched workers inherit verified rails (`reflex-bind:`) and execute `when: sub` verification before finishing.
- **Bricks**:
  - Parent `on: tool`, `match: tool~^(?:task|Task|agent|Agent)$,content~^(?![\s\S]*reflex-bind:)`, `when: flow:...`, `do: block`.
  - Companion `when: sub` flow (`start: tool` or `start: result`, `terminal: done` only, no `run:` or `wait`/`user`).
- **Directive**: `<!-- reflex:profile subagent: verify-rail -->` (or `read-only` / `inherit`).

## 6. Director Micro-Flow Composition (`FLOW_DEPTH_CAP = 2`)
- **Pattern**: Chain independent `start: parent` subroutines (e.g. `tdd-child` -> `checkpoint` -> `preflight-check` -> `ship`) from one root Director without exceeding stack depth 2.
- **Bricks**: Child flows declare `start: parent` and `owner:` on any `wait`/`user` terminals; root sequences them via `when: <child>=done` and `run: pack/<child>`.
- **Directive**: `<!-- reflex:profile director: true -->`.
