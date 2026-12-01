# Evidence: usage, pooling and prediction

Status: design for implementation, 2026-11-12. Baseline: `reflex` main `383d202`.
Approval: owner ruling 2026-11-12: counts-only fleet pooling is approved; `match: llm:` must support both offline judging and an opt-in, bounded local runtime judge. This document changes no running behaviour.

R3, R4 and R6 below are program slice names, not the registry design's phase numbers. Implement each as one PR, conformance first, updating `src/types.ts` and `docs/SPEC.md` together. R4 consumes R3; R6 consumes R3 and existing replay artifacts, not a deployed R4 hub. Downstream consumers remain at pin `5de902d` until a separate pin rollout.

## 1. Baseline and constraints

- `src/types.ts` defines `LogRow`; `src/loop/log.ts` accepts a fixed `KINDS` set. Unknown kinds invalidate pooled evidence. The deployed-reader failure and optional-field alternative are documented in `2026-10-30-work-correlation-design.md` (§ Constraints; implemented by #195 and #199). **No slice adds a log row kind.** Forecast records are in a separate versioned file, not the project JSONL log.
- `outcomesByHash` in `src/loop/outcome.ts` samples the first scorable fire per `(hash, session, arm)`. `src/loop/lifecycle.ts` and `dashboard.ts` share the recovery/harm verdict. Keep that seam: no second arm assignment or success classifier in an exporter or report.
- `scripts/reflex-report.mjs` currently reports activity and guard-followup proxies, not the dashboard's outcome classifier. Its existing counters retain their meanings; new cost columns must use the same outcome scorer as `/reflex report`, not those proxies.
- OMP already registers `turn_end` in `src/omp/index.ts`, but discards the payload. `src/omp/pi-api.d.ts` types it only as `Record<string, unknown>` and does not declare assistant usage. `scripts/lab/runio.ts::runTokens` already reads assistant `message.usage` (`input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`) from recorded OMP sessions. Exact supported live `turn_end` payload and host-provided price fields are **[UNVERIFIED]** by these declarations; establish a fixture from the supported host before narrowing them. Do not invent a host price.
- Claude Code's `src/loop/harvest-cc.ts` already parses transcript messages, skips subagent/summary entries, joins split assistant blocks by `message.id`, and reconstructs tools/results/stops. It currently ignores usage and emits no terminal `end`. Live `src/claude-code/hook.ts` does write `end` at `SessionEnd`, but does not currently consume `transcript_path` for usage.
- `scripts/headroom.ts` replays observable regex fields and distinguishes unscorable rules from rules with no hits. `scripts/phase-b/replay.ts` replays recorded admission gates; some canonical case results are substitutes for unavailable session logs, not measured runs. `scripts/phase-b/shadow.ts` scores derived regex matchers. Neither currently produces measured per-state cost forecasts. `scripts/lab/runio.ts` can read run tokens but not per-step cost.
- Learned stop blocks already exist behind G4 (`src/loop/learn/stop.ts`, `offer.ts`, SPEC §10.1/§10.2); R6(c) references them only. No new miner, threshold or enforcement path is proposed.

All runtime additions use Node builtins, retain Windows support and catch errors inside the host handler. Nothing uploads logs, prompts or model output automatically.

## 2. R3 — usage and elapsed time (P1-4)

### 2.1 Log contract: terminal session totals

Add these OPTIONAL fields to the existing `end` member of `LogRow` only:

```ts
{ ts, kind: "end", session, root?, journalBytes?, journalEntries?,
  tokens_in?: number, tokens_out?: number, cost_usd?: number,
  elapsed_ms?: number, model?: string }
```

These are **whole writer-session totals**, not per-tool charges or per-fire charges. Putting the totals on the existing terminal row avoids inventing a synthetic stop, a premature end, a duplicate result or a new session boundary just to flush telemetry. `turn_end` collects in memory; it never appends a telemetry-only row. Existing semantic rows and their order are unchanged.

- `tokens_in`: sum of uncached input plus cache-read and cache-write input tokens, counted once. `tokens_out`: generated output tokens. A host's aggregate input that already includes cached tokens must not have cache tokens added a second time. Map each host explicitly; `totalTokens` alone cannot establish the split, so omit both split fields when it is the only available value.
- `cost_usd`: sum of actual USD charges reported by the host for the assistant messages in this writer segment, including cache charges where reported. No rate table, currency conversion or estimate. If any charge is unavailable, omit the session total rather than sum a misleading partial bill. Explicit host-reported zero is valid.
- `elapsed_ms`: wall-clock duration of this writer segment, including idle/tool waits and pauses; it is not CPU time or model-only latency. OMP measures with a monotonic clock from writer binding to its end. Claude Code persists the segment start and computes a nonnegative timestamp difference at `SessionEnd`; a missing/invalid start means absent. Do not substitute process uptime for the multi-process host.
- `model`: provider-qualified model identifier only when all measured assistant messages used one model; omit for unknown or mixed-model sessions. It is metadata, never a price source. Each usage dimension is independently absent if its coverage is incomplete.

Reader validation: numeric fields must be finite and nonnegative; token counts and elapsed milliseconds are safe integers. `model` must match `^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$` and survive secret scrubbing unchanged. Invalid present fields on `end` invalidate that row as other malformed known fields do. Writers omit invalid observations, never coerce numeric strings or truncate/repair model identifiers. `capFields` preserves valid numeric fields unchanged; the model identifier is validated, not truncated. Other row kinds acquire no meaning for these field names. Existing `KINDS` stays byte-for-byte unchanged.

Repeated identical terminal rows for `(project, session)` contribute once. Conflicting terminal totals make cost/time for that session unavailable; do not add them, pick the largest or alter its existing recovery outcome. Sessions without their own `end` have no complete usage sample. A terminal row cannot close another writer's segment.

### 2.2 Host collection and replay

**OMP.** Forward `turn_end` payload/context to the session usage collector. Extract completed assistant messages from the supported host payload or the selected branch snapshot; choose one source, never add both. Deduplicate by stable host assistant-message identity. A repeated event is not another bill; a revised completed usage record replaces that message's previous observation before aggregation. Without a stable identity or complete usage, omit the affected total. Capture the writer id when collecting so a delayed callback cannot charge a new writer. Startup establishes a branch high-water mark: inherited history is not charged to a fresh writer. Writer rotation, branch/tree navigation and switching reset the collector; abandoned branch messages do not migrate to the new writer. If a segment never produces its own end, leave it incomplete rather than synthesize terminal evidence. `shutdown()` flushes totals on its existing once-per-writer `end`, paused sessions included.

Update `pi-api.d.ts` only with host-verified optional assistant usage/message fields; document absent-field behaviour and retain compatibility with hosts that supply neither. No unsafe assertion that `turn_end` always contains usage. A fixture proving actual availability is part of acceptance, not evidence this design already verified.

**Claude Code.** At `SessionEnd`, read the hook's `transcript_path` as local input, with the existing bounded-file policy, and reuse a usage-only extraction function in `harvest-cc.ts`. Do not replay semantic rows into the live log. Accept only the current host session's main-agent entries, and only entries after the journaled writer-segment cursor; resumed segments must not bill the entire transcript again. Journal that cursor/start alongside the existing writer binding. Deduplicate split blocks by `message.id`, retain the last completed observation for that id, and apply the same summary/subagent exclusions as semantic harvesting. The supported transcript usage and price mapping must have captured-format fixtures; absent price remains absent. Missing/truncated/unreadable/oversized input leaves affected totals absent and never prevents `SessionEnd` or its existing journal counters.

Offline harvesting reuses exactly that extraction and normalization. A caller must explicitly establish a finalized writer segment before emitting an `end`; arbitrary EOF or a torn/live transcript is not terminal evidence. Never manufacture recovery outcomes merely to make an old transcript cost-scorable. Lab readers use the shared usage normalization rather than summing split transcript blocks twice.

### 2.3 Outcome and report contract

Keep existing episode endpoints, contamination rules, holdout and one-sample identity. Extend each outcome `Arm` with optional `usage`:

```ts
type MetricSum = { n: number; sum: number };
type UsageSums = {
  tokens_in: MetricSum; tokens_out: MetricSum;
  cost_usd: MetricSum; elapsed_ms: MetricSum;
};
// Arm remains { n, recovered, usage?: UsageSums }
```

For each already-scored `(hash, session, arm)`, join that session's own terminal totals. Add each available dimension once and increment its own coverage `n`. If no dimension is observed for the arm, omit `usage`, preserving exact legacy `outcomes.jsonl` expectations. Inside present `usage`, absent dimensions are `{n:0,sum:0}`. Coverage is never the fire count, and missing observations are never zero-priced samples. A session sampled for several hashes contributes to each hash's comparison: **these per-rule exposures are not additive across rules** and do not attribute the whole bill causally to every hint.

For each dimension, compute `mean = sum/n` and `delta = mean(treated) - mean(control)`. Positive cost/elapsed delta means treated sessions used more. Publish a delta only when both dimension-specific `n` meet `outcomeMinSamples`; show both coverage counts. Recovery denominators retain all scorable sessions, even without usage. A complete illustrative comparison: treated cost `{n:5,sum:1.5}` and control `{n:5,sum:2}` yields `delta_cost_usd=-0.1`, not `-0.5`.

`/reflex report` adds treated/control mean USD, signed USD delta, signed elapsed delta and per-metric coverage alongside the existing recovery margin; token deltas are available in structured output. Missing price or insufficient samples displays `unmeasured`, never `$0 saved`. Label these **session exposure deltas**, not measured savings. `scripts/reflex-report.mjs --json` adds a namespaced `outcome` object per hash, using the runtime scorer via its built entry point; the Node script must not implement a second recovery algorithm. It retains existing activity columns and flags.

Cost is weighed alongside correctness, not substituted for it: retain the existing recovery/harm lifecycle decisions and evidence-state ordering. A cheaper harmful hint is still harmful; a costlier helpful hint shows its positive cost delta explicitly rather than silently becoming `not helping`. Do not invent a universal USD value for one recovery. R6's explicit failure-value gate is the opt-in economic decision. Neither cost nor elapsed data changes automatic promotion/deletion in R3.

### 2.4 Contract edits, conformance, tests and rollout

- **SPEC:** §9 terminal fields, units, coverage and duplication; §10.2 usage aggregation/deltas; §10.2.1 and §10.2.2 report labels; §14.1/§14.2 transcript cursor and terminal capture. §0 visible-results wording must distinguish measured usage from counterfactual token estimates.
- **`types.ts`:** optional `end` fields above; exported `MetricSum`/`UsageSums` for the shared scorer/export contract. `Arm` remains in `outcome.ts` and imports `UsageSums`. No new `Config` key: collection is passive local telemetry, not publication consent.
- **Conformance first:** extend `conformance/outcomes.jsonl` with `usage-treated-control-delta`, `usage-first-fire-once`, `usage-missing-is-not-zero`, `usage-repeated-end-once`, `usage-conflicting-end-unmeasured`, `usage-foreign-end-ignored`, `usage-open-session-unmeasured`, `usage-dimension-coverage`, `usage-contaminated-shadow-excluded`, and worktree-isolation cases. Keep all existing rows and exact expectations. Add `conformance/usage.jsonl` with `row` validity and `normalize` host-message fixtures; register it in both host drivers.
- **Tests:** extend `test/loop/outcome.test.ts`, `test/omp/report.test.ts` and host adapter tests; cover five-per-arm thresholds, fractional USD, valid zero, negative/nonfinite/unsafe integers, mixed models, cached-input normalization, duplicate assistant blocks/events, branch rotation, delayed callbacks, resumed CC segments, missing transcript and incomplete final message. Verify the old baseline `checkRow` accepts every new valid row; unknown-kind negative stays rejected. Test the standalone report against the same outcome fixture.
- **Rollout:** land fixtures and contract/runtime in one PR; observe end-row coverage before enabling any downstream economic gate. No historic-log rewrite. Old writers keep working; old readers ignore optional fields. Accept when both hosts produce totals from real supported-format fixtures and matching reports recover the example delta without changing legacy outcomes. The host fixture requirement may not be satisfied by a fake field invented solely for the test.

## 3. R4 — counts-only pooled evidence (P1-5)

### 3.1 Exporter and frozen v1 wire format

Add the explicit offline command:

```text
bun scripts/export-evidence.ts --home <dir> --day YYYY-MM-DD --out <file>
```

It reads complete local logs using shared validation/outcome scoring, writes one JSON envelope per `(host, runtime, project_key_hash, day)` (multiple groups require an output directory), and performs no network I/O. Without explicit invocation it does nothing. Use `--out-dir <dir>` instead of `--out` for multiple envelopes; refuse a multi-envelope `--out` rather than omit groups. The orchestrator's leaf uploader owns consent and transport to its hub; this command never uploads.

The registry design `2026-10-16-reflex-registry-design.md` §7 supplies the R2 precedent: counts, per-hash arms and replace-not-add install identity. This fleet envelope is its own versioned schema, not a claim that registry installation/R2 export is implemented. In particular it permits only a pseudonymous project-key digest, where the registry/public-PR export forbids project keys altogether.

```json
{
  "schema": "reflex.evidence",
  "version": 1,
  "host": "a6a50874-8295-4288-947c-ce933770e622",
  "runtime": "omp",
  "project_key_hash": "<64 lowercase hex HMAC>",
  "window": {"start": 1794355200000, "end": 1794441600000},
  "rules": [{
    "hash": "<64 lowercase hex full-content sha256>",
    "sessions": 8,
    "fires": 11,
    "delivered": 6,
    "treated": {
      "n": 5, "recovered": 4,
      "usage": {
        "tokens_in": {"n": 5, "sum": 10000},
        "tokens_out": {"n": 5, "sum": 2000},
        "cost_usd": {"n": 5, "sum": 1.5},
        "elapsed_ms": {"n": 5, "sum": 60000}
      }
    },
    "control": {
      "n": 3, "recovered": 2,
      "usage": {
        "tokens_in": {"n": 3, "sum": 8000},
        "tokens_out": {"n": 3, "sum": 1800},
        "cost_usd": {"n": 0, "sum": 0},
        "elapsed_ms": {"n": 3, "sum": 55000}
      }
    }
  }]
}
```

The numbers and UUID above are illustrative schema data, not observed fleet evidence. The angle-bracket hash strings stand for the exact validated digest types, not valid literal wire values.

All fields shown are required; each arm is either `null` or `{n,recovered,usage}` with all four metric pairs present. `n`, `recovered`, sessions, fires, delivered, token sums and elapsed sums are nonnegative safe integers; USD sums are finite nonnegative numbers. Require `recovered <= n`, metric `n <= arm.n`, `n=0 => sum=0`, `delivered <= fires`, `sessions <= fires`, each arm's `n <= sessions`, unique sorted rule hashes, and `start/end` UTC-midnight epoch milliseconds exactly one day apart. No other keys are accepted in v1. Version/schema mismatch is rejected, not silently coerced. Ship `schemas/evidence-v1.schema.json` plus semantic validation for constraints JSON Schema cannot express; this section is the shared producer/hub interface.

`host` is a random UUIDv4 export-install identity, **not** a machine hostname or host runtime. `runtime` is exactly `omp` or `claude-code`. Generate the UUID and a private 32-byte project-HMAC key once in an owner-only local export-identity file under `<home>`; retain both across exports. `project_key_hash = HMAC-SHA256(private key, UTF-8(project.key))`, lowercase hex. Never export the key or the unsalted 12-hex project key; hashing a known remote without a private key invites dictionary lookup. Key/identity loss starts a new export identity and requires retiring the previous identity at the hub before uploading overlapping history. It is not a migration that may silently double the evidence.

### 3.2 Counts, windows and merge semantics

A window is half-open `[start,end)` and **closed before export**. Assign a complete writer session to the UTC day containing its own `end.ts`; all of that session's fires and outcome samples belong to that one day, even if they fired earlier. Scan the context needed to score those sessions, not just rows whose timestamps fall in the day. With no end, the session is deferred, never split over daily windows. Freeze the source at export; concurrent sessions ending later are not part of a closed earlier day. A malformed/incomplete input pool refuses the export instead of publishing partial success.

Per rule hash within those sessions:

- `sessions`: distinct explicitly identified writer sessions with at least one fire. Session-less legacy fires are excluded, not given synthetic identities.
- `fires`: all of that hash's fire rows in those sessions, shadow/control included; `delivered`: rows with `delivered:true`.
- Arms/recoveries: the R3 scorer's assignments and endpoints, computed over the complete evidence context before selecting the window's sessions. Contamination history must not restart at midnight. Missing usage is represented by per-dimension coverage, never invented prices.
- A supported scorable rule/arm with no samples is `{n:0,recovered:0,usage:<all-zero metric pairs>}`. A rule whose endpoint is unsupported (for example a normal hand-written tool guard without a safe control experiment) has both arms `null`; counts remain available. Do not withhold a safety guard to create controls. Existing learned stop-block scoring remains available; no new holdout population is introduced by this exporter.
- Runtime comes from the session's explicit host provenance. Add `host:"omp"` to OMP's existing session header in R4; CC already writes `host:"claude-code"`. A session whose provenance cannot be established unambiguously is excluded with a local diagnostic, never guessed from its file name or merged with the other runtime.

Full-content `hash`, already on `fired`, is the v1 fleet rule identity. State/lifecycle rewrites deliberately split revisions; do not pool by filename or by a guessed semantic identity. The registry design's `registryHash` mapping requires `registry.json`; it is outside this fleet exporter and must not be simulated for unregistered rules. Hub aggregates must retain host/runtime/project/day strata and label evidence self-reported.

The orchestrator hub's replacement key is:

```text
(authenticated leaf, host, runtime, project_key_hash, window.start, window.end)
```

The authenticated leaf is transport identity, not an extra payload field. Within that key the payload is a **complete immutable snapshot**, not an increment. Canonicalize JSON by sorted object keys, rule hashes and compact encoding before computing a receipt digest. Retrying the same canonical content returns the same receipt without another contribution. A different payload for an existing closed-window key is a conflict (HTTP 409); it does not overwrite or add counts. Corrections require explicit authenticated withdrawal of that snapshot, then replacement; there is no silent latest-timestamp-wins policy. Unknown identities, arbitrary/overlapping windows and a payload claiming another leaf's identity are rejected. Hub queries sum only one accepted snapshot per key, never sum retries. Producer retains the emitted envelope for retransmission instead of re-reading a changing history on transport retry.

### 3.3 Privacy

Use an allowlist serializer from counters, not scrubbed `LogRow` serialization. No rule ids/file names/bodies, prompts, result text, commands, paths, arguments, facts, project/remote names, raw project keys, session ids, work thread/task ids, hostnames or model output. `model` is not exported in v1. Even secret-shaped text injected into a source row must have no possible destination in the envelope. Local diagnostic text stays local.

HMACs and counts are **pseudonymous, not anonymous**: known rule bytes reveal the matching content hash, and low counts/timing can disclose activity. Transport is authenticated to the private orchestrator hub and requires explicit leaf opt-in; this is not the registry's public-PR export and grants no public publication consent. The hub rejects unexpected fields rather than storing an opaque blob that might contain text. No pooling automatically promotes, deletes or installs a Reflex rule.

### 3.4 Contract edits, conformance, tests and rollout

- **SPEC:** new §10.5 counts-only export, §9 OMP host attribution, §10 privacy disclosure; reference registry §7 without changing its public export promise.
- **`types.ts`:** `EvidenceExportV1`, arm/metric types reusing `UsageSums`, and the existing optional session `host` field (no new log fields or kinds). Keep transport credentials out of the type and document the authenticated leaf separately.
- **Conformance:** new `conformance/evidence-export.jsonl`, registered in both drivers, with rows `{id,logs,window,identity,expect}` and validation/rejection cases. Test same-ended-session across midnight, first-fire-only arms, unavailable prices, null arms, rootless/hostless legacy input, revision split, malformed pool refusal, interleaved writers, reused call ids and contamination before the window. Export expectations contain counts only; inject distinctive sensitive strings into every source text/id/path field and assert none appears in serialized output. Fixed HMAC test keys are fixtures only.
- **Tests:** a temp-home exporter test plus shared schema producer/consumer fixtures; two identical uploads contribute once, reordered JSON has the same digest, conflicting counts yield 409, another authenticated leaf cannot replace the first, and overlapping/non-day windows fail. Orchestrator endpoint tests are owned by its implementation PR and must consume the same checked-in wire fixture, not a hand-transcribed variant.
- **Rollout/acceptance:** land offline exporter/schema first and freeze v1 with the orchestrator hub consumer before enabling uploads. Run explicit export locally, inspect the allowlisted JSON, then enable one consenting leaf and verify duplicate-submit receipt/aggregate invariance. No unattended fleet-wide upload, public evidence publication or runtime network dependency is part of R4. Land acceptance requires schema rejection of an extra `text` key and proof no retry inflates counts.

## 4. R6 — prediction (P2-7)

### 4.1 `match: llm:` syntax and evaluation

Reserve a new matcher form:

```text
match: llm:"The result describes a permissions failure, not a quoted example."
match-regex: text~permission|denied
```

`llm:` is followed by exactly one JSON double-quoted string, with JSON escapes and no trailing tokens. Decoded predicate length is 1–300 UTF-16 units; whitespace-only, control characters and newlines are rejected. `match-regex:` is an OPTIONAL single existing §2 regex matcher used as an AND prefilter, permitted only with `llm:`. Duplicate keys, malformed quoting and unknown fields are load errors. No `&&` token is added to the existing regex language, and `llm:` is not interpreted as a literal bare regex anymore. An old rule needing those literal leading characters must spell the prefix with regex escapes. `llm:` is allowed only on ordinary reflexes, never flow `start`/`from`/`act`/`read`/`ok`/`fail` matchers or `when: remote~`.

Replace `Matcher` with a discriminated regex/LLM union; move current `field/regex/source` unchanged into the regex member. The LLM member has `kind:"llm"`, `predicate:string`, and optional regex `prefilter`. Existing files still parse as regex members with identical semantics. Migrate every matcher consumer, including flow parsing/checking, mining, canonical identity/trust code, distillation, headroom and Phase B scoring; no fake regex or always-true fallback for an LLM matcher. `match-regex` and the predicate are part of full file hashing as usual; canonical learned identity must distinguish matcher kind and prefilter, not conflate it with a regex's source.

Evaluation order per signal:

1. Check event, load gates, pause, `when: failed`, root/lane eligibility and existing deterministic learned-stop gates. Evaluate regex-only rules and every LLM prefilter first, using the existing field whitelist, `/i` dialect and 20,000-unit cap. Missing fields do not match.
2. Apply deterministic block/ask precedence; if a regex rule already decides a guard, make no model requests. Judge candidates only after deterministic eligibility is known, in existing load order. An LLM block/ask cannot take precedence until its validated result is true.
3. Apply any forecast gate (§4.4). It can remove an inject candidate without a judge request.
4. For eligible LLM candidates, apply runtime enablement, action permission, budget and timeout below; a true result enters the ordinary `Fired`/delivery path. False or unavailable means no match. It never creates a placeholder fire.
5. Combine matches using §5 precedence and normal once/holdout/receipt semantics. An LLM `inject` is still subject to ordinary delivery confirmation and body budget. A held-out/shadow candidate may be judged for evidence but never delivers.

The pure `evaluate` module performs no I/O. Add one bounded async matcher-resolution seam used by both adapters and offline replay, then feed its boolean decisions into the same verdict selection. A missing decision is false. The two real adapters are a captured/stub offline judge and the opt-in local HTTP judge; no host-specific evaluator or asynchronous fork of precedence.

### 4.2 Runtime local judge contract

Add shared config keys and defaults:

```ts
llmJudgeEnabled: false,
llmJudgeLocalUrl: "",
llmJudgeModel: "",
llmJudgeTimeoutMs: 250,
llmJudgeAllowBlocks: false,
```

Invalid keys fall back independently as §10 does. The URL is an absolute `http:` URL with a literal `127.0.0.1` or `[::1]` host, explicit port, no userinfo/query/fragment; a path is permitted. Reject DNS names (including `localhost`), non-loopback IPs, redirects and proxy-environment routing. No credential/key loading and no remote fallback. Timeout is a whole integer in `1..1000` milliseconds; the model id uses R3's identifier grammar. `enabled:true` requires a valid URL and nonempty model or the feature remains unavailable with a local status diagnostic. Enabling it is a home-config decision, never something a project rule can do.

`llmJudgeAllowBlocks:false` disallows calls for both `do:block` and `do:ask` rules; enabling that one setting explicitly allows judge-dependent guards. Timeout/error remains **no match even for an opted-in block**: a probabilistic outage must not become a deliberate refusal. Deterministic safety guards continue normally. State the owner-approved exception in SPEC §0 and §10.3: deterministic mining/distillation is unchanged, but an opted-in local runtime predicate may call a model.

Use Node HTTP with an abortable deadline, no redirects, and an 8 KiB maximum response body. One event has a total judge deadline of `llmJudgeTimeoutMs`, not that timeout multiplied by the number of rules; sequential requests share its remaining time. At expiry cancel in-flight work and skip later candidates. Never spawn an unbounded subprocess or retry. Bind completion to the originating writer/generation; discard late responses after switch/branch/pause/cancellation.

The configured URL accepts `POST` with this local protocol:

```ts
// request; signal contains only fields defined for its event
{ version: 1, model: string, predicate: string,
  rule_hash: string, signal_hash: string,
  signal: { event: ReflexEvent, fields: Record<string, string> } }
// response; reject extra fields and anything other than JSON boolean match
{ match: boolean, model?: string, tokens_in?: number,
  tokens_out?: number, cost_usd?: number }
```

Send only the current event's allowlisted fields at the same 20,000-unit cap, secret-scrubbed before transmission; no tools, environment, files or conversation access is granted. The predicate and signal are data in separate fields. A response cannot supply injected text, executable instructions or a fact update. Optional response usage follows R3 numeric validation; invalid response means error/no match. Model mismatch means error. Document that even a local server is trusted to see this capped data only after explicit opt-in.

`signal_hash` is SHA-256 of canonical JSON `{event,fields}` after capping/scrubbing, sorting field keys and omitting absent fields; include the prefilter field through those allowlisted fields. Cache by `(rule.hash, signal_hash)` within the writer and configured judge model/URL generation. Maximum 256 entries, FIFO eviction; cache valid true/false decisions only, never timeout/error. OMP keeps this in its live binding. Claude Code persists only `{writer,generation,hash,signal_hash,match,model}` in `dev.reflex.judge` custom journal entries and rebuilds the newest 256 decisions for its current writer/generation on each hook; this is not a project `LogRow` or a flow snapshot. The generation changes on writer navigation, judge-config reload and pause/resume, so no prior branch/config decision is reused. Do not persist predicate/signal text, raw responses or usage in this cache. Identical in-flight requests share one promise, with the same event deadline. A cached decision records `cached:true`, elapsed zero and no usage: the original request's charge is not incurred again.

**Inject budget:** judge work is not free context. For a candidate, count `predicate.length + canonicalSignal.length` plus its prospective inject-body length against remaining `injectBudget` characters before a request (or cache lookup). Reserve regex-selected inject bodies first; then use skip-and-continue in load order. Request-input charge remains spent for false/error answers; release only the reserved inject body when it will not deliver. Count cache hits identically so transport timing does not change budget selection. For explicitly allowed block/ask, charge judge input, not its non-inject reason text. If it cannot fit, record `budget` and do not call the judge; do not silently truncate the predicate/signal further to force it to fit. A confirmed deterministic guard is never lost because of this accounting. Response text is never injected. Host-reported judge usage is separate from assistant session totals so R3 cannot double-count it.

### 4.3 Offline judging, logging and conformance

Add an explicit script/replay option `--judge <captured-decisions.jsonl>` or `--judge-local <url> --judge-model <id>`. No option means LLM rules are `unscorable`, not `retire`, in headroom/Phase B reports. Captured decisions contain `{rule_hash,signal_hash,match,model}` and optional validated usage; duplicate conflicting keys are rejected. A local offline call uses the same request protocol, limits and cache; it does not require turning on the runtime setting. Record model and decision-file digest in replay artifacts. `scripts/headroom.ts` and Phase B replay/scoring consume the resolved matcher seam rather than access `.regex` on an LLM matcher. Do not claim a clipped log contains fields that were never recorded: missing required inputs yield unscorable. Live-vs-offline equivalence is asserted only for identical canonical inputs and recorded decisions.

Add OPTIONAL `judges` metadata to the existing `prompt`, `tool`, `result` and `stop` log members; collect it before that signal's single append, then write fires in their existing signal-before-fire order:

```ts
type JudgeTrace = {
  hash: string; signal_hash: string;
  status: "true" | "false" | "disabled" | "disallowed" | "timeout" |
          "error" | "budget" | "prefilter";
  elapsed_ms: number; cached: boolean;
  model?: string; tokens_in?: number; tokens_out?: number; cost_usd?: number;
};
// judges?: JudgeTrace[]; at most 40 traces per signal, in load order
```

Trace hashes are 64 lowercase hex; elapsed is a nonnegative safe integer, status/cached are validated, model/usage use R3 validation. `prefilter`/disabled/disallowed/budget traces have elapsed zero, cached false and no usage. Unknown/invalid trace members make the containing row invalid to new readers. Omit `judges` entirely for ordinary regex-only runs. No predicate, raw judge response/reasoning or extra raw signal text is logged. The matching `fired` row needs no new fields: join by signal order/call and hash. Exceeding the trace cap omits later diagnostic entries, not changes candidate evaluation; an optional `judges_truncated:true` on the same signal row marks that omission. Negative/error judge attempts never increment fire counts or outcome sample counts. Keep `KINDS` unchanged. Do not append a second prompt/result to add diagnostics after asynchronous work.

Conformance must use a stub judge, never a live model: new `conformance/prediction.jsonl` rows supply files, signal, config, stub responses/virtual latency, expected calls, verdict, traces and budget spent. Register shared fixtures in both adapter drivers. Cover JSON escapes/malformed grammar, prefilter true/false, regex-first guard with zero calls, disabled and disallowed guards, loopback URL rejection including redirects, true/false, nonboolean/oversized response, timeout and late completion, cache hit/miss/eviction/config rotation, same signal different rule hash, charged cache/false/error paths, insufficient budget and skip-and-continue, holdout/shadow, pause, branch cancellation and unchanged ordinary regex precedence. Compare offline replay and both host adapters for identical stubbed decisions.

### 4.4 Offline forecasts and expected-value gates

Add `scripts/phase-b/forecast.ts` to compute a **separate** `reflex.forecast` v1 JSON file. Input is scored replay/lab runs with retained flow snapshots, call/result identities, verifier outcomes and normalized assistant-usage records; do not treat the canonical stand-ins in `replay.ts::caseResults` as observed failures or prices. Refactor only the needed usage extraction in `scripts/lab/runio.ts`; aggregate headroom's measurable cohort, not unobservable events.

A sample is the first visit in one replay run to `(flow content hash, step, complete fact state)`. Full fact state includes every declared fact, with `?` for unknown, sorted by name. Its decisive endpoint is the first bound act result: an errored result is failure; a non-error result counts success only if the replay accepts its declared `ok:`/`sets:` fact update. A result that neither fails nor advances the declared state leaves the observation pending until the next bound act result decides it. Never-admitted, unanswered, discarded, interrupted or terminal-only visits are unscorable, not successful samples. At most one sample per run/key; a repeatedly stuck loop cannot vote repeatedly. This predicts a local step attempt, not the whole task's acceptance or the causal benefit of a hint.

Per sample, cost is actual host-reported assistant USD usage between step entry and its decisive result, identified in replay order by stable message/call identities; deduplicate messages exactly as R3. Overlapping parallel calls with ambiguous ownership, missing usage/price or unknown interval coverage make that sample's cost unavailable. Elapsed uses the same interval. Offline runs may retain the source messages for this calculation; R3's session `end` totals alone cannot reconstruct step costs. Never allocate a session bill equally across steps. Failed and successful attempts both contribute measured costs.

```ts
// Separate file, never appended as LogRow
{
  schema: "reflex.forecast", version: 1,
  corpus_hash: string, // SHA-256 of canonical input manifest with run content digests
  rows: [{
    flow_hash: string, step: string, facts: Record<string,string>,
    n: number, failed: number, failure_rate: number,
    cost_n: number, median_cost_usd: number | null,
    elapsed_n: number, median_elapsed_ms: number | null
  }]
}
```

Rows are unique/sorted by `(flow_hash,step,canonical facts)`; `failure_rate=failed/n` with `n>=1`. Pool by concatenating samples from distinct run content digests, rejecting conflicting repeats, then aggregate. This is **not** averaging leaf percentages or medians: retain offline sample costs to recompute the pooled median (for an even count, arithmetic mean of the two middle values). `cost_n`/`elapsed_n` can be less than `n`; a zero count requires a null median. Do not export private fact labels through the R4 counts endpoint. This forecast file is local/explicitly installed data, not an extra hub payload.

An ordinary `do:inject` rule may opt in with one JSON-valued frontmatter line:

```text
forecast: {"flow":"pack/recovery","step":"repair","min_samples":20,"failure_cost_usd":1,"min_value_usd":0}
```

All five fields are required; no extras. `flow` is a valid loaded scope/id, `step` is a declared nonterminal step, `min_samples` is an integer >=1, `failure_cost_usd` is finite >0, `min_value_usd` is finite >=0. Reject this key on block/ask rules rather than weaken safety guards. Add `forecastFile:""` to shared `Config`; a nonempty value must be an absolute local file path, selected by home config, never a path supplied by a project rule. Empty means gates unavailable.

At reload, read at most 4 MiB from a regular, non-symlink file using the bounded home-reader pattern; reject malformed version/schema, duplicate keys/rows, invalid counts/rates/medians or facts inconsistent with the loaded flow. A failed reload clears the prior forecast rather than secretly retain stale evidence. For each signal, look up the named **current active** flow step, its exact loaded content hash and complete facts; no nearest-state, unknown-fact wildcard or older-hash fallback. Under stacked flows use the named active frame; if it is not current/runnable the gate is unavailable. Require `n >= min_samples` and **complete** USD coverage `cost_n=n`; partial-priced cohorts cannot decide the gate.

Compute in USD:

```text
expected_value = failure_rate * failure_cost_usd - median_cost_usd
gate passes iff expected_value > min_value_usd
```

This values the observed failure exposure using an explicitly chosen consequence value, less the observed attempt cost. It is a prioritization heuristic, **not** a model-estimated probability that the hint fixes the failure. No model call is allowed for forecast computation/lookup at runtime. Missing file/state/coverage, equal-to-threshold or mismatched hash means no inject match, logged as unavailable/below threshold, without changing the flow's facts or admission semantics. Trust and manual activation still apply to the rule and flow.

Add optional `forecast_checks` (maximum 40, load order) to existing signal rows, like `judges`: `{hash,flow_hash,step,state_hash,status,expected_value_usd?}`, where hashes are 64-hex, `state_hash` hashes canonical complete facts, and status is `pass|below|unavailable`. Expected value is present only for a fully measured comparison and may be negative. No new row kind or flow snapshot field. A matching `fired` row remains ordinary evidence. Config/forecast reload and current facts are the only lookup inputs; forecast rows never become persisted flow state.

### 4.5 Contract edits, tests, rollout and acceptance

- **SPEC:** §0 deterministic-first/local-call exception, §2 matcher union/quoting/prefilter, §5–§6 ordering and shared budget, §9 optional judge/forecast traces, §10 config, §10.2 forecast sample/cost semantics, §10.3 distinction from live-agent distillation, §13.8 statement that forecasts do not mutate snapshots, and §14 shared host behaviour. Leave G4/learned stop-block rules unchanged.
- **`types.ts`:** discriminated `Matcher` and `RegexMatcher`; `Reflex.forecast?` containing the five gate fields; the six config keys above including `forecastFile`; `JudgeTrace`, `ForecastCheck`, optional signal-row arrays and `judges_truncated?:boolean`, and separate `ForecastFileV1`/row types. Matcher resolution decisions are inputs to the evaluator, not fields the host must fabricate on `Signal`. Document the CC `dev.reflex.judge` cache entry separately from flow snapshots. No log-kind additions or mandatory flow-snapshot changes.
- **Conformance:** `prediction.jsonl` cases above plus `forecast-first-visit-per-run`, `forecast-retry-not-extra-vote`, `forecast-unanswered-excluded`, `forecast-fact-order-canonical`, `forecast-unknown-is-exact`, `forecast-error-first-result`, `forecast-success-needs-accepted-update`, `forecast-median-even`, `forecast-dedup-run`, `forecast-price-missing`, `forecast-overlapping-cost-unavailable`, `forecast-hash-mismatch`, `forecast-threshold-equality`, `forecast-block-key-rejected`, `forecast-corrupt-reload-clears`, and `forecast-no-model-call`. Pin sample input and exact output, not just a script exit code.
- **Tests:** parser/core tests for every old matcher consumer; shared matcher-resolution tests with fake clock/HTTP; both host adapters for asynchronous completion and single semantic-row logging; script tests using temp replay files for cohort/median determinism and byte-stable output. A trapped HTTP call must fail the forecast-only test. `test/loop/lifecycle.test.ts` verifies cheaper harmful rules still receive the old verdict. A golden old-reader replay verifies all additive trace rows remain readable.
- **Rollout:** one R6 PR lands offline judge, shared stub conformance, forecast generator/gate and the disabled-by-default runtime adapter. First run offline against pinned replay artifacts; then one explicitly enabled local endpoint with shadow rules and measured timeout/budget traces. Block judging stays disabled unless separately opted in; active enablement and fleet pin bumps are later explicit operations, not automatic behaviour of landing the PR.
- **Acceptance:** ordinary regex verdicts/legacy conformance remain identical with defaults; both offline replay and opt-in runtime use the same stubbed true/false decisions and budget accounting; remote URLs cannot be called; timeout never refuses an act; a cache hit does not change the verdict; a repeated replay run does not inflate forecast `n`; forecasts compute pooled medians from samples and change an inject decision at the exact expected-value threshold without making a model request. Reference existing G4 stop blocks only; do not rebuild them.
