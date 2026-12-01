# Full remediation and roadmap orchestration — 2026-10-25

## Authority and boundaries

Base: `origin/main@6752184d` plus local merges of PR #172 (including round-5 tooling and OCR bootstrap) and PR #169 (JIT procedure docs). Work branch: `orchestrated/full-roadmap` in `<local-workspace>/reflex/up-audit`.

Implement every upstream-current finding from the 2026-10-25 audit, all open in-repo enhancement tracks, and ROADMAP phases whose prerequisites pass. Findings already fixed upstream are covered by the baseline and need no reimplementation. Issue #125 concerns an external Gatekeeper source snapshot: preserve it as an external prerequisite, not a silent Reflex-source edit. Raw logs, private lab material, receipts and result evidence stay outside Git.

Global constraints: conformance first; test red before implementation; both runtimes for shared behavior; `src/types.ts` and SPEC change together with a commit-message reason; zero runtime dependencies; stdlib-only Python; Windows-first; handlers never throw into hosts; deliberate blocks fail closed; no production edits to external materials without a separately reviewed candidate; every paid burst requires its own explicit owner authorization; shadow-week and efficacy gates use real elapsed evidence, never fabricated completion.

## Execution map

### Wave A — regression contracts (parallel, tests/spec only)

A1. Flow contract: `conformance/flows.jsonl`, `conformance/flow-check.jsonl`, `conformance/README.md`, `docs/SPEC.md`, one focused fixture under `conformance/flows/`. Cover duplicate flow identity policy, all-edge transition limits and exclusive-producer recovery.
A2. Hermes state: `hermes/tests/test_adapter.py`, `hermes/tests/test_flow.py`, `hermes/tests/test_conformance.py`. Cover malformed/torn journals, TTL restart, deferred and undelivered delivery, project reload, session-ID isolation and cursor preservation.
A3. Hermes core: `hermes/tests/test_harness.py`, `hermes/tests/test_conformance.py`, `conformance/parse.jsonl`, `conformance/scrub.jsonl`. Cover JS regex dialect, UTF-16 boundaries, Windows trust retries, mutation trust, capacity and credential arguments.
A4. OMP runtime: `test/omp/flow.test.ts`, `test/omp/adapter.test.ts`, `test/core/flow.test.ts`. Cover duplicate flows, abandoned producers, queued-input retry identity, failure containment and built-artifact behavior.
A5. TS loop/core: `test/loop/lifecycle.test.ts`, `test/loop/config.test.ts`, `test/loop/log.test.ts`, `test/core/load.test.ts`, `test/loop/scrub.test.ts` (or nearest existing suite). Cover projected capacity, numeric ranges, first-open races, rejected-read accounting, secret arguments, scrub-once and bounded learning reads.
A6. Tooling/CI/lab: focused existing script and workflow suites plus new merge-queue failure harness. Cover API failure holds, run identity, verifier timeout, learned-result error gating, orphan server cleanup, harness-agent isolation, arm-prompt receipt and replay/precheck environments.
A7. Conformance infrastructure: `.gitattributes`, both conformance drivers, expanded pack/signature/outcome/project-key/gating/scrub vectors, nonempty-driver checks and two-way log interop.
A8. Reporting/learning roadmap: `test/omp/report.test.ts`, new focused dashboard/base-rate/stream tests. Cover flow reporting, estimated-token labels, traceability, G4 counting, L5/L6/L7 health evidence.
A9. Real-skill selection: read-only analysis of the frozen harvest; produce a private, hash-pinned selection and G1 preregistration skeleton. No paid execution.

Gate: run each targeted suite and record expected RED caused by the missing behavior. Do not edit production code in Wave A.

### Wave B — runtime remediations (parallel after RED)

B1. Flow engines: `src/core/load.ts`, `src/core/flow.ts`, `src/omp/flow-runtime.ts`, `hermes/reflex_hermes/runtime.py`, `hermes/reflex_hermes/flow.py`. Enforce unique flow identity (smallest safe contract: reject duplicates), release abandoned exclusive producers at turn boundaries, count every transition edge, and preserve all current `sets:`/`ok:`/`shared:` behavior.
B2. Hermes adapter: `hermes/reflex_hermes/adapter.py`, `hermes/__init__.py`, `hermes/reflex_hermes/replay.py`. Recover valid journal state, reject invalid entries without disabling guards, restore call-count TTL consistently, persist deferred delivery atomically, spend only on actual delivery, clear project-bound state on identity changes, digest complete session IDs, and preserve the home verdict cursor across sessions. Keep #118 stopWake behavior explicit.
B3. Hermes core/lifecycle: `hermes/reflex_hermes/core.py`, `hermes/reflex_hermes/lifecycle.py`, `hermes/reflex_hermes/scrub.py`. Enforce the shared regex/UTF-16 dialect, port bounded Windows trust retries, charge rejected reads, approve runtime mutations, calculate projected capacity and redact credential arguments.
B4. TS lifecycle/logging: `src/loop/lifecycle.ts`, `src/loop/config.ts`, `src/loop/log.ts`, `src/loop/scrub.ts`, `src/omp/session.ts`. Fix projected capacity and review/autoApply basis, validate all numerics, exclusive-create logs, scrub once, redact credential flags and bound/reuse learning reads without changing tombstone semantics. Document raw `root` as a deliberate local lane field rather than pretending it is scrubbed.
B5. OMP delivery: `src/omp/deliver.ts`, `src/omp/index.ts`, `scripts/smoke-omp.mjs`. Preserve retry identity during queued input, add explicit failure-containment coverage and execute built-artifact real-host smoke where local provider prerequisites permit.
B6. Harness agent: `scripts/harness-loop.ts`, `scripts/smoke-process.mjs`, `src/loop/distill.ts`, `scripts/install-harness-loop.ps1`. Make model transformation tool-free with isolated config and provider-only environment; return JSON through the trusted parent; tree-kill on timeout and report timeout distinctly.
B7. CI/merge queue: `.github/workflows/merge-queue.yml`, `.github/workflows/ci.yml`, `.github/workflows/ocr-review.yml`, `scripts/ocr-parse.py`, focused tests. Fail closed on API errors, bind dispatched runs, add timeouts, pin Bun/actions, remove installer races, use collision-free seeds and test inline OCR parsing.
B8. Lab runner: `scripts/lab-ab.ts`, `scripts/headroom.ts`, `lab/tasks-holdout/server-check/verify.mjs`. Correct learned-result recurrence gating, make verifier timeout unknown rather than failure, assert server cleanup, and add full/compiled+slim/none arms with byte-pinned materials and H4 screening.
B9. Complex workflow: `scripts/complex-workflow/run_omp.py`, `native_acceptance.py`, `dev_burst.py`, `trial_observation.py`, `usage_accounting.py`, `windows_process.py`. Require production prompt-delivery receipts, pass policy/pinned-Python environments to replay/precheck, remove dead Hermes-era measurement paths, single-source drift/usage semantics and decompose before crossing 1,000 LOC.
B10. Conformance implementation: resolve every legitimate new parity vector in both runtimes; retain honest platform-specific differences only behind explicit contract text. Add zero-dependency/import and temp-home test guards.

Gate: all targeted and full checks green; per-task independent spec+quality review clean; commit focused remediation units.

### Wave C — independent roadmap features

C1. Reporting: `src/loop/dashboard.ts`, `src/omp/command.ts`, `src/types.ts` only if an existing contract cannot carry the data, plus SPEC/README. Add flow starts/steps/blocks/stuck/done, compiled-rule fires, labelled counterfactual token estimates and harvest→admission→live-outcome trace links.
C2. Real-skill G1: hand-compile the selected pinned SOP into external flow/invariants/result hints plus slim reference skill; create H4-sensitive tasks and run provider-free screening/replay. Full, compiled+slim and none arms stay byte-pinned. Paid G1 requires separate owner authorization.
C3. G4: implement and run the deterministic offer→affirmation counter over the frozen 3,000-session corpus. If G4 fails, record the stop and do not build unneeded-stop mining. If it passes, add shadow learned stop blocks, no inject-only auto-promotion, and stop-outcome harm scoring conformance-first.
C4. L5: extend the existing lab rather than creating a second framework: unattended LIVE/BASE streams, late-window family ratios, maxActive health and verdict-evidence traces. Run offline gates and preregister the external stream.
C5. L6/L7: prepare adversarial/stale-rule and model/runtime/project-transfer protocols using the same runner. Execute only after L5 exits and required routes/prerequisites are approved.
C6. Structural cleanup after behavior settles: split `src/loop/learn.ts` by existing mining seams, consolidate rule-dir scanning and process supervision, and finish complex-workflow dead-code extraction. No parallel rewrites of the same modules.

Gate: full checks, real-host/provider-free smoke and independent review green. External efficacy stages remain explicitly blocked until their authorizations/data exist.

### Wave D — gated enhancements

D1. Compiler v0 only after real-skill G1 passes: offline `pnpm compile:skill`, model drafting with the isolated harness-agent path, deterministic admission, shadow pack output and source-hash/line provenance; deterministic renderer/gate tests and Gatekeeper golden comparison.
D2. Compile five real skills and run one-week shadow evaluation with divergence/would-be-block reports. G2 requires at least 3/5 valid without hand edits and a clean reviewed shadow week.
D3. G3 activation tooling: one-flow-at-a-time reviewed activation after one clean shadow week; preserve instant shadow rollback and receipts.
D4. Reassess `shared:`/`@seq` against actual consumers before compiler output targets them. Keep unless real usage evidence justifies the contract removal; if removal is chosen, do it conformance-first in both runtimes with persistence migration.
D5. Documentation cutover: one authoritative ROADMAP with explicit amendments and verdicts, corrected README/SPEC/lab/Hermes/deployment docs, completed-plan archive/status, current JIT links, CI confidence-level note, and #118 host-limit/external-wake semantics.

## Conflict/ruling map

- `src/core/load.ts`: B1 owns duplicate flow identity and rejected-read accounting; no parallel loader worker.
- `hermes/reflex_hermes/flow.py`: B1 owns transition bounds; B3 owns body/regex limits only after B1 lands, or B1 includes both to avoid a shared-file race.
- `src/loop/lifecycle.ts`, `config.ts`, `session.ts`: B4 owns all capacity/config changes; C3 stop-mining comes later.
- `scripts/lab-ab.ts`: B8 owns all arm/H4/stream extensions; no second lab-framework worker.
- `docs/ROADMAP.md` and lab docs: D5 owns final prose after verdicts exist; earlier workers supply implementation facts, not status claims.
- `shared:`/`@seq`: no speculative deletion before the consumer review in D4. Removing shipped support now would be scope-expansion, not remediation.
- External Gatekeeper #125: no Reflex-source patch can repair the cited external wrapper. Track it as an external prerequisite; do not modify another repository under this thread.
- Paid and week-long gates: code and offline preparation proceed; actual G1/G2/G3/L5–L7 completion cannot be declared without their evidence.

## Completion

Every task requires defined coordination artifacts, red/green evidence, independent review and a focused commit. Final gate is a clean whole-branch review plus two consecutive `pnpm check` runs and available real-host/provider-free smoke. Close only tasks with their actual evidence; mark paid/time/external stages blocked with exact prerequisites rather than claiming them complete.

Real-Git and ACL fixture families may use file-scoped Bun hang guards once framework preemption is demonstrated; host-dependent setup cost is not an implicit performance contract. Preserve explicit per-test deadlines, elapsed-time assertions and fail-closed production behavior, and verify the affected files with the pinned Bun before the next full check. Deadline adjustments do not establish the source of an observed delay.
