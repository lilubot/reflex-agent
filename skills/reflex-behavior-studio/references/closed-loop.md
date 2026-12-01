# Closed-Loop Train, Audit & Tune Cycle

Develop and harden compiled skills iteratively with zero guesswork:

1. **Train / Upgrade**:
   - Start from a raw prose `SKILL.md` or author a Reflex-grade draft using `references/directives.md` and `references/brick-playbook.md`.
   - Compile deterministically: `reflex compile <SKILL.md> --deterministic --out <pack-dir> --json`.
   - Inspect the JSON report:
     - Raise `diagnostics.coveragePct` toward 100% by turning `unobservableSteps` into literal command checks or `<!-- reflex:step ... -->`.
     - Eliminate `inlineConditionalRisks` by moving branching rules into `<!-- reflex:guard ... -->` or `<!-- reflex:rule ... -->`.
     - Keep `thinPointer.withinBudget === true` and `diagnostics.residualRatio` low.

2. **Static Check & Graph**:
   - Run `reflex check --scope pack <pack-dir> --json` (zero `E1`–`E7` errors) and `reflex flow graph <pack-dir>/<flow>.md --json`.
   - Confirm `compiledProvenance()` carries `body-tokens=<N>`, `state: shadow` on all emitted files, zero `machinePathProblem`, and zero `scrub` leaks.

3. **Two-Pass Shadow Safety & Trace Replay**:
   - Pass 1 (as-emitted `state: shadow`): verifies zero active flow leakage, zero tool/stop refusals, and zero prompt/result interference.
   - Pass 2 (`--replay <trace.jsonl>` or `reflex trace --trace <trace.jsonl> --dir . --json`): walks canonical trajectories (including multi-flow stacks, `when: sub`, `fail:`->`ok:`, and `when: flow:`) and asserts zero false blocks and `done === true`.

4. **Divergence Tuning & No-Op Pruning**:
   - Replay recorded transcripts via `reflex tune --offline --flow <pack-dir> --runs <runs-dir> --out <tuned-dir> --json`:
     - Broaden step `act:` admissions where valid runs stall or trigger out-of-turn divergences.
     - Tighten or `when: flow:`-scope any `block`/`ask` rule that false-blocks passing runs; prune no-op rules that never fire or add value.
   - Promote from `state: shadow` to `state: active` only explicitly after clean replay across representative runs.
