import { normalizeRoot } from "../core/project";
import type { LogRow, UsageSums } from "../types";
import { CORRECTION, cleanCommand, errorSignature, tokens } from "./learn";
import { validUsageNumber } from "./usage";

// Outcome scoring (SPEC §10.2): did the session recover after a rule matched? Treated sessions
// saw the hint; control sessions matched the same rule without seeing it (holdout, or the
// shadow era). One sample per session and arm, so one stubborn session cannot vote 11 times.

/** Same-subject attempts examined after a fire before the episode counts as not recovered. */
const WINDOW = 3;

/** Mirrors LOOKAHEAD in replay.ts. */
const CHAIN_LOOKAHEAD = 20;

/** Same-tool results examined after a result-advice fire; recurrence past this window is a new
 * task, not the advised failure (SPEC §10.2). K=5 keeps every live harness rule's no-hint
 * resolution rate between 61% and 92% on the frozen 3000-session corpus (#78). */
export const RECURRENCE_WINDOW = 5;

export interface Arm {
 n: number;
 recovered: number;
 usage?: UsageSums;
}

export interface Outcome {
 /** first delivered fire per session */
 treated: Arm;
 /** first holdout fire per session, or (shadow era only) first shadow fire per session */
 control: Arm;
 /** treated fires whose next same-tool call reused the suggested command, by that call's result */
 followedOk: number;
 followedFail: number;
 /** Stop-block hashes only: samples whose FIRST prompt after the fire was a correction or stop instruction (SPEC §10.2). */
 harmed?: { treated: number; control: number };
}

export const recoveryRate = (a: Arm): number => (a.n === 0 ? 0 : a.recovered / a.n);

const USAGE_METRICS = ["tokens_in", "tokens_out", "cost_usd", "elapsed_ms"] as const;
type UsageMetric = typeof USAGE_METRICS[number];
type End = Extract<LogRow, { kind: "end" }>;
type CostBasis = NonNullable<UsageSums["cost_basis"]>;

function mergedBasis(a: CostBasis | undefined, b: CostBasis): CostBasis {
 return a === undefined || a === b ? b : "mixed";
}

export type UsageComparison = Record<UsageMetric, {
 treated_n: number; control_n: number;
 treated_mean: number | null; control_mean: number | null; delta: number | null;
 treated_basis?: CostBasis; control_basis?: CostBasis; delta_basis?: CostBasis;
}>;

/** Whole-session exposures, not per-fire charges or additive savings across rules. */
export function usageComparison(o: Outcome | undefined, minSamples: number): UsageComparison {
 const comparison = {} as UsageComparison;
 for (const metric of USAGE_METRICS) {
  const t = o?.treated.usage?.[metric], c = o?.control.usage?.[metric];
  const tn = t?.n ?? 0, cn = c?.n ?? 0;
  const tm = tn > 0 ? t!.sum / tn : null, cm = cn > 0 ? c!.sum / cn : null;
  comparison[metric] = {
   treated_n: tn, control_n: cn, treated_mean: tm, control_mean: cm,
   delta: tn >= minSamples && cn >= minSamples && tm !== null && cm !== null ? tm - cm : null,
  };
  if (metric === "cost_usd") {
   const result = comparison[metric];
   if (tn > 0) result.treated_basis = o!.treated.usage!.cost_basis ?? "actual";
   if (cn > 0) result.control_basis = o!.control.usage!.cost_basis ?? "actual";
   if (result.delta !== null) result.delta_basis = mergedBasis(result.treated_basis, result.control_basis!);
  }
 }
 return comparison;
}

/** Duplicate terminals are one observation; a contradictory terminal invalidates all totals. */
function terminalUsage(seq: LogRow[], root: string | undefined): End | undefined {
 let terminal: End | undefined;
 for (const row of seq) {
  if (row.kind !== "end") continue;
  if (root !== undefined && row.root !== undefined && normalizeRoot(row.root) !== root) continue;
  if (terminal?.cost_usd !== undefined && row.cost_usd !== undefined
   && (terminal.cost_basis ?? "actual") !== (row.cost_basis ?? "actual")) return undefined;
  if (terminal && USAGE_METRICS.some((metric) => terminal![metric] !== row[metric])) return undefined;
  terminal = row;
 }
 return terminal;
}

function addUsage(arm: Arm, terminal: End | undefined): void {
 if (!terminal) return;
 for (const metric of USAGE_METRICS) {
  const value = terminal[metric];
  if (!validUsageNumber(value, metric !== "cost_usd")) continue;
  const usage = arm.usage ??= {
   tokens_in: { n: 0, sum: 0 }, tokens_out: { n: 0, sum: 0 },
   cost_usd: { n: 0, sum: 0 }, elapsed_ms: { n: 0, sum: 0 },
  };
  usage[metric].n++;
  usage[metric].sum += value!;
  if (metric === "cost_usd") usage.cost_basis = mergedBasis(usage.cost_basis, terminal.cost_basis ?? "actual");
 }
}

type Fire = Extract<LogRow, { kind: "fired" }>;
type Call = Extract<LogRow, { kind: "tool" }>;

/** What a retry must be about to count: the cd-stripped program for commands, the file for path tools. */
function subject(row: Call): string {
 if (row.command !== undefined) return (cleanCommand(row.command).split(/\s+/)[0] ?? "").toLowerCase();
 return (row.path ?? "").replaceAll("\\", "/").toLowerCase();
}

/** The tool row that produced the fire's signal, searching back from the fire. */
function trigger(seq: LogRow[], at: number, call: string): Call | undefined {
 for (let j = at - 1; j >= 0; j--) {
  const r = seq[j]!;
  if (r.kind === "tool" && r.call === call) return r;
 }
 return undefined;
}

/** The result row that produced the fire's signal, searching back from the fire by `call`. */
function triggerResult(seq: LogRow[], at: number, call: string): Extract<LogRow, { kind: "result" }> | undefined {
 for (let j = at - 1; j >= 0; j--) {
  const r = seq[j]!;
  if (r.kind === "result" && r.call === call) return r;
 }
 return undefined;
}

/**
 * Recovery for one fire. prompt: no stop guard blocked later in the session. tool/result: a
 * same-tool, same-subject call succeeded within WINDOW attempts (for tool fires the guarded call
 * itself counts). Session end without success = not recovered. undefined = not measurable.
 */
function recovered(seq: LogRow[], at: number, fire: Fire): boolean | undefined {
 if (fire.event === "prompt") {
  for (let j = at + 1; j < seq.length; j++) {
   const r = seq[j]!;
   if (r.kind === "fired" && r.event === "stop" && r.action === "block" && r.delivered && !r.shadow) return false;
  }
  return true;
 }
 if ((fire.event !== "tool" && fire.event !== "result") || fire.call === undefined) return undefined;
 const trig = trigger(seq, at, fire.call);
 if (!trig) return undefined;
 const want = subject(trig);
 const calls = new Map<string, Call>([[fire.call, trig]]);
 let attempts = 0;
 for (let j = at + 1; j < seq.length; j++) {
  const r = seq[j]!;
  if (r.kind === "tool" && r.call !== undefined) calls.set(r.call, r);
  if (r.kind !== "result" || r.tool !== trig.tool || r.call === undefined) continue;
  const c = calls.get(r.call);
  if (!c || subject(c) !== want) continue;
  if (!r.error) return true;
  if (++attempts >= WINDOW) return false;
 }
 return false;
}

/** A stop instruction that the correction detector does not already cover (it covers a leading `stop`/`no,`/`don't`). */
const STOP_INSTRUCTION = /\bi didn'?t ask\b|^\s*undo\b|\bundo (?:that|it|this|all)\b/i;
const harmful = (text: string): boolean => CORRECTION.test(text.trim()) || STOP_INSTRUCTION.test(text);

/**
 * One stop-block episode (SPEC §10.2). Window: from the fire to the FIRST user prompt after it, or to its own
 * session's `end` row, whichever comes first; with neither the episode is pending and unscored (end-of-input never
 * closes it). Recovered: at least one SUCCESSFUL tool execution correlated by `call` inside the window, and the closing
 * prompt is not harmful. Harmed: the closing prompt is a correction or stop instruction. Identical for both arms: work after
 * the user's answer is never autonomous recovery.
 */
function stopEpisode(seq: LogRow[], at: number): { recovered: boolean; harmed: boolean } | undefined {
 const calls = new Set<string>();
 let work = false;
 for (let j = at + 1; j < seq.length; j++) {
  const r = seq[j]!;
  if (r.kind === "tool" && r.call !== undefined) calls.add(r.call);
  else if (r.kind === "result" && !r.error && r.call !== undefined && calls.has(r.call)) work = true;
  else if (r.kind === "prompt" || r.kind === "end") {
   const harmed = r.kind === "prompt" && harmful(r.text);
   return { recovered: work && !harmed, harmed };
  }
 }
 return undefined;
}

/** A hint body carries an explicit remedy (`fixed by:`/`worked instead:`) rather than advice (#78). */
export const hasRemedy = (snippet: string): boolean => suggestion(snippet) !== undefined;

/**
 * Resolution for one result-advice fire (no explicit remedy, SPEC §10.2): the triggering
 * result's error signature must NOT recur in an errored result on that tool within the next
 * RECURRENCE_WINDOW same-tool results. A successful result quoting the diagnostic is not
 * recurrence, but counts toward the window. A path-changing fix (narrowed find, supplied write path) resolves.
 * Session end before the window closes resolves when no recurrence was seen and at least one same-tool result
 * followed; zero same-tool results is not measurable. No admissible signature is not measurable.
 */
function resolved(seq: LogRow[], at: number, fire: Fire): boolean | undefined {
 if (fire.call === undefined) return undefined;
 const trig = triggerResult(seq, at, fire.call);
 if (!trig) return undefined;
 const sig = errorSignature(trig.text);
 if (!sig) return undefined; // "" = no admissible line
 let seen = 0;
 for (let j = at + 1; j < seq.length; j++) {
  const r = seq[j]!;
  if (r.kind !== "result" || r.tool !== trig.tool) continue;
  if (r.error && errorSignature(r.text) === sig) return false;
  if (++seen >= RECURRENCE_WINDOW) return true;
 }
 return seen > 0 ? true : undefined;
}

/** The command a hint recommends — only an explicit remedy ("fixed by:"/"worked instead:"). A code span elsewhere (e.g. the discouraged command) is never a remedy. */
function suggestion(snippet: string): string | undefined {
 const m = /(?:fixed by|worked instead):\s*`?([^`\n]+)`?/i.exec(snippet);
 return m?.[1]?.trim() || undefined;
}

/** Adoption: the next same-tool call after a treated fire shares ≥half the suggestion's tokens. Its own result decides. */
function followed(seq: LogRow[], at: number, fire: Fire): boolean | undefined {
 const s = suggestion(fire.snippet);
 if (!s || fire.call === undefined) return undefined;
 const trig = trigger(seq, at, fire.call);
 if (!trig) return undefined;
 // Chain-only remedies use the same exact stages as replay.ts, not token overlap.
 const remedy = /(?:fixed by|worked instead):([^\n]*)/i.exec(fire.snippet)?.[1]?.trim() ?? "";
 if (/^`[^`]+`(?:, then `[^`]+`)+$/.test(remedy)) {
  const stages = remedy.slice(1, -1).split("`, then `").map(cleanCommand);
  let stage = 0;
  let seen = 0;
  for (let j = at + 1; j < seq.length && seen < CHAIN_LOOKAHEAD; j++) {
   const r = seq[j]!;
   if (r.kind !== "tool" || r.tool !== trig.tool || r.call === fire.call) continue;
   seen++;
   const index = stages.indexOf(cleanCommand(r.command ?? ""));
   if (index === -1) {
    if (stage === 0 && seen === 1) return undefined; // ignored: the next attempt went elsewhere
    continue;
   }
   if (r.call === undefined) return undefined;
   let rr: Extract<LogRow, { kind: "result" }> | undefined;
   for (let k = j + 1; k < seq.length; k++) {
    const row = seq[k]!;
    if (row.kind === "result" && row.call === r.call) { rr = row; break; }
   }
   if (!rr) return undefined; // followed but never ran (blocked)
   if (rr.error) return false;
   if (index < stage) continue;
   if (index > stage) return undefined;
   if (++stage === stages.length) return true;
  }
  return undefined;
 }
 const want = new Set(tokens(cleanCommand(s)));
 if (want.size === 0) return undefined;
 for (let j = at + 1; j < seq.length; j++) {
  const r = seq[j]!;
  if (r.kind !== "tool" || r.tool !== trig.tool || r.call === undefined || r.call === fire.call) continue;
  const got = new Set(tokens(cleanCommand(r.command ?? "")));
  let both = 0;
  for (const t of want) if (got.has(t)) both++;
  if (both / want.size < 0.5) return undefined; // ignored: the next attempt went elsewhere
  for (let k = j + 1; k < seq.length; k++) {
   const rr = seq[k]!;
   if (rr.kind === "result" && rr.call === r.call) return !rr.error;
  }
  return undefined; // followed but never ran (blocked)
 }
 return undefined;
}

/**
 * Per-hash outcome evidence. With `root`, only fires attributed to that worktree count (the same
 * isolation lifecycle statistics use). Rows without a writer session cannot be sequenced and are ignored.
 */
export function outcomesByHash(rows: LogRow[], root?: string, since?: number, sessions?: ReadonlySet<string>): Map<string, Outcome> {
 const own = root === undefined ? undefined : normalizeRoot(root);
 // a hash that ever delivered or held out is in its active era: its plain shadow fires are
 // spent once:session repeats after delivery, contaminated by the hint — never control
 const activeEra = new Set<string>();
 // stop blocks use LOG ORDER instead: contamination starts at the hash's first DELIVERED fire; holdout and plain shadow fires before it stay control
 const stopEra = new Map<string, number>();
 const stopAt = new Map<Fire, number>();
 const bySession = new Map<string, LogRow[]>();
 for (let n = 0; n < rows.length; n++) {
  const r = rows[n]!;
  if (r.kind === "fired" && ((r.delivered && !r.shadow) || r.holdout)) activeEra.add(r.hash);
  if (r.kind === "fired" && r.event === "stop" && r.action === "block") {
   stopAt.set(r, n);
   if (r.delivered && !r.shadow && !stopEra.has(r.hash)) stopEra.set(r.hash, n);
  }
  if (r.kind === "session" || r.kind === "override" || r.kind === "verdict" || r.session === undefined) continue;
  const seq = bySession.get(r.session);
  if (seq) seq.push(r);
  else bySession.set(r.session, [r]);
 }
 const out = new Map<string, Outcome>();
 const sampled = new Set<string>();
 for (const [session, seq] of bySession) {
  // Select samples only after full-history contamination has been established.
  if (sessions !== undefined && !sessions.has(session)) continue;
  const terminals = new Map<string | undefined, End | undefined>();
  for (let i = 0; i < seq.length; i++) {
   const r = seq[i]!;
   if (r.kind !== "fired") continue;
   if (since !== undefined && r.ts < since) continue;
   if (own !== undefined && (typeof r.root !== "string" || normalizeRoot(r.root) !== own)) continue;
   const stopFire = stopAt.get(r);
   const contaminated = stopFire === undefined ? activeEra.has(r.hash) : stopFire >= (stopEra.get(r.hash) ?? Number.POSITIVE_INFINITY);
   const arm = r.delivered && !r.shadow ? "treated" : r.holdout || (r.shadow && !contaminated) ? "control" : undefined;
   if (!arm) continue;
   const key = `${r.hash}\u0000${session}\u0000${arm}`;
   if (sampled.has(key)) continue;
   const episode = stopFire === undefined ? undefined : stopEpisode(seq, i);
   const ok = stopFire !== undefined ? episode?.recovered : r.event === "result" && r.action === "inject" && !hasRemedy(r.snippet) ? resolved(seq, i, r) : recovered(seq, i, r);
   if (ok === undefined) continue;
   sampled.add(key);
   let o = out.get(r.hash);
   if (!o) {
    o = { treated: { n: 0, recovered: 0 }, control: { n: 0, recovered: 0 }, followedOk: 0, followedFail: 0 };
    out.set(r.hash, o);
   }
   o[arm].n++;
   const usageRoot = r.root === undefined ? undefined : normalizeRoot(r.root);
   if (!terminals.has(usageRoot)) terminals.set(usageRoot, terminalUsage(seq, usageRoot));
   addUsage(o[arm], terminals.get(usageRoot));
   if (ok) o[arm].recovered++;
   if (episode) (o.harmed ??= { treated: 0, control: 0 })[arm] += episode.harmed ? 1 : 0;
   if (arm !== "treated") continue;
   const f = followed(seq, i, r);
   if (f === true) o.followedOk++;
   if (f === false) o.followedFail++;
  }
 }
 return out;
}
