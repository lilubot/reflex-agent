# Reflex behaviour-layer program

Status 2026-11-12: scaffold and implementation ordering, based on Reflex `main` at `383d202`. These designs define implementation contracts, not deployment receipts. [ROADMAP](../../ROADMAP.md) owns ordering and gates; [SPEC](../../SPEC.md) owns shipped runtime behaviour.

## Goal

Make Reflex the layer that enforces, predicts and learns agent runtime behaviour across all tasks, aligned with the [Harness Playbook](https://stencil.so/blog/harness-playbook). Keep one TypeScript runtime on OMP and Claude Code; host differences are explicit capabilities, not a second policy engine.

## Owner rulings

Authority for these amendments: **owner ruling 2026-11-12**, recorded in the program context.

- **Directors approved:** lift the F2 sub-flow exclusion for the Director contract only. Build conformance-first, ship shadow-first, and keep `dev.reflex.flow` snapshot changes additive.
- **Fleet-pooled evidence approved:** registry R2-shaped counts-only export, never raw text, plus an orchestrator hub merge endpoint. This is not approval for the whole registry design.
- **`match: llm:` gets both judges:** an offline judge for scripts and replay, and an opt-in runtime judge against a local model endpoint only, bounded by timeout and fail-open. This narrowly amends “the runtime never calls a model”; it does not move compilation into the runtime.
- **P0-3 adopts the existing orchestrator plane program:** no second work object. Assist S2/S3/S4/S10 (#5340, #5341, #5522, #5527), then add replay-digest and reconciler-action tests. Its design is the companion orchestrator event-driven control-plane spec.

## Item map

Each R item is one implementation PR; a shared design does not combine its items into one PR.

| Item | Plan item | Scope | Design contract |
| --- | --- | --- | --- |
| R1 | P0-1 | Bind background completion facts to the original admitted call and support a declared fact source. | [Flow Directors and record facts](2026-11-12-flow-directors-and-record-facts-design.md) |
| R2 | P0-2 | Stack `run:` sub-flows with Director dispositions, visible yield ownership and bounded ForceTool escalation. | [Flow Directors and record facts](2026-11-12-flow-directors-and-record-facts-design.md) |
| R3 | P1-4 | Add optional usage and elapsed fields to existing log rows from host evidence. | [Evidence, cost, pooling and prediction](2026-11-12-evidence-cost-pooling-prediction-design.md) |
| R4 | P1-5 | Export registry R2-shaped aggregate counts offline, without transcript text, for hub pooling. | [Evidence, cost, pooling and prediction](2026-11-12-evidence-cost-pooling-prediction-design.md) |
| R5 | P1-6 | Compile a strict OMP/Claude Code capability rulebook with explicit unknowns and JSON output for the orchestrator. | [Host rulebook and replay](2026-11-12-host-rulebook-and-replay-design.md) |
| R6 | P2-7a/b | Add offline and opt-in local runtime `match: llm:` judging plus replay-scored forecast output. | [Evidence, cost, pooling and prediction](2026-11-12-evidence-cost-pooling-prediction-design.md) |
| R7 | P2-8 | Add branch/fork/compact/pause replay conformance, OMP compaction hooks and durable pause. | [Host rulebook and replay](2026-11-12-host-rulebook-and-replay-design.md) |

**P2-7c is already built:** G4-admitted learned stop blocks live in `src/loop/learn/stop.ts` and `src/loop/offer.ts`, shadow-only. Do not rebuild them or treat implementation as live benefit/harm evidence; see ROADMAP’s implemented stop-learning contract and SPEC §9/§10.

## Laws

- **Conformance first:** add the relevant `conformance/*.jsonl` cases before runtime changes. Designs specify acceptance cases; implementation updates `src/types.ts` together with `docs/SPEC.md` when changing that contract.
- **Shadow first:** new behavioural enforcement starts in shadow. Activation is separate from implementation and requires its applicable evidence gate.
- **Additive compatibility only:** add optional fields to existing log rows and snapshots. Deployed readers reject unknown row kinds (`src/loop/log.ts`, `KINDS`); forecast output must not introduce a new live log kind. The orchestrator consumes `dev.reflex.flow`, including `currentStep` and `guardHolds`; preserve existing fields and semantics.
- **No runtime dependencies:** use Node builtins; keep host wiring separate from shared runtime policy.
- **Fail open except deliberate blocks:** handlers never throw into the host. Missing capability or judge evidence remains unknown, not invented success. Intentional admitted blocks retain their documented brakes and owner hand-back path; judge timeout or failure cannot become a block.

## Ordering and deployment

**Wave 1:** R1, R2, R3, R5 and R7 in parallel. **Wave 2:** R4 and R6, after the evidence and capability contracts they consume settle. The cross-repo plane work follows the adopted plane program rather than adding an R8.

Downstream deployments remain at Reflex pin `5de902d` pending a separate rollout to `383d202`.

Cross-repo integration, consumer changes and rollout belong to the downstream consumer repository.
