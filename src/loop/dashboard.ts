import type { Config, LogRow, Reflex } from "../types";
import { normalizeRoot, sha256 } from "../core/project";
import { identityDigest, rejectedIdentities } from "./learn";
import { outcomeVerdict, SELF_RECOVERY } from "./lifecycle";
import { outcomesByHash, recoveryRate, usageComparison, type Outcome, type UsageComparison } from "./outcome";

// Outcome dashboard (#82): display only. No new measurement, no contract change — the
// states below are derived from what `outcomesByHash` already produces and from the
// lifecycle's own delete rule, so nothing here can drift from `review`.

/** Evidence state of one learned rule against its held-back sessions (SPEC §10.2). */
export type EvidenceState = "collecting" | "not needed" | "helping" | "not helping";

/**
 * The one classification (#82), display-only: `not helping` is the evidence verdict the
 * lifecycle's delete rule reaches for an ACTIVE learned inject (tombstoned identity or
 * `outcomeVerdict`; adoption failures count without arm minimums — pinned by
 * conformance/outcome-state.jsonl). `review` proposes that delete only for active learned
 * injects, so a shadow or non-inject rule can show `not helping` while no delete is pending.
 * Evaluation order: `not helping`, then `not needed` — the promotion veto (`SELF_RECOVERY`),
 * reachable on the control arm alone because a shadow-era rule has no treated arm by
 * construction — then `collecting` while either arm is below `outcomeMinSamples`, else `helping`.
 * `o === undefined` means no measurable episode yet. Pure: takes the per-arm counts, not the rows.
 */
export function evidenceState(o: Outcome | undefined, config: Config, rejected = false): EvidenceState {
 const min = config.outcomeMinSamples;
 if (rejected || (o !== undefined && outcomeVerdict(o, min) !== undefined)) return "not helping";
 if (o === undefined) return "collecting";
 if (o.control.n >= min && recoveryRate(o.control) >= SELF_RECOVERY) return "not needed";
 if (o.treated.n < min || o.control.n < min) return "collecting";
 return "helping";
}

/** Treated-minus-control recovery rate in percentage points. */
export function marginPoints(o: Outcome): number {
 return (recoveryRate(o.treated) - recoveryRate(o.control)) * 100;
}

/** One table row per learned rule; `state === "pool incomplete"` never shows partial numbers. */
export interface EvidenceRow {
 scope: "project" | "harness";
 id: string;
 state: EvidenceState | "pool incomplete";
 /** collecting: `n/min` (progress toward the bar); otherwise `recovered/n` */
 treated: string;
 control: string;
 /** signed percentage points, or `—` while either arm is below `outcomeMinSamples` */
 margin: string;
 /** numeric margin when both arms are at/above the minimum, for ranking */
 marginValue?: number;
 lastFired?: number;
 /** Dimension-specific coverage and session exposure deltas; never causal savings. */
 usage?: UsageComparison;
}

export interface DashboardOpts {
 /** learned project rules (this project's log is their evidence) */
 projectRules: Reflex[];
 /** harness rules (the pooled log is their evidence) */
 harnessRules: Reflex[];
 projectRows: LogRow[];
 /** `undefined` = pool incomplete: harness rows show no numbers at all */
 pool?: { rows: LogRow[] };
 config: Config;
 /** the same worktree scoping review uses (§10.2 ownership): under `learnedInRepo` only this
  *  root's fires and verdicts count for project rules; the shared store pools the project */
 root?: string;
}

// Every date the report shows is the same UTC day stamp.
const day = (ts: number): string => new Date(ts).toISOString().slice(0, 10);

/** Evidence rows for every learned rule: project rules first, then harness, each by id. */
export function evidenceRows(opts: DashboardOpts): EvidenceRow[] {
 const min = opts.config.outcomeMinSamples;
 const own = opts.config.learnedInRepo ? opts.root : undefined;
 const outcomes = outcomesByHash(opts.projectRows, own);
 const rejected = rejectedIdentities(opts.projectRows, own);
 const poolOutcomes = opts.pool === undefined ? undefined : outcomesByHash(opts.pool.rows);
 const poolRejected = opts.pool === undefined ? undefined : rejectedIdentities(opts.pool.rows);
 // one pass per row set instead of one per rule; project fires honour the same worktree scope
 // as the outcomes above — a sibling worktree's fire is not this worktree's evidence
 const lastFires = (rows: LogRow[], root?: string) => {
  const scope = root === undefined ? undefined : normalizeRoot(root);
  const at = new Map<string, number>();
  for (const r of rows) {
   if (r.kind !== "fired") continue;
   if (scope !== undefined && (typeof r.root !== "string" || normalizeRoot(r.root) !== scope)) continue;
   const seen = at.get(r.hash);
   if (seen === undefined || r.ts > seen) at.set(r.hash, r.ts);
  }
  return at;
 };
 const projectLast = lastFires(opts.projectRows, own);
 const poolLast = opts.pool === undefined ? undefined : lastFires(opts.pool.rows);
 const cells = (o: Outcome | undefined, rej: boolean): Pick<EvidenceRow, "state" | "treated" | "control" | "margin" | "marginValue" | "usage"> => {
  const state = evidenceState(o, opts.config, rej);
  const ready = (o?.treated.n ?? 0) >= min && (o?.control.n ?? 0) >= min;
  const usage = o?.treated.usage || o?.control.usage ? { usage: usageComparison(o, min) } : {};
  if (!ready) {
   return { state, treated: `${o?.treated.n ?? 0}/${min}`, control: `${o?.control.n ?? 0}/${min}`, margin: "—", ...usage };
  }
  const value = marginPoints(o!);
  return {
   state,
   treated: `${o!.treated.recovered}/${o!.treated.n}`,
   control: `${o!.control.recovered}/${o!.control.n}`,
   margin: `${value >= 0 ? "+" : "-"}${Math.abs(value).toFixed(1)}pt`,
   marginValue: value,
   ...usage,
  };
 };
 const project = opts.projectRules.map((r): EvidenceRow => {
  const c = cells(outcomes.get(r.hash), rejected.has(identityDigest(r)));
  return { scope: "project", id: r.id, ...c, lastFired: projectLast.get(r.hash) };
 });
 const harness = opts.harnessRules.map((r): EvidenceRow => {
  if (poolOutcomes === undefined || poolRejected === undefined) {
   return { scope: "harness", id: r.id, state: "pool incomplete", treated: "—", control: "—", margin: "—" };
  }
  const c = cells(poolOutcomes.get(r.hash), poolRejected.has(identityDigest(r)));
  return { scope: "harness", id: r.id, ...c, lastFired: poolLast!.get(r.hash) };
 });
 return [...project, ...harness].sort(
  (a, b) => a.scope === b.scope ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.scope === "project" ? -1 : 1,
 );
}

/** Short `/reflex status` summary: counts per state, then the top 3 helping rules by margin. */
export function summarize(rows: EvidenceRow[]): string[] {
 if (rows.length === 0) return [];
 const counts: Record<EvidenceState, number> = { helping: 0, collecting: 0, "not needed": 0, "not helping": 0 };
 let incomplete = 0;
 for (const r of rows) {
  if (r.state === "pool incomplete") incomplete++;
  else counts[r.state]++;
 }
 const top = rows
  .filter((r) => r.state === "helping" && r.marginValue !== undefined)
  .sort((a, b) => (b.marginValue! - a.marginValue!) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  .slice(0, 3);
 const first = `outcomes: helping ${counts.helping}, collecting ${counts.collecting}, not needed ${counts["not needed"]}, not helping ${counts["not helping"]}`
  + (incomplete > 0 ? ` — harness pool incomplete for ${incomplete} rule(s)` : "");
 return top.length > 0 ? [first, `top margins: ${top.map((r) => `${r.id} ${r.margin}`).join(", ")}`] : [first];
}

/** Full `/reflex report` table, one line per learned rule. */
export function reportTable(rows: EvidenceRow[]): string[] {
 if (rows.length === 0) return [];
 const delta = (n: number | null | undefined, unit: "USD" | "ms", basis?: string): string =>
  n == null ? "unmeasured" : `${n >= 0 ? "+" : "-"}${unit === "USD" ? "$" : ""}${Math.abs(n).toFixed(unit === "USD" ? 4 : 0)}${unit === "ms" ? "ms" : ` [${basis}]`}`;
 const coverage = (r: EvidenceRow): string => r.state === "pool incomplete" ? "unmeasured" : (["tokens_in", "tokens_out", "cost_usd", "elapsed_ms"] as const)
  .map((metric) => `${metric}:${r.usage?.[metric].treated_n ?? 0}/${r.usage?.[metric].control_n ?? 0}`).join(" ");
 const table = rows.map((r) => [
  r.scope, r.id, r.state, r.treated, r.control, r.margin, r.lastFired === undefined ? "never" : day(r.lastFired),
  ...(["treated", "control"] as const).map((arm) => {
   const mean = r.usage?.cost_usd[`${arm}_mean`];
   return mean == null ? "unmeasured" : `$${mean.toFixed(4)} [${r.usage?.cost_usd[`${arm}_basis`]}]`;
  }),
  delta(r.usage?.cost_usd.delta, "USD", r.usage?.cost_usd.delta_basis), delta(r.usage?.elapsed_ms.delta, "ms"), coverage(r),
 ]);
 const head = ["scope", "id", "state", "treated", "control", "margin", "last fired", "treated mean USD", "control mean USD", "USD delta", "elapsed delta", "coverage treated/control"];
 const widths = head.map((h, i) => Math.max(h.length, ...table.map((cells) => cells[i]!.length)));
 const line = (cells: string[]): string => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]! + 2))).join("").trimEnd();
 return [line(head), ...table.map(line), "Session exposure deltas (treated - control); per-rule exposures are not additive and are not measured savings."];
}

/** Verdict tombstones for the report: identity, rule id if known, when, why (newest first, capped). */
export function deletedLines(rows: LogRow[], limit = 10): string[] {
 const verdicts = rows
  .filter((r): r is Extract<LogRow, { kind: "verdict" }> => r.kind === "verdict")
  .sort((a, b) => b.ts - a.ts);
 if (verdicts.length === 0) return [];
 const more = Math.max(0, verdicts.length - limit);
 return [
  "deleted rules:",
  ...verdicts.slice(0, limit).map((v) => `  ${day(v.ts)} ${v.reflex || "(unknown rule)"} · identity ${v.identity} · ${v.reason}`),
  ...(more > 0 ? [`  … ${more} more`] : []),
 ];
}

/** Fires, distinct firing sessions and verdict deletes strictly newer than `lastView`. */
export function sinceLines(rows: LogRow[], lastView: number | undefined): string[] {
 if (lastView === undefined) return ["since last view: first view — this report sets the baseline"];
 const sessions = new Set<string>();
 let fires = 0;
 let deleted = 0;
 for (const r of rows) {
  if (r.ts <= lastView) continue;
  if (r.kind === "fired") {
   fires++;
   if (r.session !== undefined) sessions.add(r.session);
  } else if (r.kind === "verdict") deleted++;
 }
 return [`since last view (${day(lastView)}): ${fires} fire(s), ${sessions.size} session(s), ${deleted} rule(s) deleted`];
}

// ---- Flow and compiled-rule reporting, estimates, trace links (C1, SPEC §10.2.2) ----------------
// Pure over log rows and rule file bytes: no I/O, no clock. `/reflex report` renders these; the
// association of counts, estimates and stage statuses lives here, not in the layout.

export interface FlowStat {
 flow: string;
 starts: number;
 steps: number;
 blocks: number;
 stuck: number;
 done: number;
}

const FLOW_COUNTER = { start: "starts", step: "steps", block: "blocks", stuck: "stuck", done: "done" } as const;

/**
 * Per-flow run counters from `flow` rows. Only `start`, `step`, `block`, `stuck` and `done` are
 * counted — `reentry`, `discard`, `facts`, `reject`, `brake`, `conflict` and `divergence` are not
 * outcomes of a run. A flow with no counted row has no entry (no zero-filled flows). Sorted by key.
 */
export function flowStats(rows: LogRow[]): FlowStat[] {
 const out = new Map<string, FlowStat>();
 for (const r of rows) {
  if (r.kind !== "flow" || !Object.prototype.hasOwnProperty.call(FLOW_COUNTER, r.event)) continue;
  let s = out.get(r.flow);
  if (!s) {
   s = { flow: r.flow, starts: 0, steps: 0, blocks: 0, stuck: 0, done: 0 };
   out.set(r.flow, s);
  }
  s[FLOW_COUNTER[r.event as keyof typeof FLOW_COUNTER]]++;
 }
 return [...out.values()].sort((a, b) => (a.flow < b.flow ? -1 : a.flow > b.flow ? 1 : 0));
}

export interface CompiledFire {
 id: string;
 fires: number;
 shadow: number;
 delivered: number;
}

/**
 * Fires of the CURRENT revision of each compiled rule: rows match by content hash, never by id, so
 * an older revision's fires and ordinary rules are excluded. A compiled rule that never fired still
 * has an entry (zero fires). Sorted by id.
 */
export function compiledFires(rows: LogRow[], compiled: { id: string; hash: string }[]): CompiledFire[] {
 const byHash = new Map<string, CompiledFire[]>();
 const out = compiled.map((c): CompiledFire => {
  const entry = { id: c.id, fires: 0, shadow: 0, delivered: 0 };
  byHash.set(c.hash, [...(byHash.get(c.hash) ?? []), entry]);
  return entry;
 });
 for (const r of rows) {
  if (r.kind !== "fired") continue;
  for (const e of byHash.get(r.hash) ?? []) {
   e.fires++;
   if (r.shadow) e.shadow++;
   if (r.delivered) e.delivered++;
  }
 }
 return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** What a compiled file says about where it came from (SPEC §10.2.2): reporting metadata, never an admission credential. */
export interface Provenance {
 skill: string;
 sha256: string;
 /** size of the skill body the compiled form displaced; absent when the footer does not say */
 bodyTokens?: number;
}

const COMPILED_FOOTER = /^<!-- reflex: compiled skill=([A-Za-z0-9._-]+) sha256=([0-9a-f]{64})(?: body-tokens=(\d+))? -->$/;

/**
 * Compiled-skill provenance: the LAST non-blank line of the file, and only that line, must be
 * exactly `<!-- reflex: compiled skill=<name> sha256=<64 hex> [body-tokens=<digits>] -->`, outside any
 * Markdown code fence. A footer quoted in the body, inside a fence that is still open at that line
 * (a fence closes only with the same character and at least the opening length), followed by more
 * content, prefixed on its line, or with a malformed digest or size is not provenance (undefined) — never a guess.
 */
export function compiledProvenance(source: string): Provenance | undefined {
 const lines = source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
 let last = lines.length - 1;
 while (last >= 0 && lines[last]!.trim() === "") last--;
 if (last < 0) return undefined;
 const m = COMPILED_FOOTER.exec(lines[last]!.trimEnd());
 if (!m) return undefined;
 let fence: { char: string; length: number } | undefined;
 for (const line of lines.slice(0, last)) {
  if (!fence) {
   const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
   if (open && !(open[1]![0] === "`" && open[2]!.includes("`"))) fence = { char: open[1]![0]!, length: open[1]!.length };
  } else {
   const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
   if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) fence = undefined;
  }
 }
 if (fence) return undefined;
 const bodyTokens = m[3] === undefined ? undefined : Number(m[3]);
 if (bodyTokens !== undefined && !Number.isSafeInteger(bodyTokens)) return undefined;
 return { skill: m[1]!, sha256: m[2]!, ...(bodyTokens === undefined ? {} : { bodyTokens }) };
}

export interface FlowEstimate {
 flow: string;
 /** distinct sessions that started this revision of the flow and never read its skill */
 sessions: number;
 /** displaced body × sessions; absent (never zero) without provenance, a body size, or a session */
 tokens?: number;
 label: string;
}

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A tool row that reads the skill: `skill://<name>`, a `skills/<name>/` path, or `<name>/SKILL.md`, as a
 * relative or absolute path (either slash) or inside a command. The name must start at a token boundary, so
 * `my-<name>/SKILL.md` is another skill.
 */
function readsSkill(row: Extract<LogRow, { kind: "tool" }>, skill: string): boolean {
 const name = escapeRe(skill.toLowerCase());
 const hit = new RegExp(`(?<![\\w.-])skill://${name}(?![\\w.-])|(?<![\\w.-])skills/${name}/|(?<![\\w.-])${name}/skill\\.md(?![\\w.-])`);
 return [row.path, row.command].some((text) => text !== undefined && hit.test(text.replaceAll("\\", "/").toLowerCase()));
}

/**
 * Labelled counterfactual token estimate per compiled flow: the skill body the compiled form
 * displaced, times the distinct sessions that ran THIS revision of the flow (`start` rows by hash)
 * without reading the skill. Live data cannot measure what the skill would have cost, so this is an
 * estimate and says so; the lab number (G1) is the measurement. No provenance, no body size, or no
 * eligible session means no number — never zero.
 */
export function flowTokenEstimate(
 rows: LogRow[],
 flows: { flow: string; hash: string; provenance?: Provenance }[],
): FlowEstimate[] {
 const reads = new Map<string, Extract<LogRow, { kind: "tool" }>[]>();
 for (const r of rows) {
  if (r.kind !== "tool" || r.session === undefined) continue;
  const list = reads.get(r.session);
  if (list) list.push(r);
  else reads.set(r.session, [r]);
 }
 return flows.map((f): FlowEstimate => {
  const started = new Set<string>();
  for (const r of rows) if (r.kind === "flow" && r.event === "start" && r.flow === f.flow && r.hash === f.hash && r.session !== undefined) started.add(r.session);
  const eligible = f.provenance === undefined
   ? started.size
   : [...started].filter((s) => !(reads.get(s) ?? []).some((t) => readsSkill(t, f.provenance!.skill))).length;
  const body = f.provenance?.bodyTokens;
  if (body === undefined || eligible === 0) {
   const why = f.provenance === undefined
    ? "no compiled provenance"
    : body === undefined
     ? "compiled provenance carries no body size"
     : "no session ran the flow without reading its skill";
   return { flow: f.flow, sessions: eligible, label: `estimate unavailable: ${why}` };
  }
  return {
   flow: f.flow,
   sessions: eligible,
   tokens: body * eligible,
   label: "estimate (counterfactual, not measured): displaced skill body × sessions that ran the flow without reading the skill",
  };
 });
}

export type TraceStage = { status: "present" | "absent" } & Record<string, unknown>;

export interface TraceLink {
 id: string;
 /** sha256 of the file's own bytes: the identity every stage joins on */
 hash: string;
 /** mined provenance from the trailing learned footer; absent for hand-written rules */
 harvest: TraceStage;
 /** the exact bytes passed the trust gate; untrusted bytes are never admitted */
 admission: TraceStage;
 /** measured arms (both ≥ `outcomeMinSamples`) of an admitted rule; fire activity alone is not an outcome */
 outcome: TraceStage;
 /** fired rows under this hash: activity, shown separately from `outcome` */
 fires: number;
}

const LEARNED_FOOTER = /^<!-- reflex: learned (\S+) · (.*) -->$/;

function learnedFooter(source: string): { mined: string; tool?: string; sig?: string } | undefined {
 const lines = source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
 let last = lines.length - 1;
 while (last >= 0 && lines[last]!.trim() === "") last--;
 // one valid trailing compiled footer is metadata stacked after the learned footer; it never displaces the learned provenance
 // (a quoted, fenced, malformed or hand-written trailing line is not one, and stays the last line judged)
 if (last >= 0 && compiledProvenance(source) !== undefined) {
  last--;
  while (last >= 0 && lines[last]!.trim() === "") last--;
 }
 const m = last < 0 ? null : LEARNED_FOOTER.exec(lines[last]!.trimEnd());
 if (!m) return undefined;
 const tool = /(?:^| · )tool=([^\s·]+)/.exec(m[2]!)?.[1];
 const sig = /(?:^| · )sig=(.*?)(?: · lane=\S+)?$/.exec(m[2]!)?.[1];
 return { mined: m[1]!, ...(tool === undefined ? {} : { tool }), ...(sig === undefined ? {} : { sig }) };
}

/**
 * harvest → admission → live outcome for rule files (ROADMAP: every live rule can be traced).
 * Each stage is independent: harvest comes from the file's own learned footer, admission from the
 * trust gate (`trusted`), outcome from `outcomesByHash` over `rows` — present only when the rule is
 * admitted and both arms reach `outcomeMinSamples`. Hash joins use the file's bytes, so another
 * rule's or another revision's rows never fill a gap. `root` scopes outcomes to one worktree
 * exactly as the evidence table does. Sorted by id.
 */
export function traceLinks(opts: {
 files: { id: string; content: string; trusted: boolean }[];
 rows: LogRow[];
 config: Pick<Config, "outcomeMinSamples">;
 root?: string;
}): TraceLink[] {
 const min = opts.config.outcomeMinSamples;
 const outcomes = outcomesByHash(opts.rows, opts.root);
 // fires follow the same worktree attribution as the outcomes: with a root, only rows carrying that normalized
 // root count (sibling worktrees and rootless legacy rows are excluded); without one every fire counts
 const scope = opts.root === undefined ? undefined : normalizeRoot(opts.root);
 const fires = new Map<string, number>();
 for (const r of opts.rows) {
  if (r.kind !== "fired") continue;
  if (scope !== undefined && (typeof r.root !== "string" || normalizeRoot(r.root) !== scope)) continue;
  fires.set(r.hash, (fires.get(r.hash) ?? 0) + 1);
 }
 return opts.files
  .map((f): TraceLink => {
   const hash = sha256(f.content);
   const footer = learnedFooter(f.content);
   const o = outcomes.get(hash);
   const measured = f.trusted && o !== undefined && o.treated.n >= min && o.control.n >= min;
   const arms = measured ? o! : undefined;
   return {
    id: f.id,
    hash,
    harvest: footer ? { status: "present", ...footer } : { status: "absent" },
    admission: f.trusted ? { status: "present" } : { status: "absent" },
    outcome: arms
     ? { status: "present", treated: `${arms.treated.recovered}/${arms.treated.n}`, control: `${arms.control.recovered}/${arms.control.n}` }
     : { status: "absent" },
    fires: fires.get(hash) ?? 0,
   };
  })
  .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** `/reflex report` flow section: one line per flow with activity, or an explicit no-activity line. */
export function flowReportLines(stats: FlowStat[]): string[] {
 if (stats.length === 0) return ["flows: no flow activity"];
 return [
  "flows:",
  ...stats.map((s) => `  ${s.flow} — starts ${s.starts}, steps ${s.steps}, blocks ${s.blocks}, stuck ${s.stuck}, done ${s.done}`),
 ];
}

// ---- Flow-run reporting (13a): per flow AND per revision hash, counted per activation -----------------
// `/reflex report` reads one project's log and keeps its single per-flow line above; seat evidence
// spans thousands of homes, so this section renders from scripts/reflex-report.mjs (--log-dir).
// Pure over rows: attribution follows the log's own row order per flow key, never a session identity.

/** A counted label: fact-reject reasons and out-of-turn pairs, most first. */
export interface FlowRunCount {
 label: string;
 count: number;
}

export interface FlowRunStat {
 flow: string;
 /** revision hash of the activation's own `start`/`reentry` row */
 hash: string;
 /** activations: `start` + `reentry` rows — the denominator of every rate */
 activations: number;
 /** runs that reached a `done` row */
 doneRuns: number;
 /** runs whose LAST `step` row carries `terminal: wait|user` or `disposition: "Yield"` */
 waitUserRuns: number;
 stuckRuns: number;
 brakeRuns: number;
 /** delivered stop refusals: `block` rows with the stop reason (SPEC §13.8: `block` is delivered) */
 stopBlocks: number;
 /** delivered out-of-turn act blocks */
 turnBlocks: number;
 /** shadow would-have-blocked rows, any reason */
 divergences: number;
 /** fact `reject` rows by reason */
 rejects: FlowRunCount[];
 /** out-of-turn pairs `current <- attempted`, parsed from the block/divergence reason text */
 turns: FlowRunCount[];
}

const OUT_OF_TURN_REASON = /^act of step "(.*)" out of turn$/;
const STOP_REASON = "stop at a non-terminal step";

const ranked = (m: Map<string, number>): FlowRunCount[] =>
 [...m].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));

/**
 * Per-activation flow outcomes, grouped by flow key and revision hash. Each `start` or `reentry`
 * row opens one activation; later rows of the same flow attach to it until that flow's next
 * activation, so counts are per run, never per session or per event-burst. A row before a flow's
 * first activation belongs to no run and is not counted. `waitUserRuns` is derived ONLY from the
 * activation's last `step` row (`terminal` wait/user, or `disposition: "Yield"`): logs whose step
 * rows carry neither — the deployed seat pin — report zero rather than a guess.
 */
export function flowRunStats(rows: LogRow[]): FlowRunStat[] {
 const stats = new Map<string, FlowRunStat>();
 const rejects = new Map<string, Map<string, number>>();
 const turns = new Map<string, Map<string, number>>();
 const open = new Map<string, { key: string; done: boolean; stuck: boolean; brake: boolean; yield: boolean }>();
 const close = (flow: string): void => {
  const a = open.get(flow);
  if (!a) return;
  open.delete(flow);
  const s = stats.get(a.key)!;
  if (a.done) s.doneRuns++;
  if (a.stuck) s.stuckRuns++;
  if (a.brake) s.brakeRuns++;
  if (a.yield) s.waitUserRuns++;
 };
 for (const r of rows) {
  if (r.kind !== "flow") continue;
  if (r.event === "start" || r.event === "reentry") {
   close(r.flow);
   const key = `${r.flow}\u0000${r.hash}`;
   let s = stats.get(key);
   if (!s) {
    s = { flow: r.flow, hash: r.hash, activations: 0, doneRuns: 0, waitUserRuns: 0, stuckRuns: 0, brakeRuns: 0, stopBlocks: 0, turnBlocks: 0, divergences: 0, rejects: [], turns: [] };
    stats.set(key, s);
    rejects.set(key, new Map());
    turns.set(key, new Map());
   }
   s.activations++;
   open.set(r.flow, { key, done: false, stuck: false, brake: false, yield: false });
   continue;
  }
  const a = open.get(r.flow);
  if (!a) continue;
  const s = stats.get(a.key)!;
  if (r.event === "done") a.done = true;
  else if (r.event === "stuck") a.stuck = true;
  else if (r.event === "brake") a.brake = true;
  else if (r.event === "step") {
   const terminal = r.terminal ?? (r.disposition === "Yield" ? "wait" : undefined);
   a.yield = terminal === "wait" || terminal === "user"; // the LAST step row decides: a later plain step un-parks the run
  } else if (r.event === "reject") {
   const m = rejects.get(a.key)!;
   const reason = r.reason ?? "unspecified";
   m.set(reason, (m.get(reason) ?? 0) + 1);
  } else if (r.event === "divergence") {
   s.divergences++;
   const attempted = OUT_OF_TURN_REASON.exec(r.reason ?? "");
   if (attempted) {
    const m = turns.get(a.key)!;
    const pair = `${r.step ?? "?"} <- ${attempted[1]}`;
    m.set(pair, (m.get(pair) ?? 0) + 1);
   }
  } else if (r.event === "block") {
   if (r.reason === STOP_REASON) s.stopBlocks++;
   else {
    const attempted = OUT_OF_TURN_REASON.exec(r.reason ?? "");
    if (attempted) {
     s.turnBlocks++;
     const m = turns.get(a.key)!;
     const pair = `${r.step ?? "?"} <- ${attempted[1]}`;
     m.set(pair, (m.get(pair) ?? 0) + 1);
    }
   }
  }
 }
 for (const flow of [...open.keys()]) close(flow);
 return [...stats.entries()]
  .map(([key, s]) => ({ ...s, rejects: ranked(rejects.get(key)!), turns: ranked(turns.get(key)!) }))
  .sort((a, b) => (a.flow < b.flow ? -1 : a.flow > b.flow ? 1 : a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
}

/** Offline flow-run section: one block per flow revision with per-activation rates and top-three label lists. */
export function flowRunReportLines(stats: FlowRunStat[]): string[] {
 if (stats.length === 0) return ["flow runs: no flow activity"];
 const rate = (n: number, d: number): string => (n / d).toFixed(2);
 const pct = (n: number, d: number): string => `${Math.round((100 * n) / d)}%`;
 const top = (list: FlowRunCount[]): string => {
  const head = list.slice(0, 3).map((x) => `${x.label} ${x.count}`).join(", ");
  return list.length > 3 ? `${head}, +${list.length - 3} more` : head;
 };
 return [
  "flow runs (per flow and revision hash; every rate is per activation):",
  ...stats.flatMap((s) => [
   `  ${s.flow} ${s.hash.slice(0, 8)} — activations ${s.activations}, done ${s.doneRuns} (${pct(s.doneRuns, s.activations)}), wait/user ${s.waitUserRuns} (${pct(s.waitUserRuns, s.activations)}), stuck ${s.stuckRuns} (${pct(s.stuckRuns, s.activations)}), brake ${s.brakeRuns} (${pct(s.brakeRuns, s.activations)})`,
   `    stop refusals ${s.stopBlocks} (${rate(s.stopBlocks, s.activations)}/run), out-of-turn blocks ${s.turnBlocks} (${rate(s.turnBlocks, s.activations)}/run), divergences ${s.divergences} (${rate(s.divergences, s.activations)}/run)`,
   ...(s.rejects.length > 0 ? [`    fact rejects by reason: ${top(s.rejects)}`] : []),
   ...(s.turns.length > 0 ? [`    out-of-turn pairs (current <- attempted): ${top(s.turns)}`] : []),
  ]),
 ];
}

/** Compiled-rule section; empty when no compiled rule is loaded. */
export function compiledReportLines(fires: CompiledFire[]): string[] {
 if (fires.length === 0) return [];
 return [
  "compiled rules (current revision only):",
  ...fires.map((f) => `  ${f.id} — ${f.fires} fire(s) (${f.shadow} shadow, ${f.delivered} delivered)`),
 ];
}

const thousands = (n: number): string => n.toLocaleString("en-US");

/** Estimate section; empty when no compiled flow is loaded. Labelled everywhere, never a claim of tokens saved. */
export function estimateReportLines(estimates: FlowEstimate[]): string[] {
 if (estimates.length === 0) return [];
 return [
  "token estimates for compiled flows (live data cannot measure the counterfactual; the lab figure is the measurement):",
  ...estimates.map((e) =>
   e.tokens === undefined
    ? `  ${e.flow} — ${e.label} (${e.sessions} eligible session(s))`
    : `  ${e.flow} — ${e.label.replace("estimate", `estimate ${thousands(e.tokens)} tokens`)} (${e.sessions} eligible session(s))`),
 ];
}

/**
 * One blank-line-delimited block per traced rule, naming the three ratified stages. Statuses use the
 * recognised vocabulary (SPEC §10.2.2): present = mined / admitted (trusted) / measured with both
 * arms; absent = absent / not admitted / unmeasured. Fire activity is shown only for admitted
 * rules and never inside the outcome stage; an absent outcome carries no arm numbers.
 */
export function traceBlock(link: TraceLink, opts: { poolIncomplete?: boolean } = {}): string[] {
 const admitted = link.admission.status === "present";
 const h = link.harvest;
 const o = link.outcome;
 return [
  `trace ${link.id} — ${admitted ? `${link.fires} fire(s)` : "not run (untrusted)"}`,
  h.status === "present"
   ? `  harvest: mined ${typeof h.mined === "string" ? h.mined.slice(0, 10) : "(undated)"}${typeof h.tool === "string" ? ` (tool ${h.tool})` : ""}`
   : "  harvest: absent (no learned provenance)",
  admitted ? "  admission: admitted (trusted)" : "  admission: not admitted (untrusted; /reflex trust admits it)",
  o.status === "present"
   ? `  outcome: measured — treated ${String(o.treated)}, control ${String(o.control)} recovered`
   : `  outcome: unmeasured (${opts.poolIncomplete ? "log pool incomplete" : admitted ? "below the sample minimum or no measurable episodes" : "a rule that never ran has no live outcome"})`,
 ];
}
