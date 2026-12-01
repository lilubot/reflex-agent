// SI-1 analyzer: seam, clean baseline, attempts vs episodes, closers. Vocabulary, seam and the RED/mutant protocol: ./shadow-analyzer-fixture.ts. Static author output: nothing here was executed; Main alone runs RED/GREEN.
import { afterAll, expect, test } from "bun:test";
import { act, actDiv, analyzer, at, cleanDirs, CLOSERS, ELIGIBLE, fileOf, fixture, flowOf, HERMES, OMP, OMP2, type Row, run, sizes, spans, startRows, STOP, stopDiv } from "./shadow-analyzer-fixture";

afterAll(cleanDirs);

// ---------------------------------------------------------------- seam and the clean baseline
test("exports analyzeShadowWindow(input) as the offline analyzer seam", () => {
 expect(typeof analyzer()).toBe("function");
});

test("a clean enrolled window with exposure, coverage and independent receipts is the one ELIGIBLE shape", () => {
 const r = run(fixture());
 expect(r.status).toBe(ELIGIBLE);
 expect(r.defects).toEqual([]);
 expect(r.violations).toEqual([]);
 expect(r.diagnostics).toEqual([]);
 expect(r.episodes).toEqual([]);
 expect(r.unknownReasons).toEqual([]);
 expect(r.prerequisites).toEqual({ admission: "met", capture: "met", elapsed: "met", exposure: "met", review: "met" });
 expect(r.coverageBasis).toBe("trusted-distilled-receipt");
});

test("the analyzer never mutates its input and is byte-deterministic for identical input", () => {
 const sut = analyzer();
 const fx = fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), ...actDiv(c, 11, "c1")] });
 const before = JSON.stringify(fx.input);
 const first = sut(fx.input);
 expect(first.attempts.length).toBe(2); // the comparison below is only meaningful when there is something to compare
 expect(first.flows.length).toBe(4);
 const a = JSON.stringify(first);
 expect(JSON.stringify(fx.input)).toBe(before);
 expect(JSON.stringify(sut(fx.input))).toBe(a);
});

test("changing only enumeration order leaves the stable-key-sorted output byte-identical", () => {
 const sut = analyzer();
 const fx = fixture({ lanes: [OMP, HERMES], rows: (c) => [...startRows(c), ...stopDiv(c, 10), ...actDiv(c, 11, "c1")] });
 const rev = structuredClone(fx.input);
 rev.prereg.flows.reverse();
 rev.prereg.lanes.reverse();
 rev.snapshot.lanes.reverse();
 for (const l of rev.snapshot.lanes) { l.coverage?.inventory?.reverse(); l.coverage?.writers.reverse(); }
 const base = sut(fx.input);
 expect(JSON.stringify(sut(rev))).toBe(JSON.stringify(base));
 const keys = base.flows.map((f) => [f.host, f.profile, f.project, f.root, f.flow, f.hash].join("\u0000"));
 expect(keys.length).toBe(8);
 expect(keys).toEqual([...keys].sort()); // code-unit order, not localeCompare
 expect(base.flows[0]!.host).toBe("hermes");
});

test("rows of interleaved writers keep physical append order; ts is never used to sort and a smaller later ts is no defect", () => {
 const fx = fixture({
  lanes: [OMP2],
  rows: (c) => [...startRows(c, "s1", 1), ...startRows(c, "s2", 5), ...stopDiv(c, 50, "s1"), ...stopDiv(c, 10, "s2")],
 });
 const r = run(fx, "RIGHT");
 expect(r.attempts.map((a) => a.writer)).toEqual(["s1", "s2"]);
 expect(r.attempts[0]!.locator.byteStart).toBeLessThan(r.attempts[1]!.locator.byteStart);
 expect(r.status).toBe(ELIGIBLE);
});

// ---------------------------------------------------------------- SI1-a: attempts are not episodes
test("two repeated stops at one step are two attempts and one episode", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), ...stopDiv(c, 11)] }));
 expect(r.attempts.length).toBe(2);
 expect(r.episodes.length).toBe(1);
 expect(r.episodes[0]!.attempts.length).toBe(2);
 expect(flowOf(r, "sa")).toMatchObject({ attempts: 2, episodes: 1 });
 expect(flowOf(r, "sa").byReason[STOP]).toEqual({ attempts: 2, episodes: 1 });
});

for (const [event, extra] of CLOSERS) {
 test(`the same flow's ${event} row closes the open episode: the next stop is a NEW episode`, () => {
  const r = run(fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), c.fl("s1", 12, "sa", event, extra), ...stopDiv(c, 13)] }));
  expect(r.attempts.length).toBe(2);
  expect(r.episodes.length).toBe(2);
 });
}

const NON_CLOSERS: [string, Row][] = [
 ["reject", { reason: 'step "census" sets x; missing x, extra -' }],
 ["conflict", { reason: "blocked by pack/ax", call: "c9" }],
];
for (const [event, extra] of NON_CLOSERS) {
 test(`a same-flow ${event} row is not progress: the repeated stop stays in one episode`, () => {
  const r = run(fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), c.fl("s1", 12, "sa", event, extra), ...stopDiv(c, 13)] }));
  expect(r.attempts.length).toBe(2);
  expect(r.episodes.length).toBe(1);
 });
}

for (const event of ["facts", "step", "start", "reentry", "done"]) {
 test(`another flow's ${event} row does not split the episode (no global progress dedupe)`, () => {
  const extra: Row = event === "facts" ? { facts: { x: "a" } } : event === "step" ? { step: "census", delivered: false } : event === "done" ? { step: "done" } : {};
  const r = run(fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), c.fl("s1", 12, "sb", event, extra), ...stopDiv(c, 13)] }));
  expect(r.attempts.length).toBe(2);
  expect(r.episodes.length).toBe(1);
 });
}

test("another writer's progress on the same flow/hash does not close this writer's episode", () => {
 const fx = fixture({ lanes: [OMP2], rows: (c) => [...startRows(c), ...stopDiv(c, 10, "s1"), c.fl("s2", 11, "sa", "facts", { facts: { x: "a" } }), ...stopDiv(c, 12, "s1")] });
 const r = run(fx);
 expect(r.episodes.length).toBe(1);
 expect(r.episodes[0]!.writer).toBe("s1");
 expect(r.episodes[0]!.attempts.length).toBe(2);
});

test("a reason change is a separate group; an earlier reason continues its still-open group", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), ...actDiv(c, 11, "c1"), ...stopDiv(c, 12)] }));
 expect(r.attempts.length).toBe(3);
 expect(r.episodes.length).toBe(2);
 expect(sizes(r)).toEqual([1, 2]);
 expect(r.episodes.find((e) => e.attempts.length === 2)?.reason).toBe(STOP);
 expect(r.episodes.find((e) => e.attempts.length === 1)?.reason).toBe(act("done"));
});

test("a closing boundary ends every open group: the earlier reason opens a fresh episode afterwards", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), ...actDiv(c, 11, "c1"), c.fl("s1", 12, "sa", "facts", { facts: { x: "a" } }), ...stopDiv(c, 13)] }));
 expect(r.attempts.length).toBe(3);
 expect(r.episodes.length).toBe(3);
});

test("different step names are different episodes; an absent step is its own key, reported as null", () => {
 const r = run(fixture({
  rows: (c) => [...startRows(c), ...stopDiv(c, 10, "s1", "sa", { step: "census" }), ...stopDiv(c, 11, "s1", "sa", { step: "verify" }), ...stopDiv(c, 12, "s1", "sa", { step: undefined }), ...stopDiv(c, 13, "s1", "sa", { step: undefined })],
 }));
 expect(r.attempts.length).toBe(4);
 expect(r.episodes.length).toBe(3);
 expect(r.episodes.find((e) => e.attempts.length === 2)?.step).toBeNull();
});

test("act-out-of-turn reasons for different acts are different groups (exact reason, not reason family)", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), ...actDiv(c, 10, "c1", { other: "done" }), ...actDiv(c, 11, "c2", { other: "verify" }), ...actDiv(c, 12, "c3", { other: "done" })] }));
 expect(r.episodes.length).toBe(2);
 expect(sizes(r)).toEqual([1, 2]);
});

test("byte-identical divergence rows are distinct attempts with distinct ids and locators (no content dedupe)", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), ...stopDiv(c, 10)] }));
 expect(r.attempts.length).toBe(2);
 expect(new Set(r.attempts.map((a) => a.id)).size).toBe(2);
 expect(r.attempts[0]!.locator.byteStart).not.toBe(r.attempts[1]!.locator.byteStart);
 expect(r.attempts[0]!.locator.rowSha256).toBe(r.attempts[1]!.locator.rowSha256);
 expect(r.episodes.length).toBe(1);
});

// ---------------------------------------------------------------- spec review: writerless closers close nothing
for (const [event, extra] of CLOSERS) {
 test(`a writerless ${event} row closes nothing and is reported as an unknown-writer diagnostic`, () => {
  const fx = fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), c.fl("s1", 12, "sa", event, { ...extra, session: undefined }), ...stopDiv(c, 13)] });
  const r = run(fx);
  expect(r.attempts.length).toBe(2);
  expect(r.episodes.length).toBe(1); // the writer's repeated stop stays one episode
  const row = spans(fileOf(fx)).find((s) => s.row?.ts === at(12))!;
  const diags = r.diagnostics.filter((d) => d.rule === "unknown-writer");
  expect(diags.length).toBe(1);
  expect(diags[0]).toMatchObject({ lane: "omp-main", flow: "pack/sa", hash: flowOf(r, "sa").hash, event });
  expect(diags[0]!.locator).toMatchObject({ byteStart: row.start, byteEnd: row.end });
 });
}
