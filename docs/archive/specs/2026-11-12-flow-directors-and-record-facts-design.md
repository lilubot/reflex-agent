# Reflex record facts and flow Directors

Status: design contracts, not runtime implementation. Baseline: `reflex` main `383d202`. R1 and R2 below are separate implementation PRs; neither changes a fleet runtime pin.

Authority: owner ruling 2026-11-12, approves P0-2 Directors/F2, conformance-first, shadow-first and additive `dev.reflex.flow` snapshots. This supersedes the F2 exclusion in `2026-10-16-reflex-flows-design.md` §§9.1/12, not SPEC §13 until the implementation lands. R1 implements P0-1; R2 implements P0-2. The unrelated registry design also uses R1/R2 phase names.

## 1. Baseline and limits

- `docs/SPEC.md` §§13.4/13.6 distinguish FACT intake (the admission step must still be current) from `ok:`/`fail:` (the admission step need not still be current). Preserve that distinction.
- `src/omp/flow-runtime.ts` consumes every binding in `result()` and clears remaining bindings on `turn()`. A successful background-start return therefore currently consumes an `ok:` line, including an unconditional line, before the job finishes.
- `src/omp/index.ts` registers `tool_result`, not async custom-message completion intake. `src/omp/pi-api.d.ts` does not currently expose completion-message details.
- `src/omp/tool-output.ts` deliberately refuses to normalize results with `details.async`. Do not simply remove that guard.
- `src/claude-code/hook.ts` recognizes `PostToolUse`/`PostToolUseFailure` and `PostToolBatch`, but no background-completion hook. SPEC §14's process-per-event journal must retain equivalent synchronous behavior.
- `src/core/flow.ts` rejects `run:` today. The current finite checker checks one flow; independent roots use block-wins.
- `#211` supplies the existing `dev.reflex.flowstuck` machine-failure record; `#212` supplies `read:`; `#215` supplies one-step-per-batch; `#221` supplies `fail:`. These are not new features to rebuild.

No new runtime dependency, general command executor, timer, cross-seat dispatcher or `@seq` extension belongs in either PR. `shared:` and `@seq` keep their existing behavior; D4 remains proposal-only.

## 2. R1: facts from the system of record

### 2.1 Verified OMP completion shape

`omp://tools/bash.md` documents initial `details.async = {state: "running", jobId, type: "bash"}` and later `async-result` delivery, not a second `tool_result`. `omp://extensions.md` documents custom-message lifecycle notifications.

The OMP source (`packages/coding-agent/src/session/async-job-delivery.ts`, `buildAsyncResultBatchMessage`, lines 124–198) verifies this envelope:

```ts
{
 role: "custom", customType: "async-result", attribution: "agent",
 content: string | Array<{type: string; text?: string}>,
 display: true, timestamp: number,
 details: {
  meta: {source: {type: "report", value: "background job delivery"}},
  jobs: Array<{
   jobId: string; type?: string;
   status?: "running" | "completed" | "failed" | "cancelled";
   agentId?: string; label?: string; durationMs?: number;
   meta?: unknown; schema?: unknown;
  }>;
 }
}
```

There is **no `toolCallId` or per-job result text in `details.jobs`**. `agentId` is not the originating call id. `content` is a rendered `<system-notice>` containing one job, or ordered `── Job <id> (<command>) ──` sections. Commands are single-line, middle-elided at 400 characters. The companion `prompts/tools/async-result.md` supplies the wrapper; `session/agent-session.ts` formats oversized results as previews/artifact links before rendering. `tools/bash.ts` reports terminal output and metadata through its progress callback, but this is not a promised second `tool_result`.

Installed-host parity with that local checkout is **[UNVERIFIED]**. The implementation must fixture the supported envelope/template and treat a different shape as unsupported, not guess ids from prose. No raw job-result extension API is assumed: `getAsyncJobSnapshot()` exposes job summaries, not output.

### 2.2 Admission, running and completion

Use one shared result-intake path with a small OMP decoder. The runtime seam accepts `{call, text, isError, phase, job?}`; `phase` is `running` or `final`. Synchronous calls use `final` by default.

1. At admission, retain the existing per-flow binding: writer session, flow key/hash, generation `gen`, admission step, act/read ownership and call fields. Only a call actually admitted by Reflex can bind.
2. On the initial Bash return with valid `details.async.state === "running"`, bind its `jobId` to that original `toolCallId` and its exported admission binding. Apply **no** FACT, `ok:` or `fail:` line, even if text already contains FACTs or the `ok:` left side is empty. An async flag with an unknown/malformed state is also not successful completion; reject it without assignments.
3. The initial return settles its foreground batch slot. The pending job is not counted by `inFlight()` for one-step-per-batch delivery, but still occupies the run's exclusive producer slot when it matched `from:`. Turn boundaries release abandoned foreground bindings as today, not acknowledged running jobs. This requires separate batch-settled and producer-pending bookkeeping.
4. Observe finalized `message_end` messages with `role: "custom"` and `customType: "async-result"`. Validate each `details.jobs` identity/status and decode its output separately. Bind by `(writer session, jobId) → original call → flow generation`; never bind by command text, label, arrival step or `agentId`. A missing/duplicate job id, a mismatching type, an unbound job or an unrecognized wrapper applies nothing. Do not call `start("result", …)` for this custom message: completion cannot itself activate/re-enter a flow.
5. A `completed` job enters ordinary non-error `final` intake. A `failed` job enters error `final` intake; nonempty output can match `fail:`, never FACT or `ok:`. `cancelled` releases the binding with no assignments and does not masquerade as a failing command. A `running` update never settles or applies facts.
6. Final intake consumes the job once. Duplicate delivery, a later foreground result for that job, or replay of the same finalized message cannot apply again. Atomically persist the fact change and removal from pending state in one flow snapshot. Unknown jobs produce no assignments; diagnostic rejection must not create a new run.
7. Re-entry invalidates pending jobs of the old generation even when the step name is the same. A completion for an inactive/discarded flow cannot reactivate it. Old work may finish in OMP, but cannot set the new run's facts. No job cancellation is implied.
8. For a still-live same-generation binding whose step changed: FACT and declared-source intake reject under §13.4 rule 4; `ok:`/`fail:` still use the admission step's lines, exactly as synchronous late results do. Free facts retain §13.4's exception. Do not silently tighten ordinary late `ok:` behavior as part of this change.
9. A message containing several jobs applies them in the order of `details.jobs`, with no step instruction until all have been considered. Other foreground calls still in that batch suppress delivery as before. A pending background job alone does not suppress the current instruction. Pause/shadow continue evaluating but never deliver; shadow never serializes producers.

Persist pending identities only in the selected branch's snapshot. Restore binds a pending job only when its saved writer/session and generation still match. A branch without that admission cannot acquire it by seeing the completion. No log row is replayed as state.

### 2.3 Decoding text without manufacturing facts

The current host gives rendered text rather than raw per-job output. Implement only the documented single-job and batch templates, behind one pure decoder tested with verbatim host fixtures:

- Exactly one text body is supported (a string, or one text content block plus non-text blocks). Require the outer wrapper, metadata job order and exact job ids to agree. Reject unknown extra sections, duplicate section markers, nested/unterminated wrappers or output that makes section boundaries ambiguous. A job that prints a lookalike separator must fail closed, not donate text to another job.
- Remove only the enclosing host wrapper/headlines. Do not parse one FACT block from the combined message. Do not unescape arbitrary job text or follow artifact URLs, `schema` data, `proc://` text or a model-echoed completion.
- Previews, incomplete captures and output with host truncation/minimization notices cannot supply FACTs; reject that FACT intake and request the declared synchronous read again. `ok:`/`fail:` may inspect the delivered text, but truncation is not an unconditional success signal: reject incomplete final captures for assignment intake as well.
- Add an async-specific normalizer, not a relaxation of the synchronous one. A successful bound Bash job may remove the exact terminal `Wall time: <seconds, two decimals> seconds` suffix only with finite nonnegative `details.jobs[i].durationMs`, and only when the displayed time is no greater than that duration rounded **up** to a centisecond. This duration is the host's enclosing job time, not a new fact. A following exact temporary-shell notice additionally needs the original call's corroborated overlap; otherwise leave the suffix intact. Clock anomalies/mismatches fail closed. Do not strip arbitrary trailing lines or reuse the whole delivery's `meta` as an individual job's capture metadata.
- Any suffix not corroborated this way remains output, so the strict trailing FACT parser rejects a non-trailing block. This is metadata corroboration, **not authenticated output provenance**. Keep raw/model-visible content and ordinary rule logs unchanged.

A rejected/truncated async FACT result releases the producer slot. The recovery is a fresh `read:`, not polling, retries or reading an output artifact as a new producer.

### 2.4 Declared producer, keeping `read:`

Add optional `source:` to a `read:` step only. It names a literal direct-command argv prefix, not a second matcher or executable code stored in the flow:

```markdown
## facts
from: command~^seat facts\b
work: ready | waiting

## census
when: work=?
read: command~^seat facts\b
source: seat facts
sets: work
Read current seat state with `seat facts --seat reviewer --reflex-run <run>`.

## waiting
when: work=waiting
terminal: wait
Wait for the scheduler.

## ready
when: work=ready
terminal: done
State is ready.
```

For a source step, the runtime includes `Reflex run: <gen>` with its instruction (also in the full block reason). The invocation must contain exactly one literal `--reflex-run <gen>` argument. A producer returns:

```text
<optional evidence summary>
REFLEX-RUN <gen>
FACT work=ready
```

The `REFLEX-RUN` line must occur exactly once and immediately precede the trailing FACT block; it is correlation metadata, not a fact or `FACT @…` extension. A wrong/missing/repeated marker rejects the whole source set. The generic `factBlock()` grammar does not change. The source step's `sets:` remain atomic and complete; the marker cannot make an undeclared value valid.

Admission must satisfy all three checks: existing `read:`/`from:` matching, direct-command argv-prefix equality with `source:`, and the current run argument. A source mismatch refuses the producer call with the current step's full instruction; it does not fall back to the broad `from:` path. Source-owned facts are not free and cannot be supplied through another act, a looser read or a free-fact escape hatch. Existing flows without `source:` keep their current semantics. Calls admitted as a source read at another non-terminal step retain that admission step and must still find it current at result time.

The command recognizer accepts literal argv words separated by whitespace, with single/double quotes only to quote literal whitespace in a word/path. Reject shell operators, redirections, comments, newlines, substitutions, expansions, escape sequences, environment assignments and wrappers (`sh -c`, `env`, pipelines, `&&`, `echo …`). Compare the complete executable token, not its basename; case-sensitive token equality, with no path resolution. An absolute installed executable path is preferred; a bare binary name relies on the operator-controlled PATH. This is a restricted recognizer, not a general shell parser. Unknown syntax is not a declared source invocation. Source declarations are capped at 256 characters and 8 prefix words; invocation processing uses the existing 20,000-character input cap.

The producer's own contract is to query ledger/work/PR records at invocation time and compute enumerated values, never echo user-supplied fact values, accept an arbitrary `--output` payload or replay cached model prose. The orchestrator's separate seat fact-source change implements that command; Reflex does not query the orchestrator's database.

**Threat limit.** The run UUID is visible and not a secret/signature. Binding rejects stale output, unadmitted calls and `echo FACT …` masquerading as the source, but cannot prove an operator-trusted executable, its PATH resolution or writable producer code is honest. An agent that can replace that executable can emit a forged current-run marker. Protect the producer with existing filesystem/permission controls; do not claim cryptographic attestation. Existing broad `from:` matchers remain an acknowledged echo risk until the pack opts into `source:`.

### 2.5 Types, SPEC and evidence

In the R1 PR, change SPEC §§13.2–13.4 (source grammar/validation/facts), 13.6 (pending jobs versus batch calls), 13.8 (snapshot/rejections), 14.3/14.6 (host support), and §9 (optional fields on existing rows). New `src/types.ts` contract:

```ts
// Additive to FlowStep; only legal with read: and sets:.
source?: { argv: string[] };

export interface FlowResult {
 call?: string;
 text: string;
 isError: boolean;
 phase: "running" | "final";
 job?: { id: string; state: "running" | "completed" | "failed" | "cancelled" };
}

// Move the existing serializable binding shape from flow-runtime.ts into types.ts,
// without removing gen/from/shared/step/act/read/fields.
// Add to that binding:
source?: { argv: string[]; run: string };

// Optional additions to the existing kind:"flow" row, not new row kinds/events:
job?: string;
intake?: "tool-result" | "async-result" | "source";
```

Name the shared binding type `FlowCallBinding`; `ExportedBinding` uses it instead of maintaining a second shape. The existing Run shape gains optional `pendingJobs`, an array of `{job, call, writer, binding: FlowCallBinding, overlapped}` for that flow, capped at 32 entries per run and 128 per writer. Overflow does not evict a live binding or accept the running return: log `reject`, notify, and require a new synchronous read; its later unbound completion cannot apply. Completion removes an entry; re-entry/discard drops that run's entries. Turn changes do not. Restore rejects malformed pending entries rather than attaching them to a different run. Move the named serialized Run shape to `types.ts` as `FlowRunSnapshot` without changing any existing field.

Use existing `flow` events `facts` and `reject`; preserve `call` as the **original** admitted call. Source facts carry `intake: "source"`; an async source result also carries `job`. Stable rejection reasons: `previous flow run`, `source command mismatch`, `source run mismatch`, `async payload unsupported`, `async output incomplete`, `async job cancelled`, `pending job cap`. Log no run token as raw command output beyond existing bounded/scrubbed logging. No `fired` row, fabricated tool call or new log kind.

### 2.6 Conformance rows and tests

Extend the existing flow driver, not a second replay engine. Add `signal.phase`, `signal.job`, and normalized `async-result` events with `jobs: [{job, text, state}]`; adapters' fixture tests map real messages into this language-neutral shape. A `running` result settles the batch only. The driver gets optional row-level `runIds` to inject deterministic generations, and `expect.facts`, `expect.reject` and `expect.pending` (sorted job ids). These are assertions on runtime evidence/state, not alternate inputs to it. Test both normalization and rejection separately from the decoder fixtures.

These concrete rows are to land in `conformance/flows.jsonl` before implementation; referenced fixtures below are new files under `conformance/flows/` in that same PR:

```jsonl
{"id":"async-running-is-not-ok","runIds":["11111111-1111-4111-8111-111111111111"],"files":{"async-ok.md":{"content":"---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\nx: yes\n## work\nwhen: x=?\nact: command~^tool work$\nok: => x=yes\nWork.\n## fin\nwhen: x=yes\nterminal: done\nDone.\n"}},"steps":[{"signal":{"event":"prompt","fields":{"text":"go"}},"expect":{"text":["work"]}},{"signal":{"event":"tool","call":"c1","fields":{"tool":"bash","command":"tool work"}},"expect":{"block":null}},{"signal":{"event":"result","call":"c1","phase":"running","job":{"id":"bg_1","state":"running"},"fields":{"tool":"bash","text":"FACT x=yes"}},"expect":{"text":[],"facts":[],"pending":["bg_1"]}},{"signal":{"event":"turn","fields":{}},"expect":{"pending":["bg_1"]}},{"signal":{"event":"async-result","jobs":[{"job":"bg_1","state":"completed","text":"finished"}],"fields":{}},"expect":{"text":["fin"],"facts":[{"x":"yes"}],"pending":[]}},{"signal":{"event":"async-result","jobs":[{"job":"bg_1","state":"completed","text":"finished"}],"fields":{}},"expect":{"text":[],"facts":[]}}]}
{"id":"async-record-facts-final","files":{"async-facts.md":{"content":"---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\nfrom: command~^tool census$\nx: yes\n## census\nwhen: x=?\nread: command~^tool census$\nsets: x\nRead the record.\n## fin\nwhen: x=yes\nterminal: done\nDone.\n"}},"steps":[{"signal":{"event":"prompt","fields":{"text":"go"}},"expect":{"text":["census"]}},{"signal":{"event":"tool","call":"c1","fields":{"tool":"bash","command":"tool census"}},"expect":{"block":null}},{"signal":{"event":"result","call":"c1","phase":"running","job":{"id":"bg_facts","state":"running"},"fields":{"tool":"bash","text":"FACT x=yes"}},"expect":{"facts":[],"pending":["bg_facts"]}},{"signal":{"event":"turn","fields":{}},"expect":{"pending":["bg_facts"]}},{"signal":{"event":"async-result","jobs":[{"job":"bg_facts","state":"completed","text":"record read\nFACT x=yes"}],"fields":{}},"expect":{"text":["fin"],"facts":[{"x":"yes"}],"pending":[]}}]}
{"id":"async-completion-cannot-cross-reentry","files":{"pr-gate.md":{"from":"flows/pr-gate.md","replace":[]}},"steps":[{"signal":{"event":"prompt","fields":{"text":"github-pr-gate x/y#7"}},"expect":{"text":["census"]}},{"signal":{"event":"tool","call":"old","fields":{"tool":"bash","command":"/Users/example/.hermes/profiles/gatekeeper/bin/gate census x/y 7"}},"expect":{"block":null}},{"signal":{"event":"result","call":"old","phase":"running","job":{"id":"bg_old","state":"running"},"fields":{"tool":"bash","text":"running"}},"expect":{"pending":["bg_old"]}},{"signal":{"event":"prompt","fields":{"text":"github-pr-gate x/y#7 retry"}},"expect":{"text":["census"],"pending":[]}},{"signal":{"event":"async-result","jobs":[{"job":"bg_old","state":"completed","text":"FACT pr=closed"}],"fields":{}},"expect":{"text":[],"facts":[]}},{"signal":{"event":"stop","fields":{}},"expect":{"stop":"user/pr-gate#census"}}]}
{"id":"source-current-run-only","runIds":["11111111-1111-4111-8111-111111111111"],"files":{"source.md":{"from":"flows/source.md","replace":[]}},"steps":[{"signal":{"event":"prompt","fields":{"text":"go"}},"expect":{"text":["census"]}},{"signal":{"event":"tool","call":"echo","fields":{"tool":"bash","command":"seat facts --reflex-run 11111111-1111-4111-8111-111111111111; echo FACT work=ready"}},"expect":{"block":"user/source#census"}},{"signal":{"event":"tool","call":"c1","fields":{"tool":"bash","command":"seat facts --seat reviewer --reflex-run 11111111-1111-4111-8111-111111111111"}},"expect":{"block":null}},{"signal":{"event":"result","call":"c1","fields":{"tool":"bash","text":"REFLEX-RUN 22222222-2222-4222-8222-222222222222\nFACT work=ready"}},"expect":{"facts":[],"reject":["source run mismatch"]}},{"signal":{"event":"tool","call":"c2","fields":{"tool":"bash","command":"seat facts --seat reviewer --reflex-run 11111111-1111-4111-8111-111111111111"}},"expect":{"block":null}},{"signal":{"event":"result","call":"c2","fields":{"tool":"bash","text":"REFLEX-RUN 11111111-4111-4111-8111-111111111111\nFACT work=ready"}},"expect":{"facts":[{"work":"ready"}],"text":["ready"]}}]}
```

`flows/source.md` is the §2.4 example with frontmatter `flow: 1`, `start: prompt text~^go$`; do not substitute mocked fact acceptance for the real parser. Also add these named rows with exact expectations:

| Row | Required assertion |
|---|---|
| `async-fact-step-changed` | Another admitted result changes the step; same-run late FACTs reject with the existing current-step reason; no facts apply. |
| `async-ok-step-changed` / `async-fail-step-changed` | Same sequence using admission `ok:`/`fail:`; first matching line applies despite step change. |
| `async-failure-never-facts` / `async-cancelled` | Failure can set only a matching `fail:` line; cancellation sets nothing and releases pending. |
| `async-batch-job-isolation` | Two jobs with distinct original calls; no facts cross calls, one final step instruction, duplicate ids reject. |
| `source-cannot-bypass-via-other-producer` | A broad `from:` act/read cannot set a source-owned fact, even with the correct visible marker. |
| `source-read-step-changed` | A source read admitted from a later act applies only while that admission step remains current. |
| `source-atomic-and-trailing` | Missing sets member, duplicate marker, undeclared value, marker after FACTs and intervening line each reject atomically. |
| `async-pending-caps` | 32/run and 128/writer accepted pending bindings; the next one is rejected without eviction or success facts. |

Parser rows cover `source:` on act/terminal, empty/oversized source, shell syntax, duplicate source and a fact assigned by both a source read and an unrelated producer (E1). Multiple source reads may own the same fact only if their argv prefixes are identical. Matcher overlap cannot be proven generally; runtime source ownership still enforces admission.

OMP adapter tests use real single/batch/custom-message fixtures, long output, image-plus-text content, duplicate/reordered ids, forged separators, failed/cancelled jobs, and the corroborated/mismatched wall-time suffix. Restore tests cover selected-branch inclusion/exclusion, turn crossing, session switch and duplicate completion after restart. Existing `ok-late-result`, `ok-reentry`, `read-*`, `fail-*`, pause and shadow rows remain unchanged. Synchronous declared-source rows replay through `test/claude-code/conformance.test.ts` with a fresh hook process per signal.

**Claude Code support:** the Reflex adapter provides no equivalent background final-result binding, so background completion intake is **unsupported** in this PR. Whether an upstream completion hook exists is **[UNVERIFIED]**, not evidence of upstream absence; R5's `backgroundResults` remains `unknown` for Claude Code. Never synthesize completion from assistant text, `TaskOutput` prose or `Stop`. A `PostToolUse` response explicitly identifying a still-running/background task is classified as running, with no `ok:`/FACT intake; the response discriminator is **[UNVERIFIED]** until a supported-host fixture pins it. Until that fixture exists, calls admitted with Bash `run_in_background: true` must not supply assignments at their initial return, and packs requiring record facts use synchronous declared reads. The Claude driver must explicitly report unsupported async-result rows, never silently count them as replays; shared synchronous rows still run on both hosts.

### 2.7 Shadow, rollout and acceptance

Land corpus/decoder fixtures first, then core intake and adapter wiring in one R1 PR, together with SPEC/types and the conformance README. Shadow the migrated source flow beside the existing pack; do not change the active pack automatically. Review every accepted set's original call/run/source, stale rejection, malformed completion and zero-fact running return. Promote one pack explicitly only after its fixture replay and live shadow trace are clean. Fleet adoption is a later pin bump, not part of this PR. Recovery from unsupported completion shapes is the declared synchronous read.

R1 acceptance: a real OMP background producer advances its original run exactly once on final completion, never on its running return; re-entry/step binding, error routing, pending restoration and caps hold; a direct current-run source read routes ledger-derived facts while echo/stale/unadmitted output cannot; synchronous behavior remains conformant on both hosts; unsupported host shapes are visible and apply no assignments. The implementation author runs targeted `bun test` files, then the repository's `pnpm check` gate. This design-only change runs no gates.

## 3. R2: the Director contract

### 3.1 Grammar and child interface

A Director is a normal root flow containing `run:` steps. Add no second workflow language:

```markdown
---
flow: 1
start: prompt text~^go$
state: shadow
---
## facts
## review-child
when: review=?
run: user/review
Run the review child.
## reviewed
when: review=done
terminal: done
Review completed.
## await-review
when: review=wait
terminal: wait
owner: reviewer
Reviewer owns the next review wake.
## ask-owner
when: review=user
terminal: user
owner: user
An owner decision is required.
```

The child `user/review` uses `start: parent`; it cannot activate on prompt/tool/result signals. `run:` names an exact loaded `<scope>/<id>` identity, not a filename or ambiguous stem; missing, untrusted, invalid or non-parent-start children fail load of the referencing root. Never silently fall back to a same-stem file in another scope. Existing project trust and load gates apply to every child.

`run:` excludes `act:`, `read:`, `source:`, `sets:`, `ok:`, `fail:` and `terminal:`. `when:`, body and optional `recap:` remain required/available as for existing steps. Each distinct child's id creates an implicit parent fact with values `done | wait | user`, initially `?`; include it in the existing fact/space caps. A declared fact or another child identity colliding with that id is E1. An implicit return fact is never free, never a `sets:`/`ok:` target and never writable by FACT output. Thus this example legitimately has no authored facts: its implicit `review` fact makes the effective fact set nonempty. A `run:` step must guard on its own return fact being `?`; a child is invoked once per parent run. A second invocation requires root re-entry, not an undeclared reset operation.

When the run step becomes current, push a fresh child run with unknown facts and its own generation. The parent is suspended. Reaching **any** child terminal pops it and atomically assigns its terminal value to the parent's implicit return fact, then recomputes the parent step. Child `wait`/`user` are returned outcomes, not asynchronous child suspension: the parent decides whether to recover or yield. Only a settled root `wait`/`user` permits host stop. This follows F2's terminal-return interface without introducing a scheduler.

Add `owner: <id>` on wait/user terminals only, using the existing name grammar (1–48 lowercase letters/digits/underscore/hyphen, starting with a letter). It is required on every wait/user terminal in a stack-capable root or child. Old unstacked files may omit it, projecting `scheduler` for wait and `user` for user. An owner is a visible routing label, not a dispatch or authority grant. Body text explains what is owed. A child return can route to a parent act instead of yielding; the final snapshot then correctly has no yield owner.

### 3.2 Stack execution and dispositions

Use the existing flow runtime as the deep module; adapters supply events and persistence, not separate Director implementations. Each root has one ordered stack, root first, leaf last. Only the leaf chooses an instruction, accepts an admission or enforces an act within that stack. A suspended parent's non-current acts cannot veto its child's acts. Parent facts do not accept tool output while suspended. Child facts and generations are private; return facts are the only cross-frame assignment.

Dispositions are observable runtime decisions, not new model-generated commands:

| Disposition | Existing signal/construct | Meaning |
|---|---|---|
| Pass | A tool call unrelated to a non-forcing leaf, or no active root | No intervention from this stack. Other roots/rules may still block. |
| Continue | Non-terminal instruction/stop refusal or an out-of-turn act block | This leaf owns the next action; full body in refusal, existing provenance suffix. |
| Yield | Root `terminal: wait` or `terminal: user` | Keep the root active; allow stop, persist exact owner/step/terminal. No automatic wake. |
| Push | A current `run:` step | Suspend parent, create child; stabilize before delivering a leaf instruction. |
| Done | A child terminal return or root `terminal: done` | Pop/assign on child; deactivate on root, preserving existing done-body delivery. |
| Fail | Stuck/brake/cap or failed escalation | Stop enforcing the whole stack, allow stop and emit the existing flowstuck record as `needs_owner`. Never convert failure into a successful child return. |

Push/Done are recorded transitions; the post-event snapshot holds the final settled disposition (for example Continue after Push). Emit only the settled leaf's instruction, not intermediate parent/child steps. Terminal-return bodies that are not the settled root body remain evidence, not extra injected instructions. Preserve #215's batch barrier.

Multiple independent roots retain existing ordered evaluation and block-wins/conflict evidence. **Only members of one stack stop evaluating independently.** A child definition may be used by several roots; instantiate distinct frames/generations, never share its facts or an active Run object. Independent root conflicts are not automatically resolved by pushing or choosing a winner. Shadow roots still observe those conflicts but deliver nothing. The root's shadow/paused status gates the entire stack; a shadow child under an active root makes that stack observational too, never partially enforced.

Root re-entry discards all children/pending admissions and starts a fresh root generation. Root TTL/facts are frozen for admission while suspended, but wall-clock/tool-call aging still occurs; after return, recompute with expiry before routing. A loaded hash change/removal of any frame discards the whole stack once. Branch restore cannot join frames from different root snapshots.

### 3.3 Additive snapshot and types

Keep the exact existing envelope and every Run field: `key`, `run.hash`, `active`, `gen`, `facts`, `injected`, `stuck`, `blocks`, `braked`, `err`, `seq`, `seen`, and R1's optional pending jobs. Do not rename them, move them, repurpose `run` as the leaf or replace `facts` with another representation. These fields are consumed by downstream host readers; preserve them until coordinated migration.

Add only the optional `stack` sibling, in the **same** `dev.reflex.flow` snapshot:

```ts
export type FlowDisposition = "Pass" | "Continue" | "Yield" | "Push" | "Done" | "Fail";
export interface FlowYieldOwner {
 flow: string; step: string; owner: string; terminal: "wait" | "user";
}
export interface FlowStackSnapshot {
 version: 1;
 frames: Array<{key: string; run: FlowRunSnapshot; parentStep?: string}>;
 disposition: FlowDisposition;
 yieldOwner?: FlowYieldOwner;
 force?: {
  flow: string; step: string;
  stage: "inject" | "block" | "native" | "fail";
  attempts: number;
 };
}
export interface FlowSnapshot {
 key: string;
 run: FlowRunSnapshot;
 stack?: FlowStackSnapshot;
}
```

The outer `key`/`run` are the root identity/state; `frames[0]` repeats that same root state. A snapshot whose two root copies disagree is invalid; do not guess which branch to trust. One root snapshot atomically contains all frames, return assignments, pending jobs and escalation/yield state. Do not persist a second standalone child snapshot or partially restore a stack from last-per-child rows. Legacy snapshots without `stack` restore as singleton roots, preserving their counters. Stacked snapshots invalid for the current definitions discard the stack visibly; do not resume just the parent. A snapshot's `yieldOwner` is present only when its settled disposition is Yield, and cleared on re-entry, Continue, Done or Fail. It is also shown in `/reflex status`.

Other `src/types.ts` changes:

- Extend `Flow.start` with the **additional** `{event: "parent"}` branch; do not change existing signal-start objects.
- Add `FlowStep.run?: string`, `FlowStep.owner?: string`, `FlowStep.forceTool?: string` and `Flow.returns?: {fact: string; child: string}[]` (parser-generated implicit return facts).
- Use R1's named `FlowRunSnapshot`/`FlowCallBinding` types; R2 does not require async intake to be enabled. Add optional `rootGen` and `frame` to `FlowCallBinding`: a stacked admission requires root generation `rootGen`, leaf key `frame`, and existing `gen` as leaf generation. Export bindings keyed by root identity; a child shared by two roots therefore has two independent binding members. A popped child cannot satisfy another instance.
- Add optional fields `disposition`, `stackRoot`, `depth`, `child`, `terminal`, `yieldOwner`, `forceStage` to existing `kind: "flow"` log rows. `yieldOwner` has the shape above; depth counts root as 1. No new row kinds or `FlowLogEvent` values are necessary.

Use `step` rows for Push/Continue/Yield and root/child transitions, `done` for a terminal return, `block` for delivered refusals, and existing `stuck`/`brake` for Fail. Retain all old required fields, ids and error-hash semantics. `dev.reflex.flowstop` keeps `{key}` with the root key; optional leaf identity is additive. The single `dev.reflex.flowstuck` record remains `{key,event,step,reason,err?}` with root key and responsible leaf step, adding `stackRoot`, `leaf`, `disposition: "Fail"`, `needs_owner: true`, and the frame identity path. `event` stays `stuck` or `brake`; do not introduce a competing machine-failure record.

### 3.4 ForceTool escalation and brakes

The escalation is bounded enforcement, not a runtime-created tool call. Add optional step `force: <tool-name>` (stored as `forceTool`) on act steps only; it names a literal host tool, not arguments or a command. A nonempty tool name is at most 64 characters (`[A-Za-z0-9_.:-]+`). It cannot lower permissions. No ForceTool escalation applies to old singleton flows unless they opt into this step key; stacks use the inject/block/fail stages even without a named native tool.

1. **Inject:** deliver the settled leaf body using existing delivery rules. This is the initial force stage for an actionable leaf; suppressed shadow/pause delivery consumes no enforcement attempt.
2. **Block other acts:** on the first no-progress refusal, enter block stage and refuse out-of-turn acts. In this stage also refuse tools that match no current act/read (not just acts declared elsewhere), so unrelated tools cannot evade forcing. Current act, valid declared reads and the existing lone-help exemption remain available. Independent reflex/host permission blocks still win.
3. **Native tool choice:** use R5's `resolveHost(book, host, version).nativeToolChoice`; only `=== "named"` authorizes this stage, meaning the rulebook has established free named-tool choice for that host context. `"none"` and `"unknown"` skip it. Both shipped host profiles are `"unknown"`. A missing named `force:` tool or an unrepresentable matcher also skips it. Do not infer support from `setActiveTools`, approval hooks, `before_provider_request` or tool-call blocking. At the bound, record the skip and Fail; never call a provider or mutate permissions as a fallback. A future free adapter may request the named tool once, without inventing args or executing the command itself.
4. **Fail:** if no progress after that one native opportunity, or no free opportunity exists at the bound, stop enforcement and persist the #211 flowstuck record. `needs_owner` is the machine outcome; there is no hidden automatic retry/restart or forged terminal result.

Use the existing `flowStuckAfter` and `maxStopBlocks`, not new configurable budgets. A stack's force attempt counter increments on each delivered stop refusal, each delivered forcing-tool refusal, or each completed current act that leaves the same effective facts/step. Count one event once. Only a changed fact value or changed leaf step is progress; re-reading/reassigning unchanged values cannot rearm escalation. The first attempt enters block stage. At the **next** no-progress event after `flowStuckAfter` attempts, try the single native opportunity if free, otherwise Fail before delivering another refusal. With a bound of 2, two refusals are delivered and the third stop fails open with needs_owner evidence. A native request's next no-progress event fails immediately. Root `maxStopBlocks` counts only delivered stop refusals across all frames; at that bound the next refusal becomes Fail rather than another native request. Push/pop alone cannot reset either counter; real changed facts/steps reset the force counter, while only root re-entry resets the root stop budget. Existing singleton brake semantics stay unchanged.

An actual host continuation/tool-choice request must be reported as delivered before an attempt is consumed; failures in an adapter never imply the model saw an instruction. Pause records no forced refusal or attempt, and unpause resumes the saved stage. Shadow simulates routing and logs would-be decisions as divergence only, never writes delivered stop state or flowstuck needs_owner records.

### 3.5 Checker, caps and SPEC edits

Change SPEC §§13.1–13.3 (parent start/run/owner/force), 13.4–13.6 (frame ownership, terminal returns, precedence, escalation and brakes), 13.7 (stack checker), 13.8 (additive state/evidence), 13.9 and 14.6 (capability gating and process-per-hook replay), plus §9's optional row fields. Amend the older F2 design's status/cross-reference, not its historical incident evidence.

`flow:check` resolves a supplied file/dir inventory before checking roots; checking a root file alone reports a missing child rather than guessing a neighboring scope. Resolve/load dependencies deterministically by flow key, then step order. Parse and check remain pure; filesystem discovery is outside the checker. Per-file reports remain available, with an additional per-root stack report.

The checked state is the ordered frame path, each frame's finite fact assignment and suspended run step. Push creates all-unknown child facts; only leaf act/read/free-fact edges execute; child terminal pop assigns one implicit return value. Parent facts are not arbitrarily mutated while suspended. Re-entry returns to the root initial state; expiry adds unknown-fact transitions where suspension can age parent facts. Existing E4 reasoning still excludes read/free-fact escape edges. Prove actual child terminal reachability, not all three hypothetical return values. Force counters are bounded operational failure paths, not proof of a successful terminal: Fail is not a way to satisfy E4.

| Code | Contract |
|---|---|
| E1 | Existing structural/space limits; missing/invalid child; depth/stack/transition cap; illegal return-fact write; owner/force syntax. |
| E2–E5 | Existing meanings evaluated on reachable stack states; errors identify root, frame path and shortest push/act/return counterexample. A suspended parent is not a deadlock. For a terminal/parent return branch diagnosed by E7, report E7 instead of a duplicate E3. |
| E6 push cycle | The resolved `run:` graph has a cycle (including self-push); show the shortest key/step cycle. Reject before exploring states. |
| E7 child terminal unreachable | A declared child terminal is never current from that child's fresh initial state, or an unreachable parent branch guards on a child outcome that no child terminal can return. Report once per affected terminal/branch, with its call site and impossible outcomes. A reachable branch accepting `done|wait` is valid if `done` is possible; do not demand every alternative be possible. Never create fake child outcomes to make E3/E4 pass. |

Keep all existing per-flow caps: 32 steps, 16 effective facts, 16 values/fact, 262,144 local assignments, 400-character body, 120-character recap. Stack depth is **2 frames total** (root plus child), matching original F2; grandchildren are E1 even if acyclic. At most 32 resolved flow definitions per root inventory; at most 262,144 reachable stack states and 4,194,304 explored transitions **per root**, counting push/pop/expiry edges as well as existing edges. Enforce caps before insertion/edge traversal, never partially accept a root. Sort dependency traversal by key; enumerate per-state edges in the existing order, inserting push/pop before leaf act edges and expiry after free-fact edges. Report exact reachable/transition counts and the bound hit. A cap is E1, not a partial proof. This explicitly replaces the old F2 claim that checking cost never multiplies; the joint stack is bounded instead of pretending parent/child interactions are independent.

At runtime allow at most 32 active root stacks per writer, 2 frames per root and 64 push/pop stabilization transitions per host event. Refuse an extra activation (visible reject/notice; do not evict another root). Unexpected depth or stabilization overflow fails the affected stack through the existing stuck record and releases its admissions. No wall-clock polling. The checker proves reachable terminals; brakes make repeated no-progress work bounded.

### 3.6 Concrete conformance and tests

Extend the existing driver with optional `expect.disposition`, `expect.stack` (ordered flow keys), `expect.yieldOwner` and `expect.flowstuck` (records emitted during that step). Capture `persist` output instead of discarding it. Add `files` and optional `root` to `flow-check.jsonl` rows so inventory checking and child resolution run through the production checker. Existing single-file rows and expectations are unchanged. Do not introduce a special Director-only simulator.

These rows are complete examples for the R2 PR, with inline root and child files. The first two belong in `flows.jsonl`; the two inventory-check rows belong in `flow-check.jsonl`:

```jsonl
{"id":"director-push-return-done","files":{"director.md":{"content":"---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\n## review-child\nwhen: review=?\nrun: user/review\nRun review.\n## reviewed\nwhen: review=done\nterminal: done\nReview completed.\n"},"review.md":{"content":"---\nflow: 1\nstart: parent\n---\n## facts\nx: done\n## inspect\nwhen: x=?\nact: command~^tool review$\nforce: bash\nok: => x=done\nReview.\n## reviewed\nwhen: x=done\nterminal: done\nReviewed.\n"}},"steps":[{"signal":{"event":"prompt","fields":{"text":"go"}},"expect":{"text":["inspect"],"stack":["user/director","user/review"],"disposition":"Continue"}},{"signal":{"event":"tool","call":"c1","fields":{"tool":"bash","command":"tool review"}},"expect":{"block":null}},{"signal":{"event":"result","call":"c1","fields":{"tool":"bash","text":"ok"}},"expect":{"text":["reviewed"],"stack":["user/director"],"disposition":"Done","yieldOwner":null}},{"signal":{"event":"stop","fields":{}},"expect":{"stop":null}}]}
{"id":"director-yield-owner-visible","files":{"director.md":{"content":"---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\n## review-child\nwhen: review=?\nrun: user/review\nRun review.\n## await-review\nwhen: review=wait\nterminal: wait\nowner: reviewer\nReviewer owns the next review wake.\n"},"review.md":{"content":"---\nflow: 1\nstart: parent\n---\n## facts\nx: waiting\n## inspect\nwhen: x=?\nact: command~^tool review$\nok: => x=waiting\nReview.\n## pending\nwhen: x=waiting\nterminal: wait\nowner: reviewer\nReviewer owns the wake.\n"}},"steps":[{"signal":{"event":"prompt","fields":{"text":"go"}},"expect":{"text":["inspect"]}},{"signal":{"event":"tool","call":"c1","fields":{"tool":"bash","command":"tool review"}},"expect":{"block":null}},{"signal":{"event":"result","call":"c1","fields":{"tool":"bash","text":"waiting"}},"expect":{"text":["await-review"],"disposition":"Yield","yieldOwner":{"flow":"user/director","step":"await-review","owner":"reviewer","terminal":"wait"}}},{"signal":{"event":"stop","fields":{}},"expect":{"stop":null}}]}
{"id":"director-self-push-cycle","root":"user/a","files":{"a.md":{"content":"---\nflow: 1\nstart: parent\n---\n## facts\n## recurse\nwhen: a=?\nrun: user/a\nRun child.\n## fin\nwhen: a=done|wait|user\nterminal: done\nDone.\n"}},"errors":["E6"]}
{"id":"director-impossible-child-return","root":"user/a","files":{"a.md":{"content":"---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\n## child\nwhen: b=?\nrun: user/b\nRun b.\n## done\nwhen: b=done\nterminal: done\nDone.\n## waited\nwhen: b=wait|user\nterminal: user\nowner: user\nAsk user.\n"},"b.md":{"content":"---\nflow: 1\nstart: parent\n---\n## facts\nx: yes\n## work\nwhen: x=?\nact: command~^tool work$\nok: => x=yes\nWork.\n## fin\nwhen: x=yes\nterminal: done\nDone.\n"}},"errors":["E7"]}
```

The §3.1 illustrative three-outcome Director needs a child that makes each of its outcome branches reachable. The session rows inline smaller roots accepting only the outcome their child can return. Implicit domains remain the fixed three values, but checker traversal uses only real returns. Add another fixture whose child can return done/wait/user to exercise all three routes. The impossible-return row intentionally pins E7; do not suppress it to accept unreachable fallback terminals.

Additional required rows:

| Row | Assertion |
|---|---|
| `director-parent-suspended` | Child current act passes even when it matches a different parent's act; only leaf enforces within stack. |
| `director-independent-root-conflict` | Same child act blocked by another root still loses, with conflict evidence attributed to roots. |
| `director-child-fact-not-parent-fact` | Child output cannot set parent facts/implicit return facts; old/popped frame completion cannot affect another instance. |
| `director-parent-only-start` | A prompt matching a child's body/name cannot activate it; only a push does. |
| `director-fail-native-unknown` | Two refused stops with `flowStuckAfter: 2` move inject→block→Fail; the third stop is allowed, one flowstuck entry has `needs_owner: true`; no native request. |
| `director-forcing-unrelated-tool` | After first refusal, unrelated tool is blocked; repeated delivered refusal reaches the same bound. |
| `director-force-free-once` | Inject a rulebook/host test adapter returning free; exactly one native request, next no-progress event fails. Unknown and unsupported never call it. |
| `director-root-brake-shared` | Child return/push cannot reset root stop budget; maxStopBlocks produces one brake/needs_owner entry. |
| `director-shadow-and-pause` | Shadow logs hypothetical decisions only; paused active stack delivers nothing and consumes no force attempts. |
| `director-reentry-and-reload` | Root re-entry resets stack; child hash removal/change discards once, never resumes parent alone. |
| `director-restored-owner-and-stage` | Selected-branch snapshot restores frame path, owner and force attempts; malformed root-copy mismatch discards. |
| `director-depth-state-transition-caps` | Exact legal bounds pass; the next frame/state/edge fails before insertion, with deterministic counts. |

Parser/checker tests pin E1–E7, cycle diagnostic order, missing/wrong-scope child, forbidden return writes, unreachable child terminal, absent required owner, illegal force declaration and TTL expiry after child return. Explicitly test a valid root that routes child wait to a corrective act instead of stopping. Test no existing fields disappear when stack mutations, Yield or Fail are serialized.

OMP adapter tests cover real host stop refusal/tool blocks, one-step-per-batch and original-call intake. Claude Code hook tests replay the same synchronous stack rows one process per signal, persist the atomic root snapshot under its session lock and return existing permission/Stop output shapes. Consumer-compatibility fixtures retain all fields old orchestrator readers inspect; no requirement to ship orchestrator changes in the Reflex PR. History/lifecycle tests use the replay seam defined by R7 when available, otherwise the existing restore seam; R2 does not implement new branch/compact events.

### 3.7 Shadow, rollout and acceptance

One R2 PR includes grammar/types/SPEC, inventory checker, bounded stack state machine, both adapter mappings, additive snapshot/log fields and conformance drivers. Do not bundle a scheduler, native host capability discovery or cross-seat pipeline F3. R5 remains the capability authority; absence of a rulebook implementation is `unknown`, which exercises the complete inject/block/Fail path without waiting for native forcing.

Ship a small child/root pair in shadow first. Compare frame path, return outcome, visible yield owner, would-be refusal/conflict and brake evidence against the existing workflow. Promotion is explicit, per pack, only after clean replay and a reviewed live shadow trace. Never auto-promote a Director. Roll back by restoring the previous flow files/runtime pin; changed hashes discard stacked runs. Do not downgrade a live stack in place to a legacy parent run.

R2 acceptance: a checked run pushes exactly one child, enforces only its leaf, returns only proven outcomes, resumes the parent and visibly yields to a named owner or completes. Snapshot evolution is additive and atomic. Cycles, unreachable child terminals, impossible parent outcomes and cap overflows fail closed at load; unexpected runtime cap failures hand control back once with #211 needs_owner evidence. Unknown native forcing on either host makes no native request. Independent roots keep block-wins. Both hosts pass synchronous stack conformance and preserve existing singleton rows. The implementation author runs targeted checker/runtime/adapter/hook tests and then `pnpm check`; this design scaffold runs no gates.
