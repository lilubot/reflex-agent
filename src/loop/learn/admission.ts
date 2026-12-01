// Candidate admission, grouping and the prevention/procedure builders (move-only split of learn.ts; behavior unchanged).
import type { CommandDeltaStat } from "../cmddelta.ts";
import { CD_TOLERANT, cleanCommand, reusable, type SessionBoundMatcher } from "./command.ts";
import { commonSteps, inOrder, shapeOf, type Semantic } from "./semantic.ts";
import { errorPattern, escapeRegex } from "./signature.ts";
import type { Candidate } from "./types.ts";

/** One distinct argument delta within a group: the key-set change, and the sessions/recoveries that showed it. */
export interface DeltaStat {
 added: string[];
 removed: string[];
 sessions: Set<string>;
 n: number;
 ts: number;
 rootless: boolean;
}

export interface Group {
 tool: string;
 sig: string;
 count: number;
 /** failures whose result row carries a root (issue #8) */
 rootedCount: number;
 failCmds: Set<string>;
 /** commands a single-candidate recovery of THIS signature already proved (issue #43) */
 demonstrated: Set<string>;
 stuck?: { text: string; ts: number; rootless: boolean };
 /** identical retries (same session, tool, subject) right after this failure: sessions where one failed again, and counts */
 retries: { futileIn: Set<string>; futile: number; recovered: number };
 /** the group's ADMITTED command remedy (SPEC §10.1), set after admission; feeds prevention */
 fix?: { cmd: string; ts: number; rootless: boolean };
 /** first admitted failure: pattern source and timestamp for group-level candidates */
 text: string;
 firstTs: number;
 /** §10.1 argument delta: recoveries where both calls carried `args`, and the deltas seen in them */
 deltaObs: number;
 deltas: Map<string, DeltaStat>;
 /** §10.1 command-token delta (#74): recoveries where both calls carried a command, and the flag deltas seen in them */
 cmdDeltaObs: number;
 cmdDeltas: Map<string, CommandDeltaStat>;
 /** per writer session: the proven recovery steps a passing retry followed (#59 procedures) */
 recs: Map<string, { steps: string[]; rootless: boolean }>;
}

export const FIXED_BY = "Last time this error was fixed by: ";
/** Admission thresholds (SPEC §10.1), shared with distillation (§10.3). */
export const ADMIT_SESSIONS = 2;
export const ADMIT_SUCCESS_SHARE = 0.1;
/** A command matcher (prevention, distilled tool rule) must guard calls that fail at least this often. */
export const PREVENT_FAIL_SHARE = 0.6;
/** A stuck hint needs identical retries to fail again at least this often, in ≥2 sessions (SPEC §10.1). */
export const RETRY_FUTILE_SHARE = 0.5;
/** An argument delta must cover at least this share of the group's observable recoveries (SPEC §10.1). */
export const DELTA_RECOVERY_SHARE = 0.6;
/**
 * Host refusal markers — the host refused the call itself and already showed its own remedy,
 * so an `on: result` hint keyed on this text fires after the fact and saves nothing
 * (provenance: 11 of 55 candidates in the 4,082-session OMP harvest were exactly this).
 */
const HOST_REFUSAL = /^\^?(?:blocked by\b|tool call was not executed)/i;

/** Why admission dropped a candidate; reported only to an explicit `why` observer (dry runs, tuning). */
export interface Rejection {
 gate: "sessions" | "precision" | "remedy" | "conflict" | "futility" | "delta" | "host-refusal";
 source: string;
 body: string;
 detail: string;
}

/**
 * Admission (SPEC §10.1): a learned `on: result` hint must generalize beyond the episode that
 * minted it. Its matcher must hit host-flagged failures in ≥2 writer sessions and success output
 * in at most 10% of its matches; a remedy must be derived in ≥2 sessions and be the matcher's
 * single most-repeated remedy (a tie names nothing). A matcher keyed on host refusal text
 * (the call was never executed) is rejected outright. Other events keep their own gates.
 */
export function admit(cands: Candidate[], sm: Semantic[], why?: (r: Rejection) => void): Candidate[] {
 // buckets key on the case-folded source: the matcher regex is case-insensitive and grouping
 // lower-cases, so `Error:` and `error:` variants of one signature pool their failure and
 // remedy evidence instead of dying as two one-session buckets (#47)
 const matchers = new Map<string, { re: RegExp; needle?: string; failed: Set<string>; failures: number; successes: number }>();
 const remedies = new Map<string, Map<string, Set<string>>>(); // matcher → remedy body → sessions
 const repeats = new Map<string, Set<string>>(); // tool-event (correction) candidate → sessions
 for (const c of cands) {
  if (c.on !== "result") {
   const id = `${c.source}\n${c.body}`;
   if (c.segment !== undefined) repeats.set(id, (repeats.get(id) ?? new Set<string>()).add(c.segment));
   continue;
  }
  const key = c.source.toLowerCase();
  if (!matchers.has(key)) matchers.set(key, { re: new RegExp(c.source, "i"), needle: needleOf(c.source), failed: new Set(), failures: 0, successes: 0 });
  if (c.segment === undefined) continue;
  const byBody = remedies.get(key) ?? new Map<string, Set<string>>();
  byBody.set(c.body, (byBody.get(c.body) ?? new Set<string>()).add(c.segment));
  remedies.set(key, byBody);
 }
 // identical (text, error) result rows collapse to one regex test (#47): repeats are the norm
 // in this log, and counts and session sets aggregate back to exactly the per-row tallies
 const seen = new Map<string, { text: string; error: boolean; n: number; segs: Set<string> }>();
 for (const { row, segment } of sm) {
  if (row.kind !== "result") continue;
  const k = `${row.error ? 1 : 0}\u0000${row.text}`;
  const a = seen.get(k) ?? { text: row.text, error: !!row.error, n: 0, segs: new Set<string>() };
  a.n++;
  a.segs.add(segment);
  seen.set(k, a);
 }
 for (const a of seen.values()) {
  const upper = a.text.toUpperCase();
  for (const m of matchers.values()) {
   if (m.needle !== undefined && !upper.includes(m.needle)) continue;
   if (!m.re.test(a.text)) continue;
   if (a.error) {
    m.failures += a.n;
    for (const s of a.segs) m.failed.add(s);
   } else m.successes += a.n;
  }
 }
 const out: Candidate[] = [];
 for (const c of cands) {
  if (c.on !== "result") {
   // a correction is one instruction in one session until it recurs in another (#49)
   const n = c.segment === undefined ? ADMIT_SESSIONS : repeats.get(`${c.source}\n${c.body}`)!.size;
   if (n < ADMIT_SESSIONS) why?.({ gate: "sessions", source: c.source, body: c.body, detail: `instruction in ${n} session` });
   else out.push(c.segment === undefined ? c : { ...c, evidence: `instruction in ${n} sessions` });
   continue;
  }
  // a host refusal is not a failure the agent can head off: the call was never executed
  // and the host already showed its remedy, so the candidate names nothing worth matching
  if (HOST_REFUSAL.test(c.source)) {
   why?.({ gate: "host-refusal", source: c.source, body: c.body, detail: "host refusal text — the call was not executed and the host already showed its remedy" });
   continue;
  }
  const key = c.source.toLowerCase();
  const m = matchers.get(key)!;
  const total = m.failures + m.successes;
  const failed = `failures in ${m.failed.size} sessions, ${m.successes}/${total} matches on success output`;
  if (m.failed.size < ADMIT_SESSIONS || m.successes > ADMIT_SUCCESS_SHARE * total) {
   why?.({ gate: m.failed.size < ADMIT_SESSIONS ? "sessions" : "precision", source: c.source, body: c.body, detail: failed });
   continue;
  }
  let evidence = failed;
  if (c.segment !== undefined) {
   const byBody = remedies.get(key)!;
   const own = byBody.get(c.body)!.size;
   const rivals = [...byBody].filter(([body]) => body !== c.body).map(([, s]) => s.size);
   if (own < ADMIT_SESSIONS || rivals.some((n) => n >= own)) {
    const gate = own < ADMIT_SESSIONS ? "remedy" : "conflict";
    why?.({ gate, source: c.source, body: c.body, detail: `${evidence}, remedy in ${own} sessions, ${rivals.length} rival remedies` });
    continue;
   }
   evidence += `, remedy in ${own} sessions`;
  }
  out.push({ ...c, evidence: c.evidence ? `${c.evidence}; ${evidence}` : evidence });
 }
 return out;
}

/**
 * The longest literal every match of an `errorPattern` source must contain, upper-cased, or
 * undefined when the source is not one (then the regex alone decides). A necessary condition
 * only: `includes` on upper-cased text never rejects a case-insensitive regex match of an ASCII
 * literal, and it skips the regex on the vast majority of texts (a leading `\S*` piece makes
 * each test quadratic in the text length).
 */
function needleOf(source: string): string | undefined {
 let best = "";
 for (const piece of source.replace(/^\^/, "").split(/\\S\*|\\d\+/)) {
  if (/[.*+?()[\]{}|^$]/.test(piece.replace(/\\[^A-Za-z0-9]/g, "")) || /\\[A-Za-z0-9]/.test(piece)) return undefined;
  const literal = piece.replace(/\\(.)/g, "$1");
  if (literal.length > best.length) best = literal;
 }
 return best && /^[\x20-\x7e]+$/.test(best) ? best.toUpperCase() : undefined;
}

/**
 * Prevention candidate for a fixed command group: every failing command shares a two-word shape,
 * that shape fails reliably across the whole log, and the fix does not share it.
 */
export function prevention(g: Group, calls: { cmd: string; error: boolean | undefined }[]): Candidate | undefined {
 if (!g.fix) return undefined;
 const shapes = [...g.failCmds].map(shapeOf);
 const first = shapes[0];
 if (!first || shapes.some((s) => !s || s[0] !== first[0] || s[1] !== first[1])) return undefined;
 const source = `${CD_TOLERANT}${escapeRegex(first[0])}\\s+${escapeRegex(first[1])}(?=\\s|$)`;
 const re = new RegExp(source, "i");
 if (re.test(g.fix.cmd)) return undefined; // the hint would fire on its own remedy
 let n = 0;
 let errors = 0;
 for (const c of calls) {
  if (c.error === undefined || !re.test(c.cmd)) continue;
  n++;
  if (c.error) errors++;
 }
 if (n < 3 || errors / n < PREVENT_FAIL_SHARE) return undefined;
 return {
  on: "tool",
  field: "command",
  source,
  body: `Before \`${first[0]} ${first[1]}\`: in this project it failed ${errors} of ${n} times (${g.sig.slice(0, 100)}). What worked instead: \`${g.fix.cmd}\``,
  tool: g.tool,
  ts: g.fix.ts,
  sig: g.sig,
  rootless: g.rootedCount < 2 || g.fix.rootless,
 };
}

/**
 * Procedure candidates from ≥2 writer sessions agreeing on recovery steps (#59).
 * A chain preserves an already-admitted command remedy's first line (#43 stage credit
 * included), then names the full procedure. Start-up hints also accept first-run passes.
 */
export function procedureCandidates(g: Group, out: Candidate[], ritual: ReadonlyMap<string, { steps: string[]; rootless: boolean }>, sessionBound?: readonly SessionBoundMatcher[]): void {
 const recoveries = [...g.recs.values()];
 const steps = recoveries.length >= ADMIT_SESSIONS ? commonSteps(recoveries.map((r) => r.steps)) : [];
 const rootless = recoveries.some((r) => r.rootless);
 if (steps.length >= 2) {
  const credited = new Map<string, Set<string>>();
  for (const c of out) {
   if (c.on !== "result" || c.tool !== g.tool || c.sig !== g.sig || c.segment === undefined || !c.body.startsWith(FIXED_BY)) continue;
   credited.set(c.body, (credited.get(c.body) ?? new Set<string>()).add(c.segment));
  }
  for (const [body, sessions] of credited) if (sessions.size < ADMIT_SESSIONS) credited.delete(body);
  for (let k = out.length - 1; k >= 0; k--) {
   const c = out[k]!;
   if (c.on !== "result" || c.tool !== g.tool || c.sig !== g.sig || !c.body.startsWith(FIXED_BY)) continue;
   if (credited.has(c.body)) out[k] = { ...c, body: `${c.body}\nRecovery procedure: ${inOrder(steps)}`, rootless: c.rootless || rootless };
   else out.splice(k, 1);
  }
  if (credited.size === 0) out.push({ on: "result", field: "text", source: errorPattern(g.text)!, body: `${FIXED_BY}${inOrder(steps)}`, tool: g.tool, ts: g.firstTs, sig: g.sig, rootless, evidence: `same recovery steps in ${recoveries.length} sessions` });
 }
 // First-run passes support prevention at startup, never a missing result-remedy session.
 const recs = [...recoveries, ...ritual.values()];
 if (recs.length < ADMIT_SESSIONS) return;
 const setup = commonSteps(recs.map((r) => r.steps));
 if (setup.length === 0) return;
 const fails = [...new Set([...g.failCmds].map(cleanCommand))];
 const failing = fails[0];
 if (fails.length !== 1 || !failing || !reusable(failing, sessionBound)) return;
 const why = g.sig.slice(0, 100).replace(/["`]/g, "'");
 out.push({ on: "prompt", field: "text", source: "\\S", body: `Known start-up failure in this project: \`${failing}\` fails with "${why}". Run first: ${inOrder(setup)}. Then \`${failing}\`.`, tool: g.tool, ts: g.firstTs, sig: g.sig, rootless: recs.some((r) => r.rootless), evidence: `start-up procedure in ${recs.length} sessions` });
}
