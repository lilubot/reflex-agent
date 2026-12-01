# Closed-Loop Train, Audit & Tune Cycle

Develop and harden compiled skills iteratively with zero guesswork:

1. **Train / Upgrade**:
   - Start from a raw prose `SKILL.md` or author a Reflex-grade draft using `references/directives.md` and `references/brick-playbook.md`.
   - Compile deterministically: `bun scripts/compile-skill.ts <SKILL.md> --deterministic --out <pack-dir> --json`.
   - Inspect `compile-report.json`:
     - Raise `diagnostics.coveragePct` toward 100% by turning `unobservableSteps` into literal command checks or `<!-- reflex:step ... -->`.
     - Eliminate `inlineConditionalRisks` by moving branching rules into `<!-- reflex:guard ... -->` or `<!-- reflex:rule ... -->`.
     - Keep `thinPointer.withinBudget === true` and `diagnostics.residualRatio` low.

2. **Static Check**:
   - Run `bun scripts/flow-check.ts --scope pack <pack-dir>` (zero E1–E7 errors).
   - Confirm `compiledProvenance()` carries `body-tokens=<N>`, `state: shadow` on all emitted files, zero `machinePathProblem`, zero `scrub` leaks, and clean `cc-skill-lint`.

3. **Precision Corpus & Two-Pass Shadow Safety**:
   - Pass 1 (as-emitted `state: shadow`): verifies zero `activeFlows()` leakage, zero tool/stop refusals, and zero prompt/result interference.
   - Pass 2 (in-memory active simulation + `--replay <trace.jsonl>`): walks canonical trajectories (including multi-flow stacks, `when: sub`, `fail:`->`ok:`, and `when: flow:`) and asserts zero false blocks and `done === true`.
   - Add positive and negative precision assertions in `test/` and `conformance/`.

4. **Divergence Tuning & No-Op Pruning**:
   - Replay recorded CC/OMP runs (`scripts/flow-replay.ts`, `scripts/flow-tune.ts`, `scripts/recursive-tune.ts`):
     - Broaden step `act:` admissions where valid runs stall or trigger out-of-turn divergences.
     - Tighten or `when: flow:`-scope any `block`/`ask` rule that false-blocks passing runs; prune no-op rules that never fire or add value.
   - Promote from `state: shadow` to `state: active` only explicitly after clean replay across representative runs.
