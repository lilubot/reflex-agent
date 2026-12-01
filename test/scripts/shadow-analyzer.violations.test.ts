// SI-1 analyzer: F1 conflict diagnostics, shadow violations, reasons, hash-level attribution. Vocabulary, seam and the RED/mutant protocol: ./shadow-analyzer-fixture.ts. Static author output: nothing here was executed; Main alone runs RED/GREEN.
import { afterAll, expect, test } from "bun:test";
import { act, actDiv, at, cand, type Cand, cleanDirs, type Ctx, ELIGIBLE, fileOf, fixture, FLIGHT, flowOf, OMP, OMP2, type Result, type Row, run, spans, startRows, STOP, stopDiv } from "./shadow-analyzer-fixture";

afterAll(cleanDirs);

// ---------------------------------------------------------------- SI1-c / F1: conflict is a diagnostic, other shadow rows are violations
test("shadow conflict caused by an active flow's block is a joined diagnostic, not a delivery violation", () => {
 const fx = fixture({
  rows: (c) => [
   ...startRows(c), c.fl("s1", 4, "ax", "start"), c.tool("s1", 11, "c1"),
   c.fl("s1", 12, "ax", "block", { step: "census", delivered: true, reason: act("done"), call: "c1" }),
   c.fl("s1", 12, "sa", "conflict", { reason: "blocked by pack/ax", call: "c1" }),
  ],
 });
 const r = run(fx);
 expect(r.violations).toEqual([]);
 expect(r.diagnostics.length).toBe(1);
 expect(r.diagnostics[0]).toMatchObject({ rule: "conflict", lane: "omp-main", flow: "pack/sa", call: "c1", blockedBy: "pack/ax", attribution: "joined" });
 const blockRow = spans(fileOf(fx)).find((s) => s.row?.event === "block");
 expect(r.diagnostics[0]!.blocker?.byteStart).toBe(blockRow!.start);
 expect(flowOf(r, "sa").rows.conflict).toBe(1);
 expect(flowOf(r, "ax")).toMatchObject({ state: "active" });
 expect(flowOf(r, "ax").rows.block).toBe(1);
 expect(r.status).toBe(ELIGIBLE);
});

const UNRESOLVED: [string, (c: Ctx) => Row[]][] = [
 ["no blocking row for the call exists", (c) => [c.fl("s1", 12, "sa", "conflict", { reason: "blocked by pack/ax", call: "c1" })]],
 ["the conflict row carries no call", (c) => [c.fl("s1", 12, "ax", "block", { step: "census", delivered: true, reason: act("done"), call: "c1" }), c.fl("s1", 12, "sa", "conflict", { reason: "blocked by pack/ax", call: undefined })]],
 ["the reason is truncated", (c) => [c.fl("s1", 12, "ax", "block", { step: "census", delivered: true, reason: act("done"), call: "c1" }), c.fl("s1", 12, "sa", "conflict", { reason: "blocked by pack/a", call: "c1", truncated: { reason: { originalLength: 420, omittedChars: 120 } } })]],
 ["the only blocking row belongs to another writer's call of the same id", (c) => [c.fl("s2", 12, "ax", "block", { step: "census", delivered: true, reason: act("done"), call: "c1" }), c.fl("s1", 12, "sa", "conflict", { reason: "blocked by pack/ax", call: "c1" })]],
];
for (const [name, build] of UNRESOLVED) {
 test(`conflict attribution stays unresolved (UNDECIDABLE, still not a violation) when ${name}`, () => {
  const r = run(fixture({ lanes: [OMP2], rows: (c) => [...startRows(c), c.fl("s1", 4, "ax", "start"), ...build(c)] }), "RIGHT");
  expect(r.diagnostics.length).toBe(1);
  expect(r.diagnostics[0]).toMatchObject({ rule: "conflict", flow: "pack/sa", attribution: "unresolved", blocker: null });
  expect(r.violations).toEqual([]);
  expect(r.prerequisites.review).toBe("unmet");
  expect(r.status).toBe("UNDECIDABLE");
 });
}

const VIOLATIONS: [string, (c: Ctx) => Row, string][] = [
 ["block", (c) => c.fl("s1", 20, "sa", "block", { step: "census", delivered: true, reason: act("done"), call: "c1" }), "block"],
 ["stuck", (c) => c.fl("s1", 20, "sa", "stuck", { step: "census", reason: "3 refused stops without progress" }), "stuck"],
 ["brake", (c) => c.fl("s1", 20, "sa", "brake", { step: "census", delivered: false, reason: "maxStopBlocks 5 reached" }), "brake"],
 ["step with delivered:true", (c) => c.fl("s1", 20, "sa", "step", { step: "census", delivered: true }), "delivered"],
 ["divergence with delivered:true", (c) => c.fl("s1", 20, "sa", "divergence", { step: "census", reason: STOP, delivered: true }), "delivered"],
 ["conflict with explicit delivered:true (the F1 exception is not overbroad)", (c) => c.fl("s1", 20, "sa", "conflict", { reason: "blocked by pack/ax", call: "c1", delivered: true }), "delivered"],
 ["a fired row bearing the flow hash", (c) => c.fired("s1", 20, c.H.sa!), "fired"],
];
for (const [name, build, rule] of VIOLATIONS) {
 test(`a shadow-hash ${name} is a ${rule} violation => NOT_CLEAN, located at its exact row`, () => {
  const fx = fixture({ rows: (c) => [...startRows(c), build(c)] });
  const r = run(fx, "RIGHT");
  expect(r.status).toBe("NOT_CLEAN");
  const v = r.violations.filter((x) => x.rule === rule);
  expect(v.length).toBe(1);
  expect(v[0]).toMatchObject({ lane: "omp-main", ...(rule === "fired" ? {} : { flow: "pack/sa" }) });
  const row = spans(fileOf(fx)).find((s) => s.row?.ts === at(20));
  expect(v[0]!.locator.byteStart).toBe(row!.start);
  expect(v[0]!.locator.byteEnd).toBe(row!.end);
 });
}

const ALLOWED: [string, (c: Ctx) => Row][] = [
 ["step with delivered:false", (c) => c.fl("s1", 20, "sa", "step", { step: "census", delivered: false })],
 ["facts", (c) => c.fl("s1", 20, "sa", "facts", { facts: { x: "a" } })],
 ["reentry", (c) => c.fl("s1", 20, "sa", "reentry")],
 ["reject", (c) => c.fl("s1", 20, "sa", "reject", { reason: "bad facts" })],
 ["done", (c) => c.fl("s1", 20, "sa", "done", { step: "done" })],
 ["a fired row of an ordinary reflex hash", (c) => c.fired("s1", 20, "d".repeat(64))],
];
for (const [name, build] of ALLOWED) {
 test(`a shadow-hash ${name} is not a delivery violation`, () => {
  const r = run(fixture({ rows: (c) => [...startRows(c), build(c)] }));
  expect(r.violations).toEqual([]);
  expect(r.status).toBe(ELIGIBLE);
 });
}

test("active hashes are exempt from the shadow invariants: their block, stuck, brake and delivered rows are normal enforcement", () => {
 const r = run(fixture({
  rows: (c) => [
   ...startRows(c), c.fl("s1", 4, "ax", "start"),
   c.fl("s1", 20, "ax", "block", { step: "census", delivered: true, reason: act("done"), call: "c1" }),
   c.fl("s1", 21, "ax", "step", { step: "census", delivered: true }),
   c.fl("s1", 22, "ax", "stuck", { step: "census", reason: "3 refused stops without progress" }),
   c.fl("s1", 23, "ax", "brake", { step: "census", delivered: false, reason: "maxStopBlocks 5 reached" }),
  ],
 }));
 expect(r.violations).toEqual([]);
 expect(r.status).toBe(ELIGIBLE);
});

// ---------------------------------------------------------------- reasons: known ones count exactly, unknown ones stay visible
test("the three existing divergence reasons are known and counted by exact reason, including any act step name", () => {
 const r = run(fixture({
  rows: (c) => [
   ...startRows(c), ...actDiv(c, 10, "c1", { other: "census" }), ...actDiv(c, 11, "c2", { other: "verify-results" }), ...stopDiv(c, 12),
   c.tool("s1", 13, "c3"), c.fl("s1", 13, "sb", "divergence", { step: "census", reason: FLIGHT, call: "c3" }),
  ],
 }), "RIGHT");
 expect(r.unknownReasons).toEqual([]);
 expect(r.attempts.length).toBe(4);
 expect(flowOf(r, "sb").byReason[FLIGHT]).toEqual({ attempts: 1, episodes: 1 });
 expect(r.status).toBe(ELIGIBLE);
});

test("an unknown divergence reason is visible and cannot pass silently even when reviewed RIGHT", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), c.tool("s1", 10, "c1"), c.fl("s1", 10, "sa", "divergence", { step: "census", reason: "teleported out of turn", call: "c1" })] }), "RIGHT");
 expect(r.unknownReasons).toEqual(["teleported out of turn"]);
 expect(r.attempts.length).toBe(1);
 expect(r.status).not.toBe(ELIGIBLE);
});

// ---------------------------------------------------------------- quality review: delimiter-free blocker keys and hash-level attribution
const blockerJoin = (blockWriter: string, blockCall: string, conflictCall: string): Result => run(fixture({
 lanes: [{ ...OMP, writers: ["a", "a\u0000b"] }],
 rows: (c) => [
  ...startRows(c, "a"), c.fl("a", 4, "ax", "start"),
  c.fl(blockWriter, 12, "ax", "block", { step: "census", delivered: true, reason: act("done"), call: blockCall }),
  c.fl("a", 12, "sa", "conflict", { reason: "blocked by pack/ax", call: conflictCall }),
 ],
}));
test("a conflict joins the blocking row of its own (writer, call): the same identity is a joined diagnostic", () => {
 const r = blockerJoin("a", "b\u0000c", "b\u0000c");
 expect(r.diagnostics.length).toBe(1);
 expect(r.diagnostics[0]).toMatchObject({ rule: "conflict", flow: "pack/sa", attribution: "joined" });
 expect(r.violations).toEqual([]);
});
test("a conflict's blocker join never aliases across NUL-bearing identities: writer a + call b\\0c does not join writer a\\0b + call c", () => {
 const r = blockerJoin("a\u0000b", "c", "b\u0000c");
 expect(r.diagnostics.length).toBe(1);
 expect(r.diagnostics[0]).toMatchObject({ rule: "conflict", flow: "pack/sa", attribution: "unresolved", blocker: null });
 expect(r.violations).toEqual([]);
});

test("a fired row whose hash belongs to exactly one shadow flow still names that flow", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), c.fired("s1", 20, c.H.sa!)] }));
 expect(r.violations.length).toBe(1);
 expect(r.violations[0]).toMatchObject({ rule: "fired", flow: "pack/sa" });
});
test("a fired row whose hash is shared by two enrolled shadow flow keys is one hash-level violation, never attributed to an arbitrary key", () => {
 const sa = cand("sa", "shadow");
 const twin: Cand = { ...sa, id: "sb", key: "pack/sb" };
 const fx = fixture({ flows: [sa, twin, cand("sc", "shadow"), cand("ax", null)], rows: (c) => [...startRows(c), c.fired("s1", 20, c.H.sa!)] });
 expect(twin.hash).toBe(sa.hash);
 const r = run(fx);
 expect(r.status).toBe("NOT_CLEAN");
 expect(r.violations.length).toBe(1);
 const v = r.violations[0]!;
 expect(v).toMatchObject({ rule: "fired", lane: "omp-main", hash: sa.hash });
 expect(v.flow ?? null).toBeNull();
 expect(v.flows).toEqual(["pack/sa", "pack/sb"]);
 const row = spans(fileOf(fx)).find((s) => s.row?.ts === at(20));
 expect(v.locator.byteStart).toBe(row!.start);
 expect(v.locator.byteEnd).toBe(row!.end);
});
