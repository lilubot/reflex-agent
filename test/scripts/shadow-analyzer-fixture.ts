// Shared vocabulary for the SI-1 offline shadow-window analyzer tests (max/ShadowInstrumentationSpec-report.md §4, the corrected F1 conflict rule, F3
// labels, the reviewer ruling, and the SPEC and QUALITY reviews of f6a8e3f3). Static author output: NOTHING here was executed; Main alone runs RED/GREEN.
//
// LAYOUT (test/scripts/, every file under 1000 lines; the test files import this helper, bun:test and node builtins only):
//   shadow-analyzer.episodes.test.ts     seam, clean baseline, attempts vs episodes, closers
//   shadow-analyzer.binding.test.ts      lane / root / hash binding, state from bytes, unverified candidates, summaries
//   shadow-analyzer.violations.test.ts   F1 conflict diagnostics, shadow violations, reasons, hash-level attribution
//   shadow-analyzer.joins.test.ts        (writer, call) and stop-batch joins, writer boundaries, context truncation
//   shadow-analyzer.review.test.ts       locators (UTF-8, CRLF), reviews, snapshot-bound ids
//   shadow-analyzer.evidence.test.ts     torn / changed / missing evidence, precedence, hostile input, duplicates, resources
//   shadow-analyzer.window.test.ts       exposure, elapsed, preregistered thresholds
//
// RED PROTOCOL: `bun test test/scripts/shadow-analyzer` from up-audit. The analyzer exists, so the import below is static and tsc follows it (the files
//   sit in the typechecked `test` tree). The historical interface-absence RED (141/141 failing at an export guard while the analyzer was absent) earned no
//   behavioral credit and is recorded only in ShadowAnalyzerRed-report.md. There is no placeholder, stub or null analyzer anywhere. Behavioral
//   discrimination beyond RED/GREEN is shown by MUTANTS: Main runs throwaway mutant copies (never staged) of the analyzer, one per reviewed defect, and each
//   must fail the tests named for it in ShadowAnalyzerRed-report.md (statically derived, not observed).
//
// SEAM: scripts/shadow-analyzer.ts exports analyzeShadowWindow(input): result   (sync, pure, stdlib only, NEVER throws on bad evidence,
//   no clock/random, input is not mutated, reads only regular files under input.evidenceRoot). Changing a name means changing the tests.
//
//   input.prereg   { schema: 1, flows: [{ flow: "pack/<id>", member, sha256 }],            candidate bytes, exact-byte digest
//                    lanes: [{ id, host, profile, project, root }],                         declared lanes
//                    window: { t0, t1, minMs }, exposure: { minStarts, minSessions },        per shadow flow; frozen by the owner
//                    cohort: { minAdmitted } }                                              verified explicit-shadow flows needed
//   input.snapshot { schema: 1, receipts: { t0, t1 },                                       independent receipts (number | null)
//                    lanes: [{ id, log: { member, start, end, prefixSha256, snapshotSha256 },   rows are [start,end) of the member;
//                              coverage: { inventory: [{ flow, hash, state }] | null,           prefixSha256 = sha256(bytes[0,start)),
//                                          writers: [{ writer, terminal }] } }] }               snapshotSha256 = sha256(bytes[0,end))
//                    `coverage` is a TRUSTED, DISTILLED receipt: it is accepted as input and is NOT SI-2 verification. A "met" capture
//                    prerequisite is conditional on it, and every result says so (`coverageBasis`). No runtime field is added.
//   input.reviews  [{ episode, decision: "RIGHT" | "WRONG" | "UNDECIDABLE", attempts: [attemptId] }]
//
//   result = { status: "NOT_CLEAN" | "INCOMPLETE" | "UNDECIDABLE" | "ELIGIBLE_FOR_OWNER_DECISION",
//              coverageBasis: "trusted-distilled-receipt",
//              prerequisites: { admission, capture, elapsed, exposure, review }  each "met" | "unmet",
//              defects:    [{ code, lane?, member?, detail? }],                  evidence defects (stable `code`s asserted below)
//              flows:      [{ lane, host, profile, project, root, flow, hash, state: "shadow" | "active" | "unverified",   one per lane x enrolled
//                             rows: Record<FlowLogEvent, number>, startSessions, attempts, episodes,          candidate, zero-filled,
//                             pausedActive, byReason: { [reason]: { attempts, episodes } } }],               sorted by code-unit order of
//                                                                                     [host, profile, project, root, flow, hash]
//              attempts:   [{ id, lane, writer|null, call|null, flow, hash, step|null, reason,
//                             locator: { member, line, byteStart, byteEnd, rowSha256, snapshotSha256 },    byteEnd EXCLUDES "\n"
//                             context: { kind: "tool" | "stop", status: "mapped" | "missing" | "ambiguous", row: locator|null } }],
//              episodes:   [{ id, lane, writer|null, flow, hash, step|null, reason, attempts: [attemptId] }],
//              violations: [{ rule: "delivered" | "block" | "stuck" | "brake" | "fired", lane, flow?: string|null, flows?: [flowKey], hash?, locator }],   one per (row, rule)
//              diagnostics:[{ rule: "conflict", lane, flow, hash, call|null, blockedBy|null, attribution: "joined" | "unresolved",
//                             blocker: locator|null, locator }  |  { rule: "unknown-writer", lane, flow, hash, event, locator }],
//              pausedActive:[{ lane, flow, hash, writer|null, reason, locator }],   divergence rows under an ACTIVE-bytes hash
//              excluded:   { foreignRoot, unenrolledFlow },   counted, never attributed; no effect on status
//              unknownReasons: [string] }                      sorted, unique
//
//   Notes
//   - startSessions = distinct writers with >=1 `start` row INSIDE [start,end); `rows` counts only rows attributed to the lane. Rows of foreign
//     roots / unenrolled flow keys are only counted in `excluded`.
//   - WRITERLESS: a pinned divergence with no `session` is an attempt with writer null. It is UNDECIDABLE and its own singleton episode; writer
//     null is never a correlation key, so writerless attempts never group with each other or join a writer's episode.
//   - STOP CONTEXT is per writer, in physical order, as batches. A stop row opens a batch when none is open or the open batch has already been
//     evaluated; further stop rows with no evaluated divergence in between extend the open batch. A `stop at a non-terminal step` divergence
//     of that writer (any pinned flow, shadow or paused-active) evaluates the open batch, and every further such divergence reuses it until the
//     writer's next stop row closes it. Batch of 1 stop => "mapped" (row = that stop); >1 stops => "ambiguous"; no stop => "missing"; the
//     last two carry row null. Other writers' rows never close or extend a batch. Ambiguity does not leak into the next batch.
//   - IDS: attempt id = f(lane, member, position, exact row bytes, covered snapshot digest); an episode id derives from its attempt ids. Not
//     bound: the evidence directory path, bytes at or beyond `end`. Ids never repeat across lanes even when the bytes are identical.
//   - Status precedence NOT_CLEAN > INCOMPLETE > UNDECIDABLE > ELIGIBLE orders the status only; every independent defect, violation,
//     diagnostic and episode is still reported.
//   - SPEC REVIEW OF f6a8e3f3 (behavioral RED against that revision, except the tests titled `guard`, which already pass and stop over-correction):
//     * ELAPSED: receipts.t0 and receipts.t1 must EQUAL the preregistered window.t0/t1 (a shifted week of the same length is rejected) and the
//       duration must still reach window.minMs.
//     * STOP BOUNDARIES: a same-writer prompt, tool, result or end row (same lane root) clears that writer's stop batch, evaluated or not; another
//       writer's row never does.
//     * CONTEXT TRUNCATION: a joined stop row with sourceTruncated:true, or a joined tool row whose `truncated` carries command, path, text, call or
//       session, makes the attempt UNDECIDABLE (status UNDECIDABLE, no evidence defect, never clearable by a RIGHT review). Truncation on a row that is
//       not the joined context is irrelevant.
//     * UNVERIFIED CANDIDATES (digest mismatch, unreadable, not a flow file) have state "unverified", never "active" or "shadow"; their divergences are
//       not pausedActive, not attempts, and never evaluate a writer's stop batch.
//     * WRITERLESS CLOSERS: a pinned shadow start/reentry/facts/step/done/discard row with no `session` closes no writer's episode group; it is
//       reported as a diagnostic { rule: "unknown-writer", lane, flow, hash, event, locator } (informational: no status or review effect is pinned).
//     * VERIFIED FLOW: pinned bytes are a verified flow only with frontmatter `flow: 1` (other keys, e.g. `start:`, are NOT required: no full D1 validity);
//       otherwise state "unverified" and defect `candidate-not-flow`.
//     * COUNT FLOORS: exposure.minStarts and exposure.minSessions must be non-negative finite integers and cohort.minAdmitted a positive finite integer;
//       anything else is invalid input (defect `prereg-invalid`, status INCOMPLETE, never ELIGIBLE). A zero exposure floor is valid, but a week with a
//       shadow flow that has no `start` row is vacuous: exposure stays unmet whatever the floors.
//     * ELAPSED needs receipts equal to the preregistered window.t0/t1, a positive duration (t1 - t0 > 0) that reaches window.minMs, and window.minMs
//       itself a positive finite number (else `prereg-invalid`).
//   - QUALITY REVIEW OF f6a8e3f3 (identity keys, hostile input, resources):
//     * IDENTITY KEYS never concatenate fields with a delimiter: NUL-bearing writers, calls, lane ids and flow keys must not alias (tool joins, conflict
//       blocker joins, lane x flow summaries).
//     * HOSTILE COVERAGE: a malformed writer entry (a value whose string coercion throws) is a per-entry `writer-missing` defect; analysis continues and no
//       finding already collected is replaced by `analyzer-error`.
//     * DUPLICATES are ambiguous, never resolved by enumeration order: duplicate snapshot lanes and duplicate inventory entries give an order-independent
//       result (`lane-duplicate` / `inventory-duplicate` stay reported; every conflicting inventory entry is inspected).
//     * HASH-LEVEL ATTRIBUTION: when two enrolled shadow flow keys carry identical bytes, a `fired` row of that hash is ONE violation whose `flow` is
//       absent/null and whose `flows` lists every matching flow key in code-unit order; a hash that belongs to one shadow flow still names it.
//     * RESOURCES: reading a log never allocates the unread prefix in one buffer (canary: allocator sizes while a ~3 MiB baseline is analyzed). Quadratic
//       copying of repeated keys has no deterministic behavioral oracle; only its correctness consequence (many duplicates stay one ambiguous join) is pinned.
//     * TRUSTED-INPUT BOUNDARY: containment (lexical + realpath), the regular-file check and the open are separate steps, so the offline seam assumes the
//       evidence tree is quiescent while it runs. Concurrent replacement of an ancestor by a link is neither prevented nor tested; `member-outside-root` is
//       not race-proof containment.
//     * LOCATORS are byte offsets over the raw log (multibyte UTF-8, CRLF row endings: the CR stays inside the row and inside its digest).

import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeShadowWindow } from "../../scripts/shadow-analyzer";

export type Analyze = (input: Input) => Result;
/** The analyzer under test. The annotation is the compile-time seam check: the module's real return type must stay assignable to `Result`. */
export const analyzer = (): Analyze => analyzeShadowWindow;

// ---------------------------------------------------------------- fixture vocabulary
export const sha = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
export const MIN = 60_000;
export const WEEK = 7 * 24 * 60 * MIN;
export const T0 = 1_700_000_000_000;
export const T1 = T0 + WEEK;
export const at = (n: number): number => T0 + n * MIN;

export const STOP = "stop at a non-terminal step";
export const FLIGHT = "fact-producing call in flight";
export const act = (step: string): string => `act of step "${step}" out of turn`;
export const ELIGIBLE = "ELIGIBLE_FOR_OWNER_DECISION";

export type Row = Record<string, unknown>;
export interface Cand { id: string; key: string; bytes: Buffer; hash: string }

export interface Locator { member: string; line: number; byteStart: number; byteEnd: number; rowSha256: string; snapshotSha256: string }
export interface Attempt {
 id: string; lane: string; writer: string | null; call: string | null; flow: string; hash: string; step: string | null; reason: string;
 locator: Locator;
 context: { kind: "tool" | "stop"; status: "mapped" | "missing" | "ambiguous"; row: Locator | null };
}
export interface Episode { id: string; lane: string; writer: string | null; flow: string; hash: string; step: string | null; reason: string; attempts: string[] }
export interface FlowSummary {
 lane: string; host: string; profile: string; project: string; root: string; flow: string; hash: string; state: "shadow" | "active" | "unverified";
 rows: Record<string, number>; startSessions: number; attempts: number; episodes: number; pausedActive: number;
 byReason: Record<string, { attempts: number; episodes: number }>;
}
export interface Result {
 status: string;
 coverageBasis: string;
 prerequisites: Record<"admission" | "capture" | "elapsed" | "exposure" | "review", string>;
 defects: { code: string; lane?: string; member?: string; detail?: string }[];
 flows: FlowSummary[];
 attempts: Attempt[];
 episodes: Episode[];
 violations: { rule: string; lane: string; flow?: string | null; flows?: string[]; hash?: string; locator: Locator }[];
 diagnostics: { rule: string; lane: string; flow: string; hash: string; locator: Locator; call?: string | null; blockedBy?: string | null; attribution?: "joined" | "unresolved"; blocker?: Locator | null; event?: string }[];
 pausedActive: { lane: string; flow: string; hash: string; writer: string | null; reason: string; locator: Locator }[];
 excluded: { foreignRoot: number; unenrolledFlow: number };
 unknownReasons: string[];
}
export interface SnapLane {
 id: string;
 log: { member: string; start: number; end: number; prefixSha256: string; snapshotSha256: string };
 coverage?: { inventory: { flow: string; hash: string; state: string }[] | null; writers: { writer: string; terminal?: boolean }[] };
}
export interface Input {
 evidenceRoot: string;
 prereg: {
  schema: number;
  flows: { flow: string; member: string; sha256: string }[];
  lanes: { id: string; host: string; profile: string; project: string; root: string }[];
  window: { t0: number; t1: number; minMs: number };
  exposure: { minStarts: number; minSessions: number };
  cohort: { minAdmitted: number };
 };
 snapshot: { schema: number; receipts?: { t0: number | null; t1: number | null }; lanes: SnapLane[] };
 reviews: { episode: string; decision: string; attempts: string[] }[];
}

/** Candidate flow bytes. `state: null` omits the line (parser default = active). `bodyState` puts `state: shadow` outside the frontmatter. */
export function cand(id: string, state: "shadow" | "active" | null, o: { crlf?: boolean; bom?: boolean; bodyState?: boolean } = {}): Cand {
 const text = [
  "---", "flow: 1", `start: prompt text~begin ${id}`, ...(state ? [`state: ${state}`] : []), "---",
  "## facts", "x: a | b", "",
  "## census", "when: x=?", "act: command~^tool census", "sets: x", "Run census.", ...(o.bodyState ? ["state: shadow"] : []), "",
  "## done", "when: x=a", "terminal: done", "Done.", "",
 ].join("\n");
 const raw = (o.bom ? "\uFEFF" : "") + (o.crlf ? text.replace(/\n/g, "\r\n") : text);
 const bytes = Buffer.from(raw, "utf8");
 return { id, key: `pack/${id}`, bytes, hash: sha(bytes) };
}
export const defaultFlows = (): Cand[] => [cand("sa", "shadow"), cand("sb", "shadow"), cand("sc", "shadow"), cand("ax", null)];

/** `file` names the log file for lanes whose id cannot be a file name. */
export interface LaneOpt { id: string; host: "omp" | "hermes"; profile: string; root: string; writers?: string[]; file?: string }
export const OMP: LaneOpt = { id: "omp-main", host: "omp", profile: "p-omp", root: "C:/owned/wt" };
export const OMP2: LaneOpt = { ...OMP, writers: ["s1", "s2"] };
export const HERMES: LaneOpt = { id: "hermes-main", host: "hermes", profile: "p-hermes", root: "C:/owned/wt" };

export interface Ctx {
 lane: LaneOpt;
 H: Record<string, string>;
 fl(w: string, n: number, id: string, event: string, extra?: Row): Row;
 tool(w: string, n: number, call: string, extra?: Row): Row;
 stop(w: string, n: number, extra?: Row): Row;
 prompt(w: string, n: number, extra?: Row): Row;
 fired(w: string, n: number, hash: string, extra?: Row): Row;
}
// `extra` is spread LAST: `{ session: undefined }` removes a field from the serialized row, `{ root: "..." }` replaces it.
export function ctxFor(lane: LaneOpt, H: Record<string, string>): Ctx {
 return {
  lane, H,
  fl: (w, n, id, event, extra = {}) => ({ ts: at(n), kind: "flow", flow: `pack/${id}`, hash: H[id], event, session: w, root: lane.root, ...extra }),
  tool: (w, n, call, extra = {}) => ({ ts: at(n), kind: "tool", tool: "bash", command: "tool census", call, session: w, root: lane.root, ...extra }),
  stop: (w, n, extra = {}) => ({ ts: at(n), kind: "stop", text: "Finished.", sourceTruncated: false, session: w, root: lane.root, ...extra }),
  prompt: (w, n, extra = {}) => ({ ts: at(n), kind: "prompt", text: "baseline context", session: w, root: lane.root, ...extra }),
  fired: (w, n, hash, extra = {}) => ({ ts: at(n), kind: "fired", reflex: "r1", hash, event: "tool", action: "block", shadow: true, delivered: false, snippet: "s", session: w, root: lane.root, ...extra }),
 };
}

export const startRows = (c: Ctx, w = "s1", n = 1): Row[] => ["sa", "sb", "sc"].map((id, i) => c.fl(w, n + i, id, "start"));
export const defaultBaseline = (c: Ctx): Row[] => [c.prompt("s0", -5)];
/** A stop evaluation: the stop row, then the shadow divergence it produced. */
export const stopDiv = (c: Ctx, n: number, w = "s1", id = "sa", extra: Row = {}): Row[] => [c.stop(w, n), c.fl(w, n, id, "divergence", { step: "census", reason: STOP, ...extra })];
/** An out-of-turn act: the tool row, then the shadow divergence joined to it by (writer, call). */
export const actDiv = (c: Ctx, n: number, call: string, o: { w?: string; id?: string; step?: string; other?: string } = {}): Row[] => [
 c.tool(o.w ?? "s1", n, call),
 c.fl(o.w ?? "s1", n, o.id ?? "sa", "divergence", { step: o.step ?? "census", reason: act(o.other ?? "done"), call }),
];

const dirs: string[] = [];
/** Every test file registers `afterAll(cleanDirs)`; fixtures only record their temp dirs. */
export const cleanDirs = (): void => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); };

export interface Fx { dir: string; input: Input }
export interface Opts { flows?: Cand[]; lanes?: LaneOpt[]; baseline?: (c: Ctx) => Row[]; rows?: (c: Ctx) => Row[]; tail?: (c: Ctx) => Row[] }

export const lines = (rows: Row[]): Buffer => Buffer.from(rows.map((r) => `${JSON.stringify(r)}\n`).join(""), "utf8");

export function fixture(o: Opts = {}): Fx {
 const dir = mkdtempSync(join(tmpdir(), "shadow-analyzer-red-"));
 dirs.push(dir);
 mkdirSync(join(dir, "flows"));
 mkdirSync(join(dir, "logs"));
 const cands = o.flows ?? defaultFlows();
 const H = Object.fromEntries(cands.map((f) => [f.id, f.hash]));
 for (const f of cands) writeFileSync(join(dir, "flows", `${f.id}.md`), f.bytes);
 const laneOpts = o.lanes ?? [OMP];
 const snapLanes = laneOpts.map((l) => {
  const c = ctxFor(l, H);
  const b = lines((o.baseline ?? defaultBaseline)(c));
  const w = lines((o.rows ?? ((x: Ctx) => startRows(x)))(c));
  const t = lines((o.tail ?? (() => []))(c));
  const file = Buffer.concat([b, w, t]);
  writeFileSync(join(dir, "logs", `${l.file ?? l.id}.jsonl`), file);
  return {
   id: l.id,
   log: { member: `logs/${l.file ?? l.id}.jsonl`, start: b.length, end: b.length + w.length, prefixSha256: sha(file.subarray(0, b.length)), snapshotSha256: sha(file.subarray(0, b.length + w.length)) },
   coverage: {
    inventory: cands.map((f) => ({ flow: f.key, hash: f.hash, state: stateOf(f.bytes) })),
    writers: (l.writers ?? ["s1"]).map((writer) => ({ writer, terminal: true })),
   },
  };
 });
 return {
  dir,
  input: {
   evidenceRoot: dir,
   prereg: {
    schema: 1,
    flows: cands.map((f) => ({ flow: f.key, member: `flows/${f.id}.md`, sha256: f.hash })),
    lanes: laneOpts.map((l) => ({ id: l.id, host: l.host, profile: l.profile, project: "proj", root: l.root })),
    window: { t0: T0, t1: T1, minMs: WEEK },
    exposure: { minStarts: 1, minSessions: 1 },
    cohort: { minAdmitted: 3 },
   },
   snapshot: { schema: 1, receipts: { t0: T0, t1: T1 }, lanes: snapLanes },
   reviews: [],
  },
 };
}

/** Builder-side state oracle: first frontmatter `state:` line, default active. Deliberately independent of the analyzer. */
export function stateOf(bytes: Buffer): "shadow" | "active" {
 const text = bytes.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
 const close = text.indexOf("---", 1);
 return text.slice(1, close).some((l) => l.trim() === "state: shadow") ? "shadow" : "active";
}

export const lane = (fx: Fx, id = "omp-main"): SnapLane => {
 const l = fx.input.snapshot.lanes.find((x) => x.id === id);
 if (!l) throw new Error(`fixture has no lane ${id}`);
 return l;
};
export const cov = (fx: Fx, id = "omp-main"): NonNullable<SnapLane["coverage"]> => {
 const c = lane(fx, id).coverage;
 if (!c) throw new Error(`fixture lane ${id} has no coverage`);
 return c;
};
export const logPath = (fx: Fx, id = "omp-main"): string => join(fx.dir, "logs", `${id}.jsonl`);
export const fileOf = (fx: Fx, id = "omp-main"): Buffer => readFileSync(logPath(fx, id));
export function reseal(fx: Fx, id: string, file: Buffer, start: number, end: number): void {
 writeFileSync(logPath(fx, id), file);
 Object.assign(lane(fx, id).log, { start, end, prefixSha256: sha(file.subarray(0, start)), snapshotSha256: sha(file.subarray(0, end)) });
}
/** Same-length in-place edit WITHOUT resealing the declared digests. */
export function patch(fx: Fx, from: string, to: string, offset = 0, id = "omp-main"): void {
 expect(to.length).toBe(from.length);
 const f = Buffer.from(fileOf(fx, id));
 const i = f.indexOf(from, offset);
 expect(i).toBeGreaterThanOrEqual(0);
 f.write(to, i);
 writeFileSync(logPath(fx, id), f);
}
export const windowLines = (fx: Fx, id = "omp-main"): string[] => {
 const { start, end } = lane(fx, id).log;
 return fileOf(fx, id).subarray(start, end).toString("utf8").split("\n").slice(0, -1);
};
export function setWindow(fx: Fx, ls: string[], id = "omp-main"): void {
 const f = fileOf(fx, id);
 const { start } = lane(fx, id).log;
 const win = Buffer.from(ls.map((l) => `${l}\n`).join(""), "utf8");
 reseal(fx, id, Buffer.concat([f.subarray(0, start), win]), start, start + win.length);
}
export const spans = (file: Buffer): { start: number; end: number; line: number; row: Row | undefined }[] => {
 const out: { start: number; end: number; line: number; row: Row | undefined }[] = [];
 let start = 0;
 for (let i = 0; i < file.length; i++) {
  if (file[i] !== 10) continue;
  let row: Row | undefined;
  try { row = JSON.parse(file.subarray(start, i).toString("utf8")) as Row; } catch { row = undefined; }
  out.push({ start, end: i, line: out.length + 1, row });
  start = i + 1;
 }
 return out;
};

/** Analyze; with `decision`, a first pass collects episodes and a second applies one complete review per episode. */
export function run(fx: Fx, decision?: "RIGHT" | "WRONG" | "UNDECIDABLE"): Result {
 const sut = analyzer();
 if (decision !== undefined) {
  const first = sut(structuredClone(fx.input));
  expect(Array.isArray(first.episodes)).toBe(true);
  fx.input.reviews = first.episodes.map((e) => ({ episode: e.id, decision, attempts: [...e.attempts] }));
 }
 return sut(structuredClone(fx.input));
}
export const flowOf = (r: Result, id: string, laneId = "omp-main"): FlowSummary => {
 const f = r.flows.find((x) => x.flow === `pack/${id}` && x.lane === laneId);
 expect(f).toBeDefined();
 return f!;
};
export const codes = (r: Result): string[] => r.defects.map((d) => d.code);
export const sizes = (r: Result): number[] => r.episodes.map((e) => e.attempts.length).sort((a, b) => a - b);

export const CLOSERS: [string, Row][] = [
 ["start", {}],
 ["reentry", {}],
 ["facts", { facts: { x: "a" } }],
 ["step", { step: "census", delivered: false }],
 ["done", { step: "done" }],
 ["discard", { reason: "flow file changed" }],
];
export const stopRowsOf = (fx: Fx): { start: number; end: number }[] => spans(fileOf(fx)).filter((s) => s.row?.kind === "stop");
export const stopDivOf = (c: Ctx, n: number, id: string, w = "s1"): Row => c.fl(w, n, id, "divergence", { step: "census", reason: STOP });
export const DAY = 24 * 60 * MIN;
