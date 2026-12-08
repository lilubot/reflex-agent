// Reflex — shared contract. Every module imports from here; nothing here imports anything.
//
// A reflex is DATA (one markdown file), never code. The runtime is the only code.

/** OMP branch-local pause custom entry; absent entries mean unpaused. */
export type PauseSnapshot = { version: 1; paused: boolean };
export interface FlowFactSnapshot {
 v: string;
 ts: number;
 calls: number;
}
/**
 * A host-confirmed session claim (SPEC §13.5): the ledger thread, and optionally the task, the host
 * confirmed this session owns. Only `key:` flows read it; Reflex never derives one from model text.
 */
export interface FlowClaim {
 thread: string;
 task?: string;
}

export type ReflexEvent = "prompt" | "tool" | "result" | "stop";
export type ReflexAction = "inject" | "block" | "ask";
export type ReflexState = "shadow" | "active";
export type ReflexScope = "project" | "user" | "pack" | "harness";
/** Home-owned learned injects: `<home>/learned/_harness/`, last in load order, auto-trusted.
 * Lane-less; evidence and verdict tombstones pool every project log. Active rules participate
 * in the same session holdout and outcome lifecycle as project learned injects (SPEC §7.1).
 */

/** Ordinary rules and flows share deterministic `FlowMatcher` forms; only ordinary rules may use `llm:`. */
export interface RegexMatcher {
 kind: "regex";
 field?: string;
 regex: RegExp;
 source: string;
}
export interface CmdMatcher {
 kind: "cmd";
 pattern: string;
 tokens: readonly (readonly string[])[];
}
export interface GlobMatcher {
 kind: "glob";
 pattern: string;
 segments: readonly string[];
}
export interface ArgsMatcher {
 kind: "args";
 path: readonly string[];
 regex: RegExp;
 source: string;
}
/** `count>=N:<field>~<regex>` / `repeat>=N:<field>~<regex>` over a multi-line stop field (SPEC §2 form 5). */
export interface LinesMatcher {
 kind: "lines";
 mode: "count" | "repeat";
 min: number;
 field: "session_tools" | "tools";
 regex: RegExp;
 source: string;
}
export type AtomMatcher = RegexMatcher | CmdMatcher | GlobMatcher | ArgsMatcher | LinesMatcher;
/** Flow matchers support deterministic atoms, comma-AND, and `|` OR (no `llm:` predicates). */
export type FlowMatcher =
 | AtomMatcher
 | { kind: "and"; matchers: AtomMatcher[] }
 | { kind: "or"; matchers: FlowMatcher[] };
/** Comma-AND `match:` (SPEC §2): every condition pins an explicit field/atom valid for the event;
 * no default field, no bare regex, no llm member. Single-field rules keep the `regex` shape. */
export type Matcher = FlowMatcher | { kind: "llm"; predicate: string; prefilter?: RegexMatcher };

export interface ForecastGate {
 flow: string;
 step: string;
 min_samples: number;
 failure_cost_usd: number;
 min_value_usd: number;
}

/** Active, unpaused, non-shadow flow frame visible to signal-time `when: flow:` gating. */
export interface ActiveFlowRef {
 key: string;
 step: string;
}

/**
 * `when:` grammar (comma-separated, AND): `has:<file-at-repo-root>` | `remote~<regex>` gate user/pack files at load;
 * `failed` (on: result only), `sub` (on: tool/result reflexes, and lightweight tool/result-started flows with `terminal: done` only),
 * `flow:<scope>/<id>[#<step>]` / `!flow:...` (ordinary reflexes only), and `kind:<role>` | `model~<regex>` | `env:<name>`
 * (every event, every scope, reflexes and flows) are checked per signal.
 */
export type WhenClause =
 | { kind: "has"; file: string }
 | { kind: "remote"; regex: RegExp }
 | { kind: "failed" }
 | { kind: "sub" }
 | { kind: "flow"; scope: "project" | "user" | "pack"; id: string; step?: string; negated?: boolean }
 | { kind: "kind"; role: string }
 | { kind: "model"; regex: RegExp }
 | { kind: "env"; name: string };

export interface Reflex {
 /** file stem, unique within its scope */
 id: string;
 path: string;
 scope: ReflexScope;
 on: ReflexEvent;
 match: Matcher;
 unless?: FlowMatcher;
 forecast?: ForecastGate;
 do: ReflexAction;
 /** default when omitted: "active" (hand-written files are meant to run; learned ones are written as "shadow") */
 state: ReflexState;
 /** Runtime-minted transition identity; prevents old hash evidence surviving a state round trip. */
 lifecycleEpoch?: string;
 when: WhenClause[];
 /** how often an active reflex may act: per turn (default) or once per session. Session allowances use file-path identity (#116); only legacy entries without a string key fall back to content hash. Shadow logging ignores it. */
 once: "turn" | "session";
 /** markdown body after the frontmatter, trimmed. Injected text, or the reason shown on block/ask. */
 body: string;
 /** sha256 hex of the full file content; trust and log identity */
 hash: string;
 /** set by the loader when the body ends with a `<!-- reflex: learned ... -->` footer: a mined rule, not hand-written (issue #8) */
 learned?: boolean;
 /** lane digest from that footer: the worktree root that mined the rule; absent on historical learned files (issue #8) */
 learnedLane?: string;
}

/** One `when:` atom of a flow step: `fact=v1|v2` or `fact!=v1|v2`. `?` (unknown) is a legal value here, never declared. */
export interface FlowGuard {
 fact: string;
 negate: boolean;
 values: string[];
}

export type FlowTerminal = "done" | "wait" | "user";

/**
 * One `ok:` line of a non-terminal step (SPEC §13): comma-AND conditions over the act's
 * result — every condition carries a `tool~`, `command~`, `path~` (fields recorded at the
 * call's admission) or `text~` (the result output) prefix; an empty left side matches any
 * non-error result — plus the facts that line assigns together. Lines evaluate in order;
 * first match wins.
 */
export interface FlowOk {
 when: RegexMatcher[];
 assign: { fact: string; value: string }[];
}

export interface FlowStep {
 name: string;
 when: FlowGuard[];
 /** tool-call matcher for the command that performs this step (`act:` or `read:`); absent on terminal steps */
 act?: FlowMatcher;
 /** optional deterministic negation paired with `act:`/`read:` (with per-segment exclusion for `cmd` matchers) */
 unless?: FlowMatcher;
 /**
  * declared with `read:` instead of `act:` (SPEC §13.2): the act re-reads state, so it stays in
  * turn at every non-terminal step and its result applies this step's `sets:` (SPEC §13.4, §13.6)
  */
 read?: true;
 source?: { argv: string[] };
 /** facts the act's result must emit, all together (SPEC §13.4); empty on terminal steps */
 sets: string[];
 /** act-success alternatives (SPEC §13); empty on `sets:` steps and terminal steps */
 ok: FlowOk[];
 /**
  * act-failure alternatives (SPEC §13.4): the same shape as `ok:`, applied only to a non-empty error result of a
  * call admitted as this step's act, so a flow can require "see it fail"; only on `ok:` steps, else empty
  */
 fail: FlowOk[];
 terminal?: FlowTerminal;
 /** Exact loaded child identity, resolved by inventory checking. */
 run?: string;
 /** Bound parameter values for parameterized `run: <scope>/<id>(k=v, ...)`. */
 runArgs?: Readonly<Record<string, string>>;
 owner?: string;
 forceTool?: string;
 body: string;
 /** short text delivered instead of `body` when the step becomes current again in the same run (SPEC §13.6); 1–120 chars */
 recap?: string;
 /** `silent: true` (SPEC §13.6): never delivers step text and never refuses a stop; act guards and fact intake still apply */
 silent?: true;
}

/**
 * Flow: one file, a decision list over enumerated facts (SPEC §13). The first step whose
 * guard holds is current. Facts come only from bound tool output; the runtime derives
 * every stop block, act guard and step injection from this structure.
 */
export interface Flow {
 /** file stem, unique within its scope */
 id: string;
 path: string;
 scope: ReflexScope;
 state: ReflexState;
 lifecycleEpoch?: string;
 when: WhenClause[];
 start: { event: "prompt" | "tool" | "result"; match: FlowMatcher } | { event: "parent" };
 /** `key: thread|task` (SPEC §13.5): one run per host-confirmed claim; same-key re-entry keeps progression */
 key?: "thread" | "task";
 ttl?: { n: number; unit: "s" | "m" | "h" | "t" };
 /** tool-call matcher a result must come from to yield a FACT-block fact; required only when some step uses `sets:` */
 from?: FlowMatcher;
 /**
  * producers (calls also matching `from`) that may run concurrently with each other;
  * a flow declaring it requires every bound result to carry a `FACT @seq=<n>` ordering key
  */
 shared?: FlowMatcher;
 /** declared facts in file order */
 facts: { name: string; values: string[] }[];
 /** facts in no step's `sets:` and no `ok:` assignment — settable from any bound call (escape hatches) */
 free: string[];
 /** Parser-generated private child terminal returns; never writable by tool output. */
 returns?: { fact: string; child: string }[];
 steps: FlowStep[];
 never: { step: string; when: FlowGuard[] }[];
 /** non-fatal checker findings */
 warnings: string[];
 /** Declared parameter names (`params: a, b`) on `start: parent` template flows. */
 params?: readonly string[];
 /** Raw template content for parameterized flows, instantiated per `run:` call site. */
 template?: string;
 /** sha256 hex of the full file content; trust and run identity */
 hash: string;
}

export interface FlowResult {
 call?: string;
 text: string;
 isError: boolean;
 phase: "running" | "final";
 job?: { id: string; state: "running" | "completed" | "failed" | "cancelled" };
}

/** Serializable call admission; gen always names the admitted frame's run. */
export interface FlowCallBinding {
 gen?: string;
 from: boolean;
 shared: boolean;
 step?: string;
 act: boolean;
 read?: string;
 fields: { tool?: string; command?: string; path?: string };
 paths?: readonly string[];
 args?: Record<string, unknown>;
 source?: { argv: string[]; run: string };
 rootGen?: string;
 frame?: string;
}

/** Structural host session-entry contract shared across adapters (SPEC §12.2 / §13.8). */
export interface SessionEntry {
 type: string;
 id?: string;
 customType?: string;
 data?: unknown;
}

/** Keep legacy run fields in place: older consumers read the outer root directly. */
export interface FlowRunSnapshot {
 hash: string;
 active: boolean;
 gen?: string;
 facts: Record<string, FlowFactSnapshot>;
 injected?: string;
 stuck: number;
 blocks?: number;
 braked?: boolean;
 err?: string;
 seq?: number;
 seen?: string[];
 pendingJobs?: { job: string; call: string; writer: string; binding: FlowCallBinding; overlapped: boolean }[];
 /** claim key a `key:` flow's run belongs to (`<thread>` or `<thread>/<task>`); absent on unkeyed runs */
 claim?: string;
 /**
  * Provider-owned extension state, namespaced by provider id (SPEC §12.2 / §13.8).
  * Reserved key `_reflex` holds host-neutral external-flow flags (`released`, `externalOwned`).
  */
 ext?: Record<string, unknown>;
}

export type FlowDisposition = "Pass" | "Continue" | "Yield" | "Push" | "Done" | "Fail";
export interface FlowYieldOwner {
 flow: string;
 step: string;
 owner: string;
 terminal: "wait" | "user";
}
export interface FlowStackSnapshot {
 version: 1;
 frames: Array<{ key: string; run: FlowRunSnapshot; parentStep?: string }>;
 disposition: FlowDisposition;
 yieldOwner?: FlowYieldOwner;
 force?: { flow: string; step: string; stage: "inject" | "block" | "native" | "fail"; attempts: number };
}
export interface FlowSnapshot {
 key: string;
 run: FlowRunSnapshot;
 stack?: FlowStackSnapshot;
}
export interface ReflexError {
 path: string;
 message: string;
}

/** Field a bare `match:` regex runs against, per event. */
export const DEFAULT_FIELD: Record<ReflexEvent, string> = {
 prompt: "text",
 tool: "command",
 result: "text",
 stop: "text",
};

/** Fields a `match:` condition may pin, per event (SPEC §2). `error` (`when: failed`) and `sub` (`when: sub`) are flags, not regex fields. */
export const MATCH_FIELDS: Record<ReflexEvent, readonly string[]> = {
 prompt: ["text"],
 tool: ["command", "content", "outside", "path", "tool"],
 result: ["text", "tool"],
 stop: ["session_tools", "text", "tool_calls", "tools"],
};

/** A subagent's dispatch-declared write roots (SPEC §12.1); empty = read-only. Normalized absolute paths. */
export interface WriteBinding { readonly roots: readonly string[] }

/** Dispatch reference to an inherited flow, before resolving trust and eligibility (SPEC §12.1). */
export interface FlowBindingRef {
 readonly scope: "project" | "user" | "pack";
 readonly id: string;
}

/** Parsed single-line `;`-delimited `reflex-bind:` dispatch directive (SPEC §12.1). */
export interface SubagentBinding {
 readonly write?: WriteBinding;
 readonly flows: readonly FlowBindingRef[];
 readonly kind?: string;
 readonly invalid?: true;
}

/** Per-kind role constraints loaded from `profiles.json` (SPEC §7, §12.1). */
export interface KindProfile {
 readonly write?: WriteBinding;
 readonly packs?: readonly string[];
 readonly flows?: readonly string[];
}

export interface ProfilesConfig {
 readonly kinds: Readonly<Record<string, KindProfile>>;
}

export interface UntrustedProfile {
 readonly path: string;
 readonly hash: string;
}

/** Pack manifest at `<home>/packs/<name>/pack.json` (SPEC §7.2). */
export interface PackManifest {
 readonly name: string;
 readonly version: string;
 readonly description: string;
 readonly reflexMin: string;
 readonly depends: readonly string[];
 readonly pairsWithSkill?: string;
 readonly corpus?: string;
}

/**
 * What the harness adapter hands to `evaluate`. Fields by event:
 *   prompt: text
 *   tool:   tool, command?, path?, content?, outside? (bound subagent sessions only, §12.1), sub? ("1" in a subagent session)
 *   result: tool, text, error ("1" when the tool errored, else absent), sub? ("1" in a subagent session)
 *   stop:   text (final assistant text), tools (newline-joined "tool command|path" lines this turn),
 *           session_tools (the same lines for the whole session, not reset per prompt; keeps the newest
 *             lines within the 20k match cap),
 *           tool_calls (decimal count of tool calls so far this session, e.g. "12")
 */
export interface Signal {
 event: ReflexEvent;
 fields: Record<string, string | undefined>;
 /** OMP edit targets; a path matcher hits if any target matches. */
 paths?: readonly string[];
 /** Structured tool input arguments for `args.<dotpath>~<regex>` matching on `tool` signals. */
 args?: Record<string, unknown>;
}

export interface Project {
 /** stable 12-hex key: sha256(remote ?? root) */
 key: string;
 root: string;
 remote?: string;
}

export interface Fired {
 reflex: Reflex;
 shadow: boolean;
}

/**
 * evaluate() result. Shadow reflexes appear in `fired` only (never act).
 * Precedence among active matches: block > ask > inject. `inject` carries the
 * SELECTED injections as Fired identities (budget-applied, in load order:
 * project, user, pack; then id) — consumers join bodies, never guess by text.
 */
export interface Verdict {
 inject: Fired[];
 block?: Fired;
 ask?: Fired;
 fired: Fired[];
}

export interface Config {
 /** "review": nothing changes state without /reflex review. "inject-only": inject candidates auto-promote/prune. "auto": everything. */
 autonomy: "review" | "inject-only" | "auto";
 /** publication consent for mined candidates: "review" (default) never writes learned files automatically; "auto" allows creation under autonomy too. Raw local logs exist either way. */
 learnedWrites: "review" | "auto";
 /** learned files land in <home>/learned/<project.key>/ by default; true opts back into <repo>/.reflex/learned (SPEC §7) */
 learnedInRepo: boolean;
 /** max injected characters per event (~400 tokens) */
 injectBudget: number;
 /** max active reflexes per project; lowest fire-rate evicted to shadow when exceeded */
 maxActive: number;
 /** distinct sessions with a shadow fire (without override) before promotion; session-less legacy fires count one each */
 promoteAfter: number;
 /** active reflex with zero fires for this many days → delete proposal */
 pruneAfterDays: number;
 /** ask reflex with override ratio above this (min 4 PRESENTED asks) → demote to shadow */
 demoteOverrideRatio: number;
 /** share of sessions (0..1) in which an active learned inject is withheld and logged as a control fire; 0 disables outcome measurement */
 holdout: number;
 /** per-arm sessions required before outcome evidence may judge a rule */
 outcomeMinSamples: number;
 /** delivered flow stop blocks per flow run (a re-entry starts afresh) before further ones are logged but not returned */
 maxStopBlocks: number;
 /** §9 work correlation: a shared-dialect matcher source with a named group `thread` and an optional `task`; "" = off */
 workPattern: string;
 /** consecutive refused stops at one flow step, with no accepted fact between, before the flow hands back control */
 flowStuckAfter: number;
 /** Home-only, disabled-by-default local predicate service. No remote fallback. */
 llmJudgeEnabled: boolean;
 llmJudgeLocalUrl: string;
 llmJudgeModel: string;
 llmJudgeTimeoutMs: number;
 llmJudgeAllowBlocks: boolean;
 /** Absolute local forecast file; empty disables economic gates. */
 forecastFile: string;
 /** Optional regex sources extending built-in session-bound command exclusions in mining (SPEC §10 / §10.1). */
 sessionBoundPatterns: string[];
}

export const DEFAULT_CONFIG: Config = {
 autonomy: "inject-only",
 learnedWrites: "review",
 learnedInRepo: false,
 injectBudget: 1600,
 maxActive: 40,
 promoteAfter: 3,
 pruneAfterDays: 30,
 demoteOverrideRatio: 0.5,
 holdout: 0.2,
 outcomeMinSamples: 5,
 maxStopBlocks: 5,
 flowStuckAfter: 3,
 workPattern: "",
 llmJudgeEnabled: false,
 llmJudgeLocalUrl: "",
 llmJudgeModel: "",
 llmJudgeTimeoutMs: 250,
 llmJudgeAllowBlocks: false,
 forecastFile: "",
 sessionBoundPatterns: [],
};

/**
 * JSONL rows, one file per project: `<home>/log/<project.key>.jsonl`. Text fields are
 * capped at 300 chars by the writer. `call` is the host's toolCallId and `session` the
 * writer's session id; together they correlate a result with its exact invocation.
 * Fired rows carry that writer identity too, so interleaved session boundaries
 * cannot reattribute a delayed guard delivery to another writer.
 * Legacy rows without them stay readable, but result-fix learning never infers the
 * pairing positionally. `root` records the worktree that wrote the row: `project.key`
 * hashes the remote, so sibling worktrees share one log. Mining excludes foreign
 * roots but keeps rootless legacy semantic rows. Worktree-local lifecycle review uses
 * explicitly attributed local fired/override rows; shared learned files retain project-wide history.
 */
export type LogTruncation = Partial<Record<"text" | "command" | "path" | "call" | "session" | "snippet" | "reason", { originalLength: number; omittedChars: number }>>;

export interface JudgeTrace {
 hash: string;
 signal_hash: string;
 status: "true" | "false" | "disabled" | "disallowed" | "timeout" | "error" | "budget" | "prefilter";
 elapsed_ms: number;
 cached: boolean;
 model?: string;
 tokens_in?: number;
 tokens_out?: number;
 cost_usd?: number;
}
export interface ForecastCheck {
 hash: string;
 flow_hash: string;
 step: string;
 state_hash: string;
 status: "pass" | "below" | "unavailable";
 expected_value_usd?: number;
}
export interface ForecastRow {
 flow_hash: string;
 step: string;
 facts: Record<string, string>;
 n: number;
 failed: number;
 failure_rate: number;
 cost_n: number;
 median_cost_usd: number | null;
 elapsed_n: number;
 median_elapsed_ms: number | null;
}
export interface ForecastFileV1 {
 schema: "reflex.forecast";
 version: 1;
 corpus_hash: string;
 rows: ForecastRow[];
}
/** Optional metadata only on the existing semantic signal rows; never a new log kind. */
export interface SignalEvidence {
 judges?: JudgeTrace[];
 judges_truncated?: boolean;
 forecast_checks?: ForecastCheck[];
}
/** Session exposure coverage, not per-fire attribution. Missing dimensions use n=0 only inside present usage. */
export type MetricSum = { n: number; sum: number };
export type UsageSums = {
 tokens_in: MetricSum; tokens_out: MetricSum; cost_usd: MetricSum; elapsed_ms: MetricSum;
 cost_basis?: "actual" | "estimate" | "mixed";
};
export type LogRow = (
 /** `host`/`session`: the writing harness and writer session; bundled hosts write `host: "omp" | "pi" | "claude-code" | "codex" | "antigravity" | "hermes" | "openclaw"`; legacy headers may omit provenance */
 | { ts: number; kind: "session"; project: string; active: number; shadow: number; host?: string; hostVersion?: string; hostRulebook?: string; session?: string; root?: string }
/** `thread`/`task`: the writer session's work binding (§9 work correlation), on prompt/tool/result/fired/stop/flow rows only; `agent`/`parent`: subagent identity (§9), same rows, written only by subagent writers */
 | ({ ts: number; kind: "prompt"; text: string; session?: string; root?: string; thread?: string; task?: string; agent?: string; parent?: string } & SignalEvidence)
 /** `retry`: same tool and targets were refused earlier in this writer session; `replay`: the hold id this call served (SPEC §9 held writes, OMP). */
 | ({ ts: number; kind: "tool"; tool: string; command?: string; path?: string; args?: string[]; call?: string; retry?: boolean; replay?: string; session?: string; root?: string; thread?: string; task?: string; agent?: string; parent?: string } & SignalEvidence)
 | ({ ts: number; kind: "result"; tool: string; error: boolean; text: string; call?: string; session?: string; root?: string; thread?: string; task?: string; agent?: string; parent?: string } & SignalEvidence)
 /** `delivered`: the reflex actually acted (inject reached the model / block or ask was returned). False for shadow fires, budget-dropped injects, paused sessions. `call`: the toolCallId of the tool/result signal that fired it. `holdout`: an active learned inject withheld for this session as the outcome control arm. */
 | { ts: number; kind: "fired"; reflex: string; hash: string; event: ReflexEvent; action: ReflexAction; shadow: boolean; delivered: boolean; snippet: string; call?: string; holdout?: boolean; session?: string; root?: string; thread?: string; task?: string; agent?: string; parent?: string }
 /** the final assistant message of an evaluated stop (§9): `text` is the scrubbed LAST 300 units; `sourceTruncated` is true when the source (or its scrubbed form) was longer, so a miner never treats a clipped message as whole evidence */
 | ({ ts: number; kind: "stop"; text: string; sourceTruncated: boolean; session?: string; root?: string; thread?: string; task?: string; agent?: string; parent?: string } & SignalEvidence)
 /** explicit writer-attributed session end (§9): the only row, besides the session's own prompt, that closes a pending stop episode. `journalBytes`/`journalEntries`: the Claude Code session journal's size at end (§14.1); other hosts omit them */
 | { ts: number; kind: "end"; session: string; root?: string; journalBytes?: number; journalEntries?: number; tokens_in?: number; tokens_out?: number; cost_usd?: number; cost_basis?: "actual" | "estimate" | "mixed"; elapsed_ms?: number; model?: string }
 /** user approved an `ask` (the only override source — a model retrying a blocked command is not one) */
 | { ts: number; kind: "override"; reflex: string; hash: string; root?: string }
 /** outcome evidence removed a learned rule; `identity` (16-hex canonical digest) is never re-mined or re-promoted */
 | { ts: number; kind: "verdict"; reflex: string; hash: string; identity: string; reason: string; session?: string; root?: string }
 /** flow runtime evidence (SPEC §13.8); `flow` is `<scope>/<id>`. Never read as flow state. `err` (stuck/brake) is a
  * 12-hex sha256 prefix of the run's last failed tool result text, a digest and never the text itself. */
 | { ts: number; kind: "flow"; flow: string; hash: string; event: FlowLogEvent; step?: string; facts?: Record<string, string>; delivered?: boolean; recap?: boolean; reason?: string; call?: string; job?: string; intake?: "tool-result" | "async-result" | "source"; err?: string; session?: string; root?: string; thread?: string; task?: string; agent?: string; parent?: string; disposition?: FlowDisposition; stackRoot?: string; depth?: number; child?: string; terminal?: FlowTerminal; yieldOwner?: FlowYieldOwner; forceStage?: "inject" | "block" | "native" | "fail" }) & { truncated?: LogTruncation };

export type FlowLogEvent = "start" | "reentry" | "facts" | "reject" | "step" | "block" | "stuck" | "brake" | "conflict" | "divergence" | "done" | "discard";

/** Lifecycle mutation. Creates carry full file content; the rest carry the reflex as reviewed. */
export type Proposal =
 | { kind: "create"; path: string; reason: string; content: string }
 /** `verdict`: outcome evidence (not idleness) removes this rule; applying it writes a `verdict` tombstone row */
 | { kind: "promote" | "demote" | "delete"; path: string; reason: string; reflex: Reflex; verdict?: boolean };

/** Result of attempting one proposal's mutation. `hash` is the content now on disk. */
export type ApplyOutcome =
 | { status: "applied"; path: string; hash?: string }
 | { status: "skipped"; path: string; reason: string }
 | { status: "failed"; path: string; reason: string };

/** One applied attempt: the proposal, its outcome, and whether the new content is trusted. */
export interface Application {
 proposal: Proposal;
 outcome: ApplyOutcome;
 /** false when the file was written but recording its new hash in trust.json failed */
 approved: boolean;
 /** trustHashes failure text when a write landed but its hash was not recorded */
 trustError?: string;
}

/** Home layout (`$REFLEX_HOME` or `~/.reflex`): `*.md` (user), `packs/<name>/*.md`, `log/`, `learned/<project.key>/`, `learned/_harness/` (pooled learned injects), `trust.json`, `config.json`, `report.json` (the OMP `/reflex report` command's own state: it reads and rewrites the lastView stamp, #82). */

/** Counts-only multi-host telemetry wire contract; authenticated client identity is transport-only. */
export type EvidenceArm = {
 n: number;
 recovered: number;
 usage: Pick<UsageSums, "tokens_in" | "tokens_out" | "cost_usd" | "elapsed_ms">;
};
export const KNOWN_HOSTS = [
 "omp",
 "pi",
 "claude-code",
 "codex",
 "antigravity",
 "hermes",
 "openclaw",
] as const;
export type KnownHostName = (typeof KNOWN_HOSTS)[number];
/** Bundled host adapter contracts (SPEC §13.9). Known hosts plus extensible kebab-case ids. Unknown never means absent. */
export type HostName = KnownHostName | (string & {});

export type EvidenceExportV1 = {
 schema: "reflex.evidence";
 version: 1;
 host: string;
 runtime: KnownHostName;
 project_key_hash: string;
 window: { start: number; end: number };
 rules: {
  hash: string; sessions: number; fires: number; delivered: number;
  treated: EvidenceArm | null; control: EvidenceArm | null;
 }[];
};

export type HostRange = "*" | { readonly min: string; readonly max?: string };
export interface HostCapabilities {
 readonly toolAliases: Readonly<Record<string, string>> | "unknown";
 readonly errorFlags: "omp-is-error" | "claude-code-hook" | "is-error" | "hook-result" | "none" | "unknown";
 readonly stopTiming: "main-final" | "none" | "unknown";
 readonly promptVeto: "omp-ingress" | "claude-code-submit" | "input-handled" | "hook-submit" | "hook-exit2" | "none" | "unknown";
 readonly backgroundResults: "omp-async-message" | "tool-result" | "none" | "unknown";
 readonly nativeToolChoice: "named" | "none" | "unknown";
 readonly continuationCaps: { readonly advisory: number | "unknown"; readonly refusal: number | "unknown" } | "unknown";
 readonly transcriptUsage: "omp-branch" | "claude-code-transcript-path" | "session-branch" | "transcript-path" | "none" | "unknown";
 readonly compactionEvents: "omp-session-events" | "session-events" | "none" | "unknown";
 readonly flowResultNormalization: "omp-bash-metadata-v1" | "none" | "unknown";
}
export interface HostRule { readonly host: HostName; readonly range: HostRange; readonly capabilities: Partial<HostCapabilities>; readonly evidence: readonly string[] }
export interface HostRulebook { readonly schemaVersion: 1; readonly rules: readonly HostRule[] }
export interface HostArtifact {
 readonly schemaVersion: 1;
 readonly rulebookHash: string;
 readonly hosts: readonly { readonly host: HostName; readonly unknownVersion: HostCapabilities; readonly ranges: readonly { readonly min: string; readonly max?: string; readonly capabilities: HostCapabilities }[] }[];
}

/** Skill-to-Flow Compiler (D1 Phase 2, SPEC §15) zero-dependency artifact and diagnostic contracts. */
export type SkillPosture = "advisory" | "shadow-guided" | "strict";
export type SkillFactStrategy = "ok-fail" | "source";
export type SkillFreshness = "reentry" | "ttl";
export type SkillSubagentPolicy = "none" | "inherit" | "verify-rail" | "read-only";
export type SkillBrickKind = "flow" | "when-flow" | "comma-and" | "ttl" | "tdd-rail" | "quarantine" | "director" | "subagent";

export interface SkillDirectiveStep {
 line: number;
 name: string;
 command?: string;
 tool?: string;
 path?: string;
 success?: string;
 fail?: string;
 requires?: string;
 idempotent?: boolean;
 mayFail?: boolean;
 redGreen?: boolean;
 readOnly?: boolean;
 body?: string;
}

export interface SkillDirectiveGuard {
 line: number;
 command?: string;
 tool?: string;
 path?: string;
 unless?: string;
 when?: string;
 action: "block" | "ask";
 body: string;
}

export interface SkillDirectiveRule {
 line: number;
 on: ReflexEvent;
 match: string;
 do: ReflexAction;
 when?: string;
 once?: "turn" | "session";
 body: string;
}

export interface SkillProfile {
 posture: SkillPosture;
 factStrategy: SkillFactStrategy;
 freshness: SkillFreshness;
 ttl?: string;
 subagent: SkillSubagentPolicy;
 director?: boolean;
 bricks?: SkillBrickKind[];
 triggers?: string[];
 scope?: "project" | "user" | "pack";
 pointerBudgetChars?: number;
}

export interface SkillUpgradeDiagnostics {
 coveragePct: number;
 lineCoveragePct: number;
 observableStepCount: number;
 totalStepCount: number;
 unobservableSteps: { line: number; text: string; reason: string }[];
 inlineConditionalRisks: { line: number; text: string; reason: string }[];
 residualRatio: number;
 originalTokensEst: number;
 pointerTokensEst: number;
 tokenSavingsEstPct: number;
 directivesHonored: string[];
 recommendations: string[];
}

export interface SkillShadowSafetySummary {
 passed: boolean;
 pass1InterferenceCount: number;
 pass2FalseBlockCount: number;
 pass2Done: boolean;
 replayFlowActivationCount: number;
 replayRuleFireCount: number;
 problems: string[];
}

export interface SkillThinPointerSummary {
 file: string;
 chars: number;
 tokensEst: number;
 budgetChars: number;
 withinBudget: boolean;
}

export interface HostExecResult {
 code: number | null;
 stdout: string;
 stderr: string;
 killed?: boolean;
}

export interface HostProviderContext {
 cwd: string;
 projectRoot?: string;
 sessionId: string;
 controlSessionId: string;
 isSub: boolean;
 paused: boolean;
 /** False if sessionId, controlSessionId, or judgeGeneration changed since dispatch. */
 isCurrent(): boolean;
 /** Host-defined tool error flag semantics are known (false when unknown). */
 errorKnown?: boolean;
 toolInput?: Record<string, unknown>;
 command?: string;
 stdout?: string;
 commandCwd?: string;
 signal?: AbortSignal;
 /** Bounded host command runner (e.g. OMP `pi.exec`), when provided by the host. */
 exec?(cmd: string, args: string[], opts?: { timeout?: number; cwd?: string; signal?: AbortSignal }): Promise<HostExecResult>;
 /** Persist a host session custom entry (guarded against stale async session switches by the runtime). */
 persist?(customType: string, data?: unknown): void;
 /** Tool-call history for the current turn, ending at the call being evaluated (`index` is its position). */
 toolHistory?: { lines: readonly string[]; index: number; rules: readonly Reflex[] };
 /** Read the host session branch safely; an unreadable branch yields an empty list. */
 getBranch?(): readonly SessionEntry[];
 /** Surface a host diagnostic (OMP: `ui.notify(message, "warning")`). */
 warn?(message: string): void;
}

export interface ExternalFlowObservation {
 /** When omitted, preserves `prior.active` (or `true` when creating a new run). */
 active?: boolean;
 /** Fact values to apply (`name -> declared value`). Ignored if undeclared on the flow. */
 facts?: Record<string, string>;
 /** When true, replaces prior facts, resets `stuck`/`blocks`, and mints a fresh `gen` (unless `active === false`). */
 replaceFacts?: boolean;
 /** Step name to mark as already delivered. */
 injected?: string;
 /** When true, an active non-terminal run does not block `stop()`. */
 released?: boolean;
 /** When true, `guardTool()` and `wouldBlockTool()` skip this run (model tools never bind to it). */
 externalOwned?: boolean;
 /** Provider-specific opaque state stored at `FlowRunSnapshot.ext[provider.id]`. */
 ext?: unknown;
}

export interface HostProvider {
 readonly id: string;
 /** Host-confirmed session claim read by `key:` flows (SPEC §13.5). */
 getClaim?(ctx: HostProviderContext): FlowClaim | undefined;
 /** Synchronous pre-evaluation tool exemption. Returning `true` skips `rule` without spending `once:`; throws fail closed (`false`). */
 exemptTool?(rule: Reflex, signal: Signal, ctx?: HostProviderContext): boolean;
 /**
  * Keep a spent `once: session` tool block active for the rest of its host turn so sibling calls
  * of one response are refused together; the allowance is still persisted once.
  */
 keepBlockedForTurn?(rule: Reflex): boolean;
 /**
  * Synchronous pre-block check for an eligible active `do: block` tool rule whose static matcher
  * did not match (`true` marks it firing). Used for shell mutations the pack regex cannot express.
  * Throws are treated as no match (`false`).
  */
 blockForTool?(rule: Reflex, signal: Signal): boolean;
 /**
  * Async pre-block check invoked ONLY when `rule` actively matched and would block (`do: block`).
  * Returning `true` allows the call without spending `once:`; `false`, throw, or timeout keeps blocking.
  */
 beforeBlock?(rule: Reflex, signal: Signal, ctx: HostProviderContext): Promise<boolean>;
 /**
  * Async refusal enrichment invoked after a block is decided. Bounded and fail-open:
  * timeout, throw, `undefined`, or empty string preserves the base refusal unmodified.
  */
 enrichRefusal?(rule: Reflex, signal: Signal, ctx: HostProviderContext): Promise<string | undefined>;
 /**
  * Project external host state into a flow run (SPEC §12.2). Return `undefined` to leave the flow untouched.
  */
 observeExternalFlow?(flow: Flow, run: FlowRunSnapshot | undefined, ctx: HostProviderContext): Promise<ExternalFlowObservation | undefined>;
 /** Observe a normalized signal and raw host event (e.g. to track claims or confirmation receipts). */
 onSignal?(signal: Signal, rawEvent: unknown, ctx: HostProviderContext): void | Promise<void>;
 /** Restore provider session state from selected branch entries on start/branch/compaction. */
 onRestore?(entries: readonly SessionEntry[], ctx: HostProviderContext): void;
 /** Reset provider session state when the host control session changes. */
 onReset?(ctx: HostProviderContext): void;
}

/** Host-neutral options for extension factories accepting `HostProvider` plugins (SPEC §12.2). */
export interface ReflexExtensionOptions {
 providers?: readonly HostProvider[];
}

export interface SkillCompileReport {
 skill: string;
 sha256: string;
 mode: "deterministic" | "ir" | "model";
 model: string | null;
 attempts: number;
 state: ReflexState;
 admitted: boolean;
 problems: string[];
 coverage: { lines: number; cited: number; residual: number };
 sourceLines?: Record<string, Record<string, [number, number]>>;
 profile: SkillProfile;
 diagnostics: SkillUpgradeDiagnostics;
 shadowSafety?: SkillShadowSafetySummary;
 thinPointer?: SkillThinPointerSummary;
 files: string[];
}
