// SI-1 analyzer: (writer, call) and stop-batch joins, writer boundaries, context truncation. Vocabulary, seam and the RED/mutant protocol: ./shadow-analyzer-fixture.ts. Static author output: nothing here was executed; Main alone runs RED/GREEN.
import { afterAll, expect, test } from "bun:test";
import { act, actDiv, at, cleanDirs, type Ctx, ELIGIBLE, fileOf, fixture, OMP, OMP2, type Result, type Row, run, sizes, spans, startRows, STOP, stopDiv, stopDivOf, stopRowsOf } from "./shadow-analyzer-fixture";

afterAll(cleanDirs);

// ---------------------------------------------------------------- SI1-g: undecidable joins; no guessed neighbour
const UNDECIDABLE: [string, (c: Ctx) => Row[], (c: Ctx) => Row[]][] = [
 ["the divergence carries no call", (c) => actDiv(c, 10, "c1"), (c) => [c.tool("s1", 10, "c1"), c.fl("s1", 10, "sa", "divergence", { step: "census", reason: act("done"), call: undefined })]],
 ["the reason is truncated", (c) => actDiv(c, 10, "c1"), (c) => [c.tool("s1", 10, "c1"), c.fl("s1", 10, "sa", "divergence", { step: "census", reason: act("do"), call: "c1", truncated: { reason: { originalLength: 420, omittedChars: 120 } } })]],
 ["the divergence carries no writer", (c) => actDiv(c, 10, "c1"), (c) => [c.tool("s1", 10, "c1"), c.fl("s1", 10, "sa", "divergence", { step: "census", reason: act("done"), call: "c1", session: undefined })]],
 ["two tool rows of the same writer share the call id (non-unique join)", (c) => actDiv(c, 10, "c1"), (c) => [c.tool("s1", 9, "c1"), ...actDiv(c, 10, "c1")]],
 ["no tool row exists for the call", (c) => actDiv(c, 10, "c1"), (c) => [c.fl("s1", 10, "sa", "divergence", { step: "census", reason: act("done"), call: "c1" })]],
 ["only another writer's tool row carries the call", (c) => actDiv(c, 10, "c1"), (c) => [c.tool("s2", 10, "c1"), c.fl("s1", 10, "sa", "divergence", { step: "census", reason: act("done"), call: "c1" })]],
 ["a stop divergence has no preceding stop row of its writer", (c) => stopDiv(c, 10), (c) => [c.tool("s1", 10, "c1"), c.fl("s1", 10, "sa", "divergence", { step: "census", reason: STOP })]],
 ["two consecutive stop rows of the writer precede the stop divergence (ambiguous candidates)", (c) => stopDiv(c, 10), (c) => [c.stop("s1", 9), ...stopDiv(c, 10)]],
];
for (const [name, good, bad] of UNDECIDABLE) {
 test(`UNDECIDABLE, never a guessed neighbour, when ${name}`, () => {
  const ok = run(fixture({ lanes: [OMP2], rows: (c) => [...startRows(c), ...good(c)] }), "RIGHT");
  expect(ok.status).toBe(ELIGIBLE);
  const r = run(fixture({ lanes: [OMP2], rows: (c) => [...startRows(c), ...bad(c)] }), "RIGHT");
  expect(r.attempts.length).toBe(1);
  expect(r.status).toBe("UNDECIDABLE");
  expect(r.prerequisites.review).toBe("unmet");
 });
}

test("a stop divergence maps to the writer's own immediately preceding stop row, ignoring other writers' interleaved rows", () => {
 const fx = fixture({ lanes: [OMP2], rows: (c) => [...startRows(c), c.stop("s1", 10), c.prompt("s2", 10), c.stop("s2", 10), c.fl("s1", 10, "sa", "divergence", { step: "census", reason: STOP })] });
 const r = run(fx, "RIGHT");
 expect(r.attempts.length).toBe(1);
 const f = fileOf(fx);
 const stops = spans(f).filter((s) => s.row?.kind === "stop");
 expect(r.attempts[0]!.context).toMatchObject({ kind: "stop", status: "mapped" });
 expect(r.attempts[0]!.context.row?.byteStart).toBe(stops.find((s) => s.row?.session === "s1")!.start);
 expect(r.status).toBe(ELIGIBLE);
});

test("a call attempt carries the locator of its uniquely joined tool row", () => {
 const fx = fixture({ rows: (c) => [...startRows(c), ...actDiv(c, 10, "c1")] });
 const r = run(fx, "RIGHT");
 expect(r.attempts.length).toBe(1);
 const toolRow = spans(fileOf(fx)).find((s) => s.row?.kind === "tool");
 expect(r.attempts[0]!.context).toMatchObject({ kind: "tool", status: "mapped" });
 expect(r.attempts[0]!.context.row?.byteStart).toBe(toolRow!.start);
 expect(r.attempts[0]!.context.row?.byteEnd).toBe(toolRow!.end);
});

// ---------------------------------------------------------------- stop-context batches (reviewer ruling)

test("a normal stop/divergence/stop/divergence stream maps every divergence to its own stop row", () => {
 const fx = fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), ...stopDiv(c, 11), ...stopDiv(c, 12)] });
 const r = run(fx, "RIGHT");
 const stops = stopRowsOf(fx);
 expect(stops.length).toBe(3);
 expect(r.attempts.map((a) => a.context.status)).toEqual(["mapped", "mapped", "mapped"]);
 expect(r.attempts.map((a) => a.context.row?.byteStart)).toEqual(stops.map((s) => s.start));
 expect(r.status).toBe(ELIGIBLE);
});

test("a new stop closes an already-evaluated batch, whichever flow or state diverged on the earlier stop", () => {
 const fx = fixture({ rows: (c) => [...startRows(c), c.fl("s1", 4, "ax", "start"), ...stopDiv(c, 10, "s1", "ax"), ...stopDiv(c, 11, "s1", "sa"), ...stopDiv(c, 12, "s1", "sb")] });
 const r = run(fx, "RIGHT");
 const stops = stopRowsOf(fx);
 expect(r.pausedActive.length).toBe(1);
 expect(r.attempts.map((a) => a.flow)).toEqual(["pack/sa", "pack/sb"]);
 expect(r.attempts.map((a) => a.context.status)).toEqual(["mapped", "mapped"]);
 expect(r.attempts.map((a) => a.context.row?.byteStart)).toEqual([stops[1]!.start, stops[2]!.start]);
 expect(r.status).toBe(ELIGIBLE);
});

test("several flows diverging on one stop reuse that stop's batch", () => {
 const fx = fixture({ rows: (c) => [...startRows(c), c.stop("s1", 10), stopDivOf(c, 10, "sa"), stopDivOf(c, 10, "sb"), stopDivOf(c, 10, "sc")] });
 const r = run(fx, "RIGHT");
 const stops = stopRowsOf(fx);
 expect(stops.length).toBe(1);
 expect(r.attempts.map((a) => a.context.status)).toEqual(["mapped", "mapped", "mapped"]);
 expect(r.attempts.every((a) => a.context.row?.byteStart === stops[0]!.start)).toBe(true);
 expect(r.episodes.length).toBe(3);
 expect(r.status).toBe(ELIGIBLE);
});

test("consecutive stops with no evaluated divergence between them make the whole batch ambiguous, and the next evaluated pair maps again", () => {
 const fx = fixture({ rows: (c) => [...startRows(c), c.stop("s1", 9), c.stop("s1", 10), stopDivOf(c, 10, "sa"), stopDivOf(c, 10, "sb"), c.stop("s1", 11), stopDivOf(c, 11, "sc")] });
 const r = run(fx, "RIGHT");
 const stops = stopRowsOf(fx);
 expect(r.attempts.map((a) => a.context.status)).toEqual(["ambiguous", "ambiguous", "mapped"]);
 expect(r.attempts[0]!.context.row).toBeNull();
 expect(r.attempts[1]!.context.row).toBeNull();
 expect(r.attempts[2]!.context.row?.byteStart).toBe(stops[2]!.start);
 expect(r.status).toBe("UNDECIDABLE");
});

test("writerless divergences are UNDECIDABLE singletons: writer null is never a correlation key", () => {
 const gone: Row = { session: undefined };
 const fx = fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10, "s1", "sa", gone), ...stopDiv(c, 11, "s1", "sa", gone)] });
 const r = run(fx, "RIGHT");
 expect(r.attempts.map((a) => a.writer)).toEqual([null, null]);
 expect(r.episodes.map((e) => e.attempts.length)).toEqual([1, 1]);
 expect(r.episodes.every((e) => e.writer === null)).toBe(true);
 expect(r.status).toBe("UNDECIDABLE");
});

test("a writerless divergence neither joins nor splits a writer's episode", () => {
 const gone: Row = { session: undefined };
 const fx = fixture({
  rows: (c) => [...startRows(c), ...stopDiv(c, 10), c.stop("s1", 11, gone), c.fl("s1", 11, "sa", "divergence", { step: "census", reason: STOP, ...gone }), ...stopDiv(c, 12)],
 });
 const r = run(fx, "RIGHT");
 expect(r.attempts.length).toBe(3);
 expect(sizes(r)).toEqual([1, 2]);
 expect(r.episodes.find((e) => e.attempts.length === 2)?.writer).toBe("s1");
 expect(r.episodes.find((e) => e.attempts.length === 1)?.writer).toBeNull();
 expect(r.status).toBe("UNDECIDABLE");
});

// ---------------------------------------------------------------- spec review of f6a8e3f3: writer boundaries and context truncation
const BOUNDARIES = ["prompt", "tool", "result", "end"] as const;
type Boundary = (typeof BOUNDARIES)[number];
/** A non-stop, non-flow row of writer `w` that ends the writer's turn context (call ids are unique per `n`). */
const boundary = (c: Ctx, kind: Boundary, w: string, n: number): Row => {
 if (kind === "prompt") return c.prompt(w, n);
 if (kind === "tool") return c.tool(w, n, `b${n}`);
 const base = { ts: at(n), session: w, root: c.lane.root };
 return kind === "result" ? { ...base, kind: "result", tool: "bash", error: false, text: "ok", call: `b${n}` } : { ...base, kind: "end" };
};
for (const kind of BOUNDARIES) {
 test(`a same-writer ${kind} row clears the pending stop context: the stops before and after it are not one ambiguous batch`, () => {
  const fx = fixture({ rows: (c) => [...startRows(c), c.stop("s1", 9), boundary(c, kind, "s1", 9), ...stopDiv(c, 10)] });
  const r = run(fx, "RIGHT");
  const stops = stopRowsOf(fx);
  expect(stops.length).toBe(2);
  expect(r.attempts.length).toBe(1);
  expect(r.attempts[0]!.context).toMatchObject({ kind: "stop", status: "mapped" });
  expect(r.attempts[0]!.context.row?.byteStart).toBe(stops[1]!.start);
  expect(r.status).toBe(ELIGIBLE);
 });
}
for (const kind of BOUNDARIES) {
 test(`a same-writer ${kind} row also ends an evaluated stop batch: a later divergence with no new stop has no context`, () => {
  const fx = fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), boundary(c, kind, "s1", 11), stopDivOf(c, 11, "sb")] });
  const r = run(fx);
  expect(stopRowsOf(fx).length).toBe(1);
  expect(r.attempts.map((a) => a.flow)).toEqual(["pack/sa", "pack/sb"]);
  expect(r.attempts[0]!.context).toMatchObject({ kind: "stop", status: "mapped" });
  expect(r.attempts[1]!.context).toMatchObject({ kind: "stop", status: "missing", row: null });
 });
}
test("guard (already true before the fix): a boundary row of ANOTHER writer never clears this writer's pending stop context", () => {
 for (const kind of BOUNDARIES) {
  const fx = fixture({ lanes: [OMP2], rows: (c) => [...startRows(c), c.stop("s1", 9), boundary(c, kind, "s2", 9), ...stopDiv(c, 10)] });
  const r = run(fx);
  expect(r.attempts.length).toBe(1);
  expect(r.attempts[0]!.context).toMatchObject({ kind: "stop", status: "ambiguous", row: null });
 }
});

const TRUNC = { originalLength: 420, omittedChars: 120 };
for (const field of ["command", "path", "text", "call", "session"] as const) {
 test(`a joined tool row with truncated ${field} cannot reach ELIGIBLE: the attempt is UNDECIDABLE even with a RIGHT review`, () => {
  const rows = (clipped: boolean) => (c: Ctx): Row[] => [
   ...startRows(c),
   c.tool("s1", 10, "c1", clipped ? { truncated: { [field]: TRUNC } } : {}),
   c.fl("s1", 10, "sa", "divergence", { step: "census", reason: act("done"), call: "c1" }),
  ];
  expect(run(fixture({ rows: rows(false) }), "RIGHT").status).toBe(ELIGIBLE); // control: the same rows untruncated are clearable
  const r = run(fixture({ rows: rows(true) }), "RIGHT");
  expect(r.attempts.length).toBe(1);
  expect(r.defects).toEqual([]); // truncation is a review verdict, not an evidence defect
  expect(r.status).toBe("UNDECIDABLE");
  expect(r.prerequisites.review).toBe("unmet");
 });
}
test("a joined stop row with sourceTruncated:true cannot reach ELIGIBLE: the attempt is UNDECIDABLE even with a RIGHT review", () => {
 const rows = (clipped: boolean) => (c: Ctx): Row[] => [...startRows(c), c.stop("s1", 10, { sourceTruncated: clipped }), stopDivOf(c, 10, "sa")];
 expect(run(fixture({ rows: rows(false) }), "RIGHT").status).toBe(ELIGIBLE); // control
 const r = run(fixture({ rows: rows(true) }), "RIGHT");
 expect(r.attempts.length).toBe(1);
 expect(r.defects).toEqual([]);
 expect(r.status).toBe("UNDECIDABLE");
 expect(r.prerequisites.review).toBe("unmet");
});
test("guard (already true before the fix): truncation on rows that are not the joined context does not make an attempt undecidable", () => {
 const fx = fixture({
  lanes: [OMP2],
  rows: (c) => [
   ...startRows(c),
   c.tool("s1", 8, "c0", { truncated: { command: TRUNC } }), // another call of the same writer
   c.stop("s2", 9, { sourceTruncated: true }), // another writer's stop
   c.tool("s2", 9, "c1", { truncated: { path: TRUNC } }), // the same call id under another writer
   ...stopDiv(c, 10),
   ...actDiv(c, 11, "c1"),
  ],
 });
 const r = run(fx, "RIGHT");
 expect(r.attempts.length).toBe(2);
 expect(r.status).toBe(ELIGIBLE);
});

// ---------------------------------------------------------------- quality review: delimiter-free (writer, call) keys
const nulJoin = (toolWriter: string, toolCall: string, divWriter: string, divCall: string): Result => run(fixture({
 lanes: [{ ...OMP, writers: ["a", "a\u0000b"] }],
 rows: (c) => [
  ...startRows(c, "a"),
  c.tool(toolWriter, 10, toolCall),
  c.fl(divWriter, 10, "sa", "divergence", { step: "census", reason: act("done"), call: divCall }),
 ],
}), "RIGHT");
const NUL_CASES: [string, string, string, string, string][] = [
 ["writer a\\0b + call c is not writer a + call b\\0c", "a\u0000b", "c", "a", "b\u0000c"],
 ["writer a + call b\\0c is not writer a\\0b + call c", "a", "b\u0000c", "a\u0000b", "c"],
];
for (const [name, toolWriter, toolCall, divWriter, divCall] of NUL_CASES) {
 test(`the (writer, call) join never aliases across NUL-bearing identities: ${name}`, () => {
  const own = nulJoin(divWriter, divCall, divWriter, divCall); // control: a tool row of the SAME identity joins
  expect(own.attempts.length).toBe(1);
  expect(own.attempts[0]!.context.status).toBe("mapped");
  expect(own.status).toBe(ELIGIBLE);
  const r = nulJoin(toolWriter, toolCall, divWriter, divCall);
  expect(r.attempts.length).toBe(1);
  expect(r.attempts[0]!.writer).toBe(divWriter);
  expect(r.attempts[0]!.context).toMatchObject({ kind: "tool", status: "missing", row: null });
  expect(r.status).toBe("UNDECIDABLE");
 });
}
