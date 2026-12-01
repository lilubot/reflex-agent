// SI-1 offline shadow-window analyzer (private evidence triage; max/ShadowInstrumentationSpec-report.md §4).
// Pure and deterministic: Node builtins only, no host SDK, no clock/random, input never mutated, never throws on bad evidence.
// It reads only the covered byte slice [start,end) of each manifest-listed log (strict: a torn, invalid or changed row is a defect,
// never skipped as clean; the unread prefix is hashed in chunks, never held), binds every row to lane + root + exact-byte flow hash, and
// groups divergence attempts into review episodes. Identity keys are JSON tuples, never delimiter-joined strings.
// It cannot authorize G2/G3, mint an elapsed receipt or prove capture completeness: `coverage` is a TRUSTED distilled receipt
// (result.coverageBasis says so), and elapsed comes only from independent receipts equal to the preregistered window, never from row timestamps.
// Status precedence NOT_CLEAN > INCOMPLETE > UNDECIDABLE > ELIGIBLE_FOR_OWNER_DECISION orders the status only; every defect,
// violation, diagnostic and episode is still reported. Trusted-input boundary: containment, the regular-file check and the open are
// separate steps, so the evidence tree is assumed quiescent while this runs. Seam and expectations: test/scripts/shadow-analyzer*.ts.
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

const STOP = "stop at a non-terminal step";
const FLIGHT = "fact-producing call in flight";
const ACT = /^act of step ".+" out of turn$/;
const EVENTS = ["start", "reentry", "facts", "reject", "step", "block", "stuck", "brake", "conflict", "divergence", "done", "discard"] as const;
type Ev = (typeof EVENTS)[number];
const KINDS: readonly string[] = ["session", "prompt", "stop", "end", "tool", "result", "fired", "override", "verdict", "flow"];
/** Same-flow/hash progress rows that close an open episode (a different flow's, another writer's, reject and conflict rows never do). */
const CLOSERS: readonly string[] = ["start", "reentry", "facts", "step", "done", "discard"];
/** Non-flow rows of a writer that end its turn context: they clear the writer's pending stop batch. */
const BOUNDARY: readonly string[] = ["prompt", "tool", "result", "end"];
const DECISIONS: readonly string[] = ["RIGHT", "WRONG", "UNDECIDABLE"];
const MAX_CANDIDATE = 1024 * 1024;
const CHUNK = 64 * 1024;

type Row = Record<string, unknown>;
export interface Loc { member: string; line: number; byteStart: number; byteEnd: number; rowSha256: string; snapshotSha256: string }
export interface Defect { code: string; lane?: string; member?: string; detail?: string }
interface Context { kind: "tool" | "stop"; status: "mapped" | "missing" | "ambiguous"; row: Loc | null }
export interface Attempt {
 id: string; lane: string; writer: string | null; call: string | null; flow: string; hash: string; step: string | null; reason: string;
 undecidable: string | null; locator: Loc; context: Context;
}
export interface Episode { id: string; lane: string; writer: string | null; flow: string; hash: string; step: string | null; reason: string; attempts: string[] }
/** `flow` names the one enrolled shadow flow bearing the row's bytes; when several keys share identical bytes it is null and `flows` lists them all. */
export interface Violation { rule: "delivered" | "block" | "stuck" | "brake" | "fired"; lane: string; flow: string | null; flows?: string[]; hash: string; locator: Loc }
export interface ConflictDiagnostic {
 rule: "conflict"; lane: string; flow: string; hash: string; call: string | null; blockedBy: string | null;
 attribution: "joined" | "unresolved"; blocker: Loc | null; locator: Loc;
}
export interface UnknownWriterDiagnostic { rule: "unknown-writer"; lane: string; flow: string; hash: string; event: string; locator: Loc }
export type Diagnostic = ConflictDiagnostic | UnknownWriterDiagnostic;
export interface PausedActive { lane: string; flow: string; hash: string; writer: string | null; reason: string; locator: Loc }
type FlowState = "shadow" | "active" | "unverified";
export interface FlowSummary {
 lane: string; host: string; profile: string; project: string; root: string; flow: string; hash: string; state: FlowState;
 rows: Record<Ev, number>; startSessions: number; attempts: number; episodes: number; pausedActive: number;
 byReason: Record<string, { attempts: number; episodes: number }>;
}
type Met = "met" | "unmet";
export interface ShadowAnalysis {
 status: "NOT_CLEAN" | "INCOMPLETE" | "UNDECIDABLE" | "ELIGIBLE_FOR_OWNER_DECISION";
 coverageBasis: "trusted-distilled-receipt";
 prerequisites: { admission: Met; capture: Met; elapsed: Met; exposure: Met; review: Met };
 defects: Defect[];
 flows: FlowSummary[];
 attempts: Attempt[];
 episodes: Episode[];
 violations: Violation[];
 diagnostics: Diagnostic[];
 pausedActive: PausedActive[];
 excluded: { foreignRoot: number; unenrolledFlow: number };
 unknownReasons: string[];
}

const sha = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const isRec = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0); // code-unit order, never localeCompare
const met = (b: boolean): Met => (b ? "met" : "unmet");
/** First entry plus a count: a join only needs "none", "exactly one" or "ambiguous", so duplicates are never copied. */
interface Seen<T> { first: T; n: number }
const note = <T>(m: Map<string, Seen<T>>, key: string, v: T): void => {
 const s = m.get(key);
 if (s === undefined) m.set(key, { first: v, n: 1 });
 else s.n++;
};

interface PreFlow { flow: string; member: string; sha256: string }
interface PreLane { id: string; host: string; profile: string; project: string; root: string }
interface Plan {
 flows: PreFlow[]; lanes: PreLane[];
 t0: number | undefined; t1: number | undefined; minMs: number | undefined;
 minStarts: number | undefined; minSessions: number | undefined; minAdmitted: number | undefined;
 invalid: string[]; // thresholds that are missing or not valid numbers: reported, never coerced
}
/** A pinned candidate: `hash` is the preregistered exact-byte SHA-256; `state` is read from those verified bytes only ("unverified" when they are not). */
interface Cand { flow: string; hash: string; state: FlowState }
interface Sum {
 lane: PreLane; cand: Cand; rows: Record<Ev, number>; sessions: Set<string>;
 attempts: number; episodes: number; pausedActive: number; byReason: Map<string, { attempts: number; episodes: number }>;
}
interface Env {
 root: string; window: { t0: number; t1: number } | undefined;
 defects: Defect[]; attempts: Attempt[]; episodes: Episode[]; violations: Violation[]; diagnostics: Diagnostic[]; pausedActive: PausedActive[];
 excluded: { foreignRoot: number; unenrolledFlow: number }; unknown: Set<string>;
}
interface Parsed { row: Row; loc: Loc }

const add = (env: Env, code: string, extra: Omit<Defect, "code"> = {}): void => {
 env.defects.push({ code, ...extra });
};

function bare(code: string): ShadowAnalysis {
 return {
  status: "INCOMPLETE",
  coverageBasis: "trusted-distilled-receipt",
  prerequisites: { admission: "unmet", capture: "unmet", elapsed: "unmet", exposure: "unmet", review: "unmet" },
  defects: [{ code }],
  flows: [], attempts: [], episodes: [], violations: [], diagnostics: [], pausedActive: [],
  excluded: { foreignRoot: 0, unenrolledFlow: 0 },
  unknownReasons: [],
 };
}

export function analyzeShadowWindow(input: unknown): ShadowAnalysis {
 try {
  return analyze(input);
 } catch {
  return bare("analyzer-error"); // an analyzer fault is evidence-incomplete, never a thrown error and never clean
 }
}

function parsePlan(p: Row): Plan | undefined {
 if (!Array.isArray(p.flows) || !Array.isArray(p.lanes)) return undefined;
 const flows: PreFlow[] = [];
 for (const e of p.flows as unknown[]) {
  if (!isRec(e) || typeof e.flow !== "string" || typeof e.member !== "string" || typeof e.sha256 !== "string") return undefined;
  flows.push({ flow: e.flow, member: e.member, sha256: e.sha256 });
 }
 const lanes: PreLane[] = [];
 for (const e of p.lanes as unknown[]) {
  if (!isRec(e) || typeof e.id !== "string" || typeof e.host !== "string" || typeof e.profile !== "string" || typeof e.project !== "string" || typeof e.root !== "string") return undefined;
  lanes.push({ id: e.id, host: e.host, profile: e.profile, project: e.project, root: e.root });
 }
 if (new Set(flows.map((f) => f.flow)).size !== flows.length || new Set(lanes.map((l) => l.id)).size !== lanes.length) return undefined;
 flows.sort((a, b) => cmp(a.flow, b.flow));
 lanes.sort((a, b) => cmp(a.id, b.id));
 const win = isRec(p.window) ? p.window : {};
 const exp = isRec(p.exposure) ? p.exposure : {};
 const cohort = isRec(p.cohort) ? p.cohort : {};
 const invalid: string[] = [];
 const ok = (name: string, v: unknown, valid: (n: number) => boolean): number | undefined => {
  if (typeof v === "number" && valid(v)) return v;
  invalid.push(name);
  return undefined;
 };
 const count = (n: number): boolean => Number.isInteger(n) && n >= 0; // false for NaN and Infinity
 return {
  flows, lanes, t0: num(win.t0), t1: num(win.t1),
  minMs: ok("window.minMs", win.minMs, (n) => Number.isFinite(n) && n > 0),
  minStarts: ok("exposure.minStarts", exp.minStarts, count),
  minSessions: ok("exposure.minSessions", exp.minSessions, count),
  minAdmitted: ok("cohort.minAdmitted", cohort.minAdmitted, (n) => Number.isInteger(n) && n >= 1),
  invalid,
 };
}

/** `member` resolved under `root`, or undefined when it is absolute, escapes the root lexically, or leaves it through a link. */
function inside(root: string, member: string): string | undefined {
 if (member === "" || isAbsolute(member)) return undefined;
 const base = resolve(root);
 const full = resolve(base, member);
 const out = (rel: string): boolean => rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
 if (out(relative(base, full))) return undefined;
 try {
  return out(relative(realpathSync(base), realpathSync(full))) ? undefined : full;
 } catch {
  return full; // not resolvable (missing): the caller's lstat reports it
 }
}

type ReadCode = "missing-log" | "not-regular-file" | "snapshot-shrunk" | "unreadable-log";
const codeOf = (e: unknown): ReadCode => ((e as NodeJS.ErrnoException).code === "ENOENT" ? "missing-log" : "unreadable-log");

/** A whole regular, non-link candidate file (size-capped). */
function readWhole(path: string): { buf: Buffer } | { code: ReadCode } {
 let fd: number | undefined;
 try {
  if (!lstatSync(path).isFile()) return { code: "not-regular-file" };
  fd = openSync(path, "r");
  const size = fstatSync(fd).size;
  if (size > MAX_CANDIDATE) return { code: "unreadable-log" };
  const buf = Buffer.alloc(size);
  for (let got = 0; got < size;) {
   const r = readSync(fd, buf, got, size - got, got);
   if (r === 0) return { code: "snapshot-shrunk" };
   got += r;
  }
  return { buf };
 } catch (e) {
  return { code: codeOf(e) };
 } finally {
  if (fd !== undefined) closeSync(fd);
 }
}

interface LogRead { slice: Buffer; size: number; prefixSha: string; snapshotSha: string; lastPrefixByte: number | undefined; prefixLines: number }
/**
 * [0,end) of a regular, non-link log in one chunked pass: the prefix [0,start) and the snapshot [0,end) are hashed incrementally and only the
 * covered slice [start,end) is kept (ponytail: the slice is held whole, it is the analyzed window; stream rows if a window can be huge).
 */
function readLog(path: string, start: number, end: number): LogRead | { code: ReadCode } {
 let fd: number | undefined;
 try {
  if (!lstatSync(path).isFile()) return { code: "not-regular-file" };
  fd = openSync(path, "r");
  const size = fstatSync(fd).size;
  if (size < end) return { code: "snapshot-shrunk" };
  const prefix = createHash("sha256");
  const snapshot = createHash("sha256");
  const slice = Buffer.alloc(end - start);
  const chunk = Buffer.alloc(Math.min(CHUNK, end));
  let last: number | undefined;
  let lines = 0;
  for (let pos = 0; pos < end;) {
   const n = readSync(fd, chunk, 0, Math.min(chunk.length, end - pos), pos);
   if (n === 0) return { code: "snapshot-shrunk" };
   const pre = Math.max(0, Math.min(n, start - pos)); // bytes of this chunk before `start`
   snapshot.update(chunk.subarray(0, n));
   if (pre > 0) {
    prefix.update(chunk.subarray(0, pre));
    last = chunk[pre - 1];
    for (let i = 0; i < pre; i++) if (chunk[i] === 10) lines++;
   }
   if (pre < n) chunk.copy(slice, pos + pre - start, pre, n);
   pos += n;
  }
  return { slice, size, prefixSha: prefix.digest("hex"), snapshotSha: snapshot.digest("hex"), lastPrefixByte: last, prefixLines: lines };
 } catch (e) {
  return { code: codeOf(e) };
 } finally {
  if (fd !== undefined) closeSync(fd);
 }
}

/**
 * `state:` from the frontmatter only (BOM/CRLF are normalized for parsing, never for hashing); absent means active like the runtime parser.
 * A flow file declares `flow: 1`: state parsing alone does not make a flow, so bytes without it are rejected (full D1 validity stays external).
 */
function stateOf(buf: Buffer): "shadow" | "active" | undefined {
 const lines = buf.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
 if (lines[0]?.trim() !== "---") return undefined;
 const close = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
 if (close < 0) return undefined;
 let state: "shadow" | "active" = "active";
 let flow = false;
 const seen = new Set<string>();
 for (const line of lines.slice(1, close)) {
  if (line.trim() === "") continue;
  const colon = line.indexOf(":");
  if (colon <= 0) return undefined;
  const key = line.slice(0, colon).trim();
  const value = line.slice(colon + 1).trim();
  if (seen.has(key)) return undefined;
  seen.add(key);
  if (key === "flow") flow = value === "1";
  if (key === "state") {
   if (value !== "active" && value !== "shadow") return undefined;
   state = value;
  }
 }
 return flow ? state : undefined;
}

function loadCandidate(env: Env, f: PreFlow): Cand {
 const cand: Cand = { flow: f.flow, hash: f.sha256, state: "unverified" };
 const d = { member: f.member, detail: f.flow };
 const full = inside(env.root, f.member);
 const got = full === undefined ? undefined : readWhole(full);
 if (got === undefined || "code" in got) add(env, "candidate-unreadable", d);
 else if (sha(got.buf) !== f.sha256) add(env, "candidate-digest-mismatch", d);
 else {
  const state = stateOf(got.buf);
  if (state === undefined) add(env, "candidate-not-flow", d);
  else cand.state = state;
 }
 return cand;
}

function validRow(r: unknown): r is Row {
 if (!isRec(r) || typeof r.ts !== "number" || !Number.isFinite(r.ts) || typeof r.kind !== "string" || !KINDS.includes(r.kind)) return false;
 const opt = (v: unknown, t: "string" | "boolean"): boolean => v === undefined || typeof v === t;
 if (!opt(r.call, "string") || !opt(r.root, "string") || !opt(r.session, "string") || (r.truncated !== undefined && !isRec(r.truncated))) return false;
 switch (r.kind) {
  case "prompt": return typeof r.text === "string";
  case "stop": return typeof r.text === "string" && typeof r.sourceTruncated === "boolean";
  case "end": return typeof r.session === "string";
  case "tool": return typeof r.tool === "string" && opt(r.command, "string") && opt(r.path, "string") && (r.args === undefined || (Array.isArray(r.args) && r.args.every((a) => typeof a === "string")));
  case "result": return typeof r.tool === "string" && typeof r.text === "string" && typeof r.error === "boolean";
  case "fired": return typeof r.hash === "string" && typeof r.snippet === "string";
  case "verdict": return typeof r.identity === "string";
  case "flow": return typeof r.flow === "string" && typeof r.hash === "string" && EVENTS.includes(r.event as Ev) && opt(r.step, "string") && opt(r.reason, "string") && opt(r.delivered, "boolean") && opt(r.recap, "boolean") && (r.facts === undefined || isRec(r.facts));
  default: return true;
 }
}

/** The covered rows of one lane, in physical order; undefined when the slice cannot be trusted at all (structural defect). */
function readLane(env: Env, lane: PreLane, sl: Row): Parsed[] | undefined {
 const log = isRec(sl.log) ? sl.log : undefined;
 if (!log || typeof log.member !== "string") {
  add(env, "missing-log", { lane: lane.id });
  return undefined;
 }
 const member = log.member;
 const dm = { lane: lane.id, member };
 const { start, end } = log;
 if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || typeof log.prefixSha256 !== "string" || typeof log.snapshotSha256 !== "string") {
  add(env, "offset-invalid", dm);
  return undefined;
 }
 const full = inside(env.root, member);
 if (full === undefined) {
  add(env, "member-outside-root", dm);
  return undefined;
 }
 const got = readLog(full, start, end);
 if ("code" in got) {
  add(env, got.code, dm);
  return undefined;
 }
 const { slice, size } = got;
 let bad = false;
 if (got.prefixSha !== log.prefixSha256) { add(env, "prefix-changed", dm); bad = true; }
 if (got.snapshotSha !== log.snapshotSha256) { add(env, "snapshot-digest-mismatch", dm); bad = true; }
 if (start > 0 && got.lastPrefixByte !== 10) { add(env, "offset-not-row-aligned", { ...dm, detail: "start" }); bad = true; }
 if (bad) return undefined;
 let line = got.prefixLines + 1;
 const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
 const rows: Parsed[] = [];
 for (let pos = 0; pos < slice.length; line++) { // offsets in the slice; the log's byte offsets are start + pos
  const stop = slice.indexOf(10, pos);
  if (stop < 0) { // the covered slice ends inside a row: a write in progress (file ends here) or an end offset declared mid-row
   add(env, size === end ? "torn-row" : "offset-not-row-aligned", { ...dm, detail: `line ${line}` });
   break;
  }
  const bytes = slice.subarray(pos, stop);
  const loc: Loc = { member, line, byteStart: start + pos, byteEnd: start + stop, rowSha256: sha(bytes), snapshotSha256: log.snapshotSha256 };
  pos = stop + 1;
  let text: string | undefined;
  try {
   text = decoder.decode(bytes);
  } catch {
   add(env, "invalid-utf8", { ...dm, detail: `line ${line}` });
   continue;
  }
  let row: unknown;
  try {
   row = JSON.parse(text);
  } catch {
   row = undefined;
  }
  if (!validRow(row)) {
   add(env, "invalid-row", { ...dm, detail: `line ${line}` });
   continue;
  }
  // a broken or out-of-window stamp is surfaced as a defect; the row itself stays in the evidence
  if (env.window !== undefined && ((row.ts as number) < env.window.t0 || (row.ts as number) > env.window.t1)) add(env, "timestamp-invalid", { ...dm, detail: `line ${line}` });
  rows.push({ row, loc });
 }
 return rows;
}

/** Trusted distilled coverage receipt for one lane (NOT SI-2 verification); returns the enrolled writer set when one is declared. */
function coverage(env: Env, lane: PreLane, sl: Row, cands: Cand[]): Set<string> | undefined {
 const cov = isRec(sl.coverage) ? sl.coverage : undefined;
 const d = { lane: lane.id };
 if (!cov || !Array.isArray(cov.inventory)) add(env, "inventory-missing", d);
 else {
  const seen = new Map<string, Row[]>();
  for (const e of cov.inventory as unknown[]) {
   if (!isRec(e) || typeof e.flow !== "string") add(env, "inventory-mismatch", { ...d, detail: "malformed entry" });
   else {
    const list = seen.get(e.flow);
    if (list === undefined) seen.set(e.flow, [e]);
    else list.push(e);
   }
  }
  const enrolled = new Set(cands.map((c) => c.flow));
  for (const [flow, list] of [...seen].sort((a, b) => cmp(a[0], b[0]))) {
   if (list.length > 1) add(env, "inventory-duplicate", { ...d, detail: flow });
   if (!enrolled.has(flow)) add(env, "inventory-mismatch", { ...d, detail: flow });
  }
  for (const c of cands) {
   const list = seen.get(c.flow);
   // every entry of a duplicated flow is inspected: a conflicting one is a mismatch whichever comes first
   if (list === undefined || list.some((e) => e.hash !== c.hash || (c.state !== "unverified" && e.state !== c.state))) add(env, "inventory-mismatch", { ...d, detail: c.flow });
  }
 }
 const ws = cov !== undefined && Array.isArray(cov.writers) ? (cov.writers as unknown[]) : undefined;
 if (ws === undefined || ws.length === 0) add(env, "writer-missing", d);
 if (ws === undefined) return undefined;
 // validate before anything is ordered: a malformed entry is a defect and is never coerced to a string
 const good: { writer: string; terminal: boolean }[] = [];
 let notRecord = false;
 for (const w of ws) {
  if (!isRec(w)) notRecord = true;
  else if (typeof w.writer !== "string") add(env, "writer-missing", d);
  else good.push({ writer: w.writer, terminal: w.terminal === true });
 }
 if (notRecord) add(env, "writer-missing", d);
 good.sort((a, b) => cmp(a.writer, b.writer));
 const enrolled = new Set<string>();
 for (const w of good) {
  enrolled.add(w.writer);
  if (!w.terminal) add(env, "terminal-missing", { ...d, detail: w.writer });
 }
 return enrolled;
}

/** A pass-2 item: a pinned flow row (`cand`), a fired row of enrolled shadow bytes (`fired`, every key bearing them), or a stop/boundary row of the lane root. */
interface Item { row: Row; loc: Loc; writer: string | null; cand?: Cand; fired?: Cand[] }
/** A writer's open stop batch: its first stop row, whether that stop was clipped, how many stops, and whether a divergence already evaluated it. */
interface Batch { first: Loc; clipped: boolean; n: number; evaluated: boolean }

function analyzeLane(env: Env, lane: PreLane, sl: Row, cands: Cand[], sums: Map<string, Sum>): void {
 const enrolled = coverage(env, lane, sl, cands);
 const rows = readLane(env, lane, sl);
 if (rows === undefined) return;
 const byFlow = new Map(cands.map((c) => [c.flow, c] as const));
 // identical bytes may be enrolled under several flow keys, so a hash alone attributes to all of them (cands are in flow order)
 const shadowByHash = new Map<string, Cand[]>();
 for (const c of cands) {
  if (c.state !== "shadow") continue;
  const list = shadowByHash.get(c.hash);
  if (list === undefined) shadowByHash.set(c.hash, [c]);
  else list.push(c);
 }
 const sumOf = (c: Cand): Sum => sums.get(JSON.stringify([lane.id, c.flow])) as Sum;
 const at = (loc: Loc): Omit<Defect, "code"> => ({ lane: lane.id, member: loc.member, detail: `line ${loc.line}` });

 // pass 1: bind every row to lane + root + exact hash; index tool and block rows for the (writer, call) joins
 const items: Item[] = [];
 const tools = new Map<string, Seen<{ loc: Loc; clipped: boolean }>>();
 const blocks = new Map<string, Seen<Loc>>();
 const flagged = new Set<string>();
 for (const { row, loc } of rows) {
  const writer = typeof row.session === "string" ? row.session : null;
  const foreign = row.root !== undefined && row.root !== lane.root;
  if (row.kind === "flow") {
   if (foreign) { env.excluded.foreignRoot++; continue; }
   const cand = byFlow.get(row.flow as string);
   if (cand === undefined) { env.excluded.unenrolledFlow++; continue; }
   if (row.root === undefined) { add(env, "root-missing", at(loc)); continue; }
   if (row.hash !== cand.hash) { add(env, "unpinned-hash", at(loc)); continue; }
   if (writer !== null && enrolled !== undefined && !enrolled.has(writer) && !flagged.has(writer)) {
    flagged.add(writer);
    add(env, "unenrolled-writer", { lane: lane.id, detail: writer });
   }
   items.push({ row, loc, writer, cand });
   if (row.event === "block" && writer !== null && typeof row.call === "string") note(blocks, JSON.stringify([writer, row.call, cand.flow]), loc);
  } else if (row.kind === "fired") {
   const hit = shadowByHash.get(row.hash as string);
   if (hit !== undefined && foreign) env.excluded.foreignRoot++;
   else if (hit !== undefined) items.push({ row, loc, writer, fired: hit });
  } else if (row.root === lane.root && (row.kind === "stop" || BOUNDARY.includes(row.kind as string))) {
   // any clipped field makes a tool row an untrustworthy join context: the reviewer cannot see what was cut
   if (row.kind === "tool" && writer !== null && typeof row.call === "string") note(tools, JSON.stringify([writer, row.call]), { loc, clipped: isRec(row.truncated) && Object.keys(row.truncated).length > 0 });
   items.push({ row, loc, writer });
  }
 }

 // pass 2: physical order. Stop context is per writer in batches: a stop row opens a batch unless the open one is still unevaluated
 // (then it joins it); a writer-attributed stop divergence from any verified pinned flow evaluates it; the next stop row closes an evaluated
 // one, and any prompt/tool/result/end row of the same writer clears it. Writerless rows belong to no batch.
 const batches = new Map<string, Batch>();
 const open = new Map<string, Map<string, Map<string, Episode>>>(); // writer -> [flow, hash] -> [step, reason] -> episode
 const stopContext = (writer: string): { context: Context; clipped: boolean } => {
  const b = batches.get(writer);
  if (b === undefined) return { context: { kind: "stop", status: "missing", row: null }, clipped: false };
  b.evaluated = true;
  return b.n === 1 ? { context: { kind: "stop", status: "mapped", row: b.first }, clipped: b.clipped } : { context: { kind: "stop", status: "ambiguous", row: null }, clipped: false };
 };
 const reasonCount = (sum: Sum, reason: string): { attempts: number; episodes: number } => {
  let r = sum.byReason.get(reason);
  if (r === undefined) sum.byReason.set(reason, (r = { attempts: 0, episodes: 0 }));
  return r;
 };
 const newEpisode = (sum: Sum, writer: string | null, step: string | null, reason: string): Episode => {
  const ep: Episode = { id: "", lane: lane.id, writer, flow: sum.cand.flow, hash: sum.cand.hash, step, reason, attempts: [] };
  env.episodes.push(ep);
  sum.episodes++;
  reasonCount(sum, reason).episodes++;
  return ep;
 };
 for (const { row, loc, writer, cand, fired } of items) {
  if (fired !== undefined) {
   const one = fired.length === 1 ? fired[0] : undefined; // several keys bearing these bytes: hash-level, never an arbitrary key
   env.violations.push(one !== undefined
    ? { rule: "fired", lane: lane.id, flow: one.flow, hash: one.hash, locator: loc }
    : { rule: "fired", lane: lane.id, flow: null, flows: fired.map((c) => c.flow), hash: row.hash as string, locator: loc });
   continue;
  }
  if (cand === undefined) {
   if (writer !== null) {
    if (row.kind === "stop") {
     const b = batches.get(writer);
     if (b === undefined || b.evaluated) batches.set(writer, { first: loc, clipped: row.sourceTruncated === true, n: 1, evaluated: false });
     else b.n++;
    } else batches.delete(writer);
   }
   continue;
  }
  const base = { lane: lane.id, flow: cand.flow, hash: cand.hash, locator: loc };
  const sum = sumOf(cand);
  const ev = row.event as Ev;
  sum.rows[ev]++;
  if (ev === "start" && writer !== null) sum.sessions.add(writer);
  if (cand.state === "unverified") continue; // unverified bytes carry no state: not paused-active, not shadow, and never evaluate a batch
  const reason = typeof row.reason === "string" ? row.reason : "";
  const fk = JSON.stringify([cand.flow, cand.hash]);
  if (cand.state === "active") { // paused-active bytes: never a shadow attempt, but its stop divergence still evaluates the writer's batch
   if (ev === "divergence") {
    sum.pausedActive++;
    env.pausedActive.push({ lane: lane.id, flow: cand.flow, hash: cand.hash, writer, reason, locator: loc });
    if (reason === STOP && writer !== null) stopContext(writer);
   }
   continue;
  }
  if (ev === "block" || ev === "stuck" || ev === "brake") env.violations.push({ rule: ev, ...base });
  if (row.delivered === true) env.violations.push({ rule: "delivered", ...base });
  const trunc = isRec(row.truncated) ? row.truncated : {};
  const call = typeof row.call === "string" ? row.call : null;
  if (CLOSERS.includes(ev)) {
   // a writerless closer cannot be attributed to any writer's episode group: it closes nothing and is reported
   if (writer === null) env.diagnostics.push({ rule: "unknown-writer", lane: lane.id, flow: cand.flow, hash: cand.hash, event: ev, locator: loc });
   else open.get(writer)?.delete(fk);
  } else if (ev === "conflict") {
   // F1: a shadow conflict is a diagnostic of ANOTHER flow's enforcement, never shadow delivery; unjoinable attribution stays unresolved
   const m = !Object.hasOwn(trunc, "reason") && typeof row.reason === "string" ? /^blocked by (.+)$/.exec(row.reason) : null;
   const blockedBy = m?.[1] ?? null;
   const hit = blockedBy !== null && writer !== null && call !== null ? blocks.get(JSON.stringify([writer, call, blockedBy])) : undefined;
   const blocker = hit?.n === 1 ? hit.first : null;
   env.diagnostics.push({ rule: "conflict", lane: lane.id, flow: cand.flow, hash: cand.hash, call, blockedBy, attribution: blocker === null ? "unresolved" : "joined", blocker, locator: loc });
  } else if (ev === "divergence") {
   const known = reason === STOP || reason === FLIGHT || ACT.test(reason);
   const reasonTrunc = Object.hasOwn(trunc, "reason");
   let context: Context;
   let clipped = false;
   if (reason === STOP) {
    if (writer === null) context = { kind: "stop", status: "missing", row: null };
    else ({ context, clipped } = stopContext(writer));
   } else {
    const hit = writer !== null && call !== null ? tools.get(JSON.stringify([writer, call])) : undefined;
    context = { kind: "tool", status: hit === undefined ? "missing" : hit.n === 1 ? "mapped" : "ambiguous", row: hit?.n === 1 ? hit.first.loc : null };
    clipped = hit?.n === 1 && hit.first.clipped;
   }
   if (reason !== "" && !reasonTrunc && !known) env.unknown.add(reason);
   const undecidable = writer === null ? "writerless"
    : reason === "" ? "reason-missing"
     : reasonTrunc ? "reason-truncated"
      : Object.hasOwn(trunc, "call") || Object.hasOwn(trunc, "session") ? "identity-truncated"
       : !known ? "unknown-reason"
        : context.status !== "mapped" ? `context-${context.status}`
         : clipped ? "context-truncated"
          : null;
   // ids bind lane + member + position + exact row bytes + covered snapshot digest (never the evidence directory)
   const id = sha(JSON.stringify([lane.id, loc.member, loc.byteStart, loc.byteEnd, loc.rowSha256, loc.snapshotSha256]));
   const step = typeof row.step === "string" ? row.step : null;
   let ep: Episode;
   if (writer === null || reasonTrunc) ep = newEpisode(sum, writer, step, reason); // singleton: null is never a correlation key
   else {
    let flows = open.get(writer);
    if (flows === undefined) open.set(writer, (flows = new Map()));
    let groups = flows.get(fk);
    if (groups === undefined) flows.set(fk, (groups = new Map()));
    const gk = JSON.stringify([step, reason]);
    let g = groups.get(gk);
    if (g === undefined) groups.set(gk, (g = newEpisode(sum, writer, step, reason)));
    ep = g;
   }
   ep.attempts.push(id);
   sum.attempts++;
   reasonCount(sum, reason).attempts++;
   env.attempts.push({ id, lane: lane.id, writer, call, flow: cand.flow, hash: cand.hash, step, reason, undecidable, locator: loc, context });
  }
 }
}

function analyze(input: unknown): ShadowAnalysis {
 const inp: Row = isRec(input) ? input : {};
 const root = typeof inp.evidenceRoot === "string" ? inp.evidenceRoot : undefined;
 const pre = isRec(inp.prereg) ? inp.prereg : undefined;
 const snap = isRec(inp.snapshot) ? inp.snapshot : undefined;
 if (root === undefined || pre === undefined || snap === undefined) return bare("prereg-invalid");
 if (pre.schema !== 1 || snap.schema !== 1) return bare("unknown-schema");
 const plan = parsePlan(pre);
 if (plan === undefined) return bare("prereg-invalid");
 const env: Env = {
  root,
  window: plan.t0 !== undefined && plan.t1 !== undefined && plan.t0 < plan.t1 ? { t0: plan.t0, t1: plan.t1 } : undefined,
  defects: [], attempts: [], episodes: [], violations: [], diagnostics: [], pausedActive: [],
  excluded: { foreignRoot: 0, unenrolledFlow: 0 }, unknown: new Set(),
 };
 if (env.window === undefined) add(env, "window-invalid");
 for (const field of plan.invalid) add(env, "prereg-invalid", { detail: field });
 const cands = plan.flows.map((f) => loadCandidate(env, f));

 // lanes: exactly the declared ones. A lane id listed twice is ambiguous (which log is the lane's?): neither is analyzed and the result
 // never depends on manifest order (ponytail: aggregate both logs if a violation hidden by a duplicate must still surface as NOT_CLEAN)
 const declared = new Set(plan.lanes.map((l) => l.id));
 const rawLanes: unknown[] = Array.isArray(snap.lanes) ? snap.lanes : [];
 if (!Array.isArray(snap.lanes)) add(env, "snapshot-invalid");
 const recs = rawLanes.filter(isRec).filter((l) => typeof l.id === "string");
 if (recs.length !== rawLanes.length) add(env, "snapshot-invalid");
 const groups = new Map<string, Row[]>();
 for (const l of recs) {
  const id = l.id as string;
  const g = groups.get(id);
  if (g === undefined) groups.set(id, [l]);
  else g.push(l);
 }
 const byId = new Map<string, Row>();
 for (const id of [...groups.keys()].sort(cmp)) {
  const g = groups.get(id) as Row[];
  if (!declared.has(id)) add(env, "lane-undeclared", { lane: id });
  else if (g.length > 1) add(env, "lane-duplicate", { lane: id });
  else byId.set(id, g[0] as Row);
 }
 for (const l of plan.lanes) if (!groups.has(l.id)) add(env, "lane-missing", { lane: l.id });

 const sums = new Map<string, Sum>();
 for (const lane of plan.lanes) {
  for (const cand of cands) {
   sums.set(JSON.stringify([lane.id, cand.flow]), {
    lane, cand, rows: Object.fromEntries(EVENTS.map((e) => [e, 0])) as Record<Ev, number>, sessions: new Set(),
    attempts: 0, episodes: 0, pausedActive: 0, byReason: new Map(),
   });
  }
  const sl = byId.get(lane.id);
  if (sl !== undefined) analyzeLane(env, lane, sl, cands, sums);
 }
 for (const ep of env.episodes) ep.id = sha(JSON.stringify(["episode", ...ep.attempts]));

 // prerequisites known before review; capture is "no evidence defect of any kind" (review defects are added below and excluded)
 const { minMs, minStarts, minSessions, minAdmitted } = plan;
 const summaries = [...sums.values()];
 const shadow = summaries.filter((s) => s.cand.state === "shadow");
 const admission = minAdmitted !== undefined && cands.filter((c) => c.state === "shadow").length >= minAdmitted;
 // a zero floor never authorizes a vacuous week: every counted shadow flow needs at least one start and one session whatever the floors say
 const exposure = minStarts !== undefined && minSessions !== undefined && shadow.length > 0
  && shadow.every((s) => s.rows.start >= Math.max(1, minStarts) && s.sessions.size >= Math.max(1, minSessions));
 // elapsed: both independent receipts must equal the preregistered endpoints (a shifted or longer week is another week); env.window
 // guarantees t0 < t1, so the duration is positive, and it must still reach the preregistered minimum
 const rc = isRec(snap.receipts) ? snap.receipts : {};
 const win = env.window;
 const elapsed = win !== undefined && minMs !== undefined && num(rc.t0) === win.t0 && num(rc.t1) === win.t1 && win.t1 - win.t0 >= minMs;
 const capture = env.defects.length === 0;

 // reviews: complete coverage of an episode's attempts by one decision; conflicting, unknown or partial reviews never clear anything
 const reviews: unknown[] = inp.reviews === undefined ? [] : Array.isArray(inp.reviews) ? inp.reviews : [];
 if (inp.reviews !== undefined && !Array.isArray(inp.reviews)) add(env, "review-invalid");
 const episodes = new Map(env.episodes.map((e) => [e.id, e] as const));
 const given = new Map<string, { decision: string; covered: Set<string>; conflict: boolean }>();
 for (const r of reviews) {
  if (!isRec(r) || typeof r.episode !== "string" || typeof r.decision !== "string" || !DECISIONS.includes(r.decision) || !Array.isArray(r.attempts) || !r.attempts.every((a) => typeof a === "string")) {
   add(env, "review-invalid");
   continue;
  }
  const ep = episodes.get(r.episode);
  if (ep === undefined) {
   add(env, "review-unknown-episode", { detail: r.episode });
   continue;
  }
  const attempts = r.attempts as string[];
  for (const a of attempts) if (!ep.attempts.includes(a)) add(env, "review-unknown-attempt", { detail: a });
  const g = given.get(ep.id);
  if (g === undefined) given.set(ep.id, { decision: r.decision, covered: new Set(attempts), conflict: false });
  else {
   if (g.decision !== r.decision && !g.conflict) {
    g.conflict = true;
    add(env, "review-conflict", { detail: ep.id });
   }
   for (const a of attempts) g.covered.add(a);
  }
 }
 const undecidable = new Set(env.attempts.filter((a) => a.undecidable !== null).map((a) => a.id));
 let wrong = 0;
 let cleared = 0;
 for (const ep of env.episodes) {
  const g = given.get(ep.id);
  const full = g !== undefined && !g.conflict && ep.attempts.every((a) => g.covered.has(a));
  if (full && g.decision === "WRONG") wrong++;
  else if (full && g.decision === "RIGHT" && !ep.attempts.some((a) => undecidable.has(a))) cleared++;
 }
 const review = cleared === env.episodes.length && wrong === 0 && !env.diagnostics.some((d) => d.rule === "conflict" && d.attribution === "unresolved");

 const status: ShadowAnalysis["status"] = env.violations.length > 0 || wrong > 0 ? "NOT_CLEAN"
  : env.defects.length > 0 || !admission || !capture || !elapsed || !exposure ? "INCOMPLETE"
   : !review ? "UNDECIDABLE"
    : "ELIGIBLE_FOR_OWNER_DECISION";
 // the identity tuple is compared field by field in code-unit order: no delimiter, so no two tuples can alias
 const byTuple = (a: FlowSummary, b: FlowSummary): number =>
  cmp(a.host, b.host) || cmp(a.profile, b.profile) || cmp(a.project, b.project) || cmp(a.root, b.root) || cmp(a.flow, b.flow) || cmp(a.hash, b.hash);
 const flows: FlowSummary[] = summaries.map((s) => ({
  lane: s.lane.id, host: s.lane.host, profile: s.lane.profile, project: s.lane.project, root: s.lane.root, flow: s.cand.flow, hash: s.cand.hash, state: s.cand.state,
  rows: { ...s.rows }, startSessions: s.sessions.size, attempts: s.attempts, episodes: s.episodes, pausedActive: s.pausedActive,
  byReason: Object.fromEntries([...s.byReason].sort((a, b) => cmp(a[0], b[0]))),
 })).sort(byTuple);
 return {
  status,
  coverageBasis: "trusted-distilled-receipt",
  prerequisites: { admission: met(admission), capture: met(capture), elapsed: met(elapsed), exposure: met(exposure), review: met(review) },
  defects: env.defects,
  flows,
  attempts: env.attempts,
  episodes: env.episodes,
  violations: env.violations,
  diagnostics: env.diagnostics,
  pausedActive: env.pausedActive,
  excluded: env.excluded,
  unknownReasons: [...env.unknown].sort(cmp),
 };
}
