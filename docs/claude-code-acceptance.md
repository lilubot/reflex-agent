# Claude Code host acceptance

`scripts/cc-acceptance.ts` (`pnpm acceptance:cc`) checks that the Claude Code hook runtime (SPEC §14, #188) is wired into a real Claude Code session and acts. Each scenario runs one or more headless `claude -p` turns with the `reflex-cc settings` hooks block, then checks the project log (`<home>/log/*.jsonl`), the hook answers in the stream-json transcript and the session's answers.

It tests the hooks, not how well a model uses Reflex, so it defaults to a cheap model (`claude-haiku-5-5`). A full pass is 25 scenarios, about 35 seconds of wall time with 6 jobs and about $0.04.

```
pnpm build
pnpm acceptance:cc                                       # all scenarios, Haiku, 4 jobs
bun scripts/cc-acceptance.ts --jobs 6 --repeat 3         # 3 runs of each, to expose flaky scenarios
bun scripts/cc-acceptance.ts --only flow-gate,subagent --out ./acc --keep
```

Needs `node`, an authenticated `claude` CLI on PATH and network access to the model API, so it is not part of `pnpm check`. It runs anywhere Claude Code runs, including a Claude Code cloud session; it does not need the lab host. `--only` rejects unknown ids; a setup error fails that run only.

## Isolation

- Every run gets its own temp `REFLEX_HOME` (bundle copied to `<home>/runtime/reflex-cc.js`, as `install.sh --claude-code` does) and its own fresh git project, so parallel runs share nothing. The real `~/.reflex` is never read or written.
- The session loads only the generated hooks file: `--settings <file> --setting-sources ""`, so the user's and project's own Claude Code settings and hooks stay out.
- Each session gets a fresh `--session-id` (later turns `--resume` it); `CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_ENTRYPOINT` and `REFLEX_PAUSED` are dropped from the child's environment, so a run started inside another Claude Code session does not inherit its id.
- `--allowedTools Bash` (plus `Task,Agent` for the subagent scenario) and `--max-budget-usd 0.25` per turn.
- `approve` scenarios answer permission prompts with a zero-dependency stdio MCP server written into the run dir (`--permission-prompt-tool mcp__approver__approve`) that allows and logs each request.

Outputs in `--out` (default a temp dir): `results.json`, and per run `<id>[.<n>].jsonl` (stream-json with hook events, every turn) and `.log.jsonl` (the Reflex log rows).

## Scenarios

| Scenario | Checks | 3 runs |
|---|---|---|
| `lifecycle` | a plain session writes one claude-code session row, a prompt row and an end row; no rule fires | 3/3 |
| `prompt-inject` | on: prompt inject reaches the model as additionalContext | 3/3 |
| `prompt-block` | on: prompt block stops the prompt before the model runs | 3/3 |
| `tool-block` | on: tool block denies the Bash call; the command never runs | 3/3 |
| `tool-inject-project` | a trusted project rule injects at PreToolUse and the tool still runs | 3/3 |
| `untrusted-project` | an untrusted project rule does not act; SessionStart reports it | 3/3 |
| `invalid-rule` | an invalid rule file is a SessionStart notice, never a host failure; valid rules beside it still act | 3/3 |
| `result-inject` | on: result inject attaches to a successful tool result (PostToolUse) | 3/3 |
| `result-failed` | on: result with when: failed fires on PostToolUseFailure | 3/3 |
| `tool-ask-headless` | on: tool ask in headless -p: Claude Code cannot confirm, the call is refused and no override is logged | 3/3 |
| `stop-block` | on: stop block (once: session) refuses the first stop and the model continues | 3/3 |
| `pack-git-safety` | a home pack (git-safety) loads and its commit inject fires on a real git commit | 3/3 |
| `flow-gate` | a flow starts on a prompt, blocks an act of a later step, admits the current act and its ok: line finishes the flow | 3/3 |
| `subagent` | a subagent's tool calls hit tool rules under <session>:<agent_id> and write no session row of their own | 3/3 |
| `paused-env` | REFLEX_PAUSED=1 stops actions but logging continues | 3/3 |
| `resume-session` | a resumed session (--resume) keeps its once: session spend, opens a new session row and re-arms end | 3/3 |
| `journal-sweep` | SessionStart sweeps journals idle longer than claudeCodeJournalDays and keeps fresh ones | 3/3 |
| `parallel-tools` | parallel Bash calls in one response: every call logs a paired result, once: turn delivers once per response, no lock is left | 3/3 |
| `once-turn-rearm` | once: turn rearms at PostToolBatch: the same inject is delivered again in the next response | 3/3 |
| `ask-approved` | an approved PreToolUse ask (permission prompt answered allow) runs the call and logs the override row | 3/3 |
| `stop-inject` | on: stop inject continues the session once with the hint | 3/3 |
| `shadow-rule` | a state: shadow block logs a would-be fire (delivered=false) and does not act | 3/3 |
| `odd-home-path` | REFLEX_HOME with spaces and a single quote: the generated hooks command still runs under bash | 3/3 |
| `steer-npm-to-pnpm` | node-pnpm pack: an npm call in a pnpm project is blocked and the model recovers with pnpm | 3/3 |
| `steer-pip-to-uv` | python-uv pack: pip install in a uv project is blocked and the model switches to uv add | 3/3 |

Model-dependent steps are kept to commands the prompt names exactly, and the checks read the log and hook answers rather than the model's wording wherever they can. Where a check needs the model to behave a certain way (two responses in `once-turn-rearm`), the scenario forces it (the second command is only in the first one's output) and states it as a precondition, so a model choice fails loudly instead of passing vacuously.

The two `steer-*` scenarios are the capability check: the prompt asks Haiku for the wrong tool on purpose, and the pass condition is that the pack's block holds and the model reaches the project's toolchain from the block message alone (`npm run greet` → `pnpm run greet`, `pip install six` → `uv add six`).

## Results

2026-11-02, `claude-haiku-5-5`, Claude Code 2.1.316, Linux cloud session, 6 jobs × 3 repeats: **75/75 passed**, 105s wall, $0.112. The first 15 scenarios also passed 15/15 on two earlier sequential runs. One earlier repeat run caught `once-turn-rearm` passing its calls in a single response (2/3); the scenario now forces two responses and passed 5/5 and 3/3 since.

Observed host behavior worth knowing (all consistent with SPEC §14):

- A `UserPromptSubmit` block is answered by Claude Code itself: the session result is `UserPromptSubmit operation blocked by hook:` followed by the reason (with its `— reflex <scope>/<id>` provenance) and the original prompt. No model turn runs and the cost is $0.
- A `PreToolUse` `ask` in headless `-p` mode with nobody to answer is denied (it shows up in the result's `permission_denials`); Reflex logs the fire as delivered, writes no `result` and no `override` row (§14.4). Answered allow through `--permission-prompt-tool`, the call runs and Reflex writes the `override` row.
- `claude -p --resume` fires `SessionStart`/`SessionEnd` again with the same id: Reflex opens a second `session` row, re-arms `end`, and a `once: session` inject stays spent (the resumed match is a shadow fire).
- Four parallel Bash calls in one response log four paired tool/result rows, one `once: turn` delivery and no leftover journal lock.
- Subagent tool calls fire under `<session_id>:<agent_id>` and the subagent writes no `session` or `end` row of its own.
- An invalid rule file is reported in the `SessionStart` notice while valid rules beside it keep acting.

Not covered here: Windows (PowerShell quoting of the hooks command, journal locks under Windows contention) and interactive approval by a person. The Windows paths are exercised by the unit tests and the lab host.
