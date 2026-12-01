// SI-1 analyzer: window binding, exposure, elapsed, preregistered thresholds. Vocabulary, seam and the RED/mutant protocol: ./shadow-analyzer-fixture.ts. Static author output: nothing here was executed; Main alone runs RED/GREEN.
import { afterAll, expect, test } from "bun:test";
import { act, cleanDirs, codes, type Ctx, DAY, ELIGIBLE, fixture, flowOf, type Fx, OMP2, type Row, run, startRows, stopDiv, T0, T1, WEEK } from "./shadow-analyzer-fixture";

afterAll(cleanDirs);

// ---------------------------------------------------------------- window binding, exposure, elapsed: absence and history are not exposure
test("a never-started enrolled candidate is present with zero exposure and keeps the window from being eligible", () => {
 const r = run(fixture({ rows: (c) => startRows(c).slice(0, 2) }));
 expect(r.flows.length).toBe(4);
 expect(flowOf(r, "sc")).toMatchObject({ state: "shadow", attempts: 0, episodes: 0, startSessions: 0 });
 expect(flowOf(r, "sc").rows.start).toBe(0);
 expect(r.prerequisites.exposure).toBe("unmet");
 expect(r.status).not.toBe(ELIGIBLE);
});

test("an empty covered slice is not clean: zero rows never satisfy exposure, while every other prerequisite is judged on its own evidence", () => {
 const r = run(fixture({ rows: () => [] }));
 expect(r.flows.length).toBe(4);
 expect(r.flows.every((f) => f.startSessions === 0 && f.rows.start === 0)).toBe(true);
 expect(r.violations).toEqual([]);
 expect(r.prerequisites).toEqual({ admission: "met", capture: "met", elapsed: "met", exposure: "unmet", review: "met" });
 expect(r.status).not.toBe(ELIGIBLE);
});

test("a start row before the covered slice is baseline context only and never satisfies exposure", () => {
 const r = run(fixture({
  baseline: (c) => [c.prompt("s0", -5), c.fl("s1", -4, "sc", "start")],
  rows: (c) => startRows(c).slice(0, 2),
 }));
 expect(flowOf(r, "sc").rows.start).toBe(0);
 expect(flowOf(r, "sc").startSessions).toBe(0);
 expect(r.prerequisites.exposure).toBe("unmet");
 expect(r.status).not.toBe(ELIGIBLE);
});

test("baseline rows before the slice contribute no attempts, violations or counts", () => {
 const r = run(fixture({
  baseline: (c) => [c.prompt("s0", -5), c.fl("s1", -4, "sa", "start"), c.fl("s1", -3, "sa", "block", { step: "census", delivered: true, reason: act("done") }), ...stopDiv(c, -2)],
 }));
 expect(r.violations).toEqual([]);
 expect(r.attempts).toEqual([]);
 expect(flowOf(r, "sa").rows.start).toBe(1);
 expect(flowOf(r, "sa").rows.block).toBe(0);
 expect(r.status).toBe(ELIGIBLE);
});

test("rows appended after the covered end offset are outside the window and ignored", () => {
 const r = run(fixture({ tail: (c) => [c.fl("s1", 90, "sa", "block", { step: "census", delivered: true, reason: act("done") }), ...stopDiv(c, 91)] }));
 expect(r.violations).toEqual([]);
 expect(r.attempts).toEqual([]);
 expect(r.defects).toEqual([]);
 expect(r.status).toBe(ELIGIBLE);
});

test("exposure floors are per shadow flow: minStarts and minSessions are both enforced and counted inside the slice only", () => {
 const one = fixture();
 one.input.prereg.exposure = { minStarts: 2, minSessions: 1 };
 const r1 = run(one);
 expect(flowOf(r1, "sa").startSessions).toBe(1);
 expect(flowOf(r1, "sa").rows.start).toBe(1);
 expect(r1.prerequisites.exposure).toBe("unmet");
 const sessions = fixture();
 sessions.input.prereg.exposure = { minStarts: 1, minSessions: 2 };
 const r2 = run(sessions);
 expect(flowOf(r2, "sa").startSessions).toBe(1);
 expect(r2.prerequisites.exposure).toBe("unmet");
 const two = fixture({ lanes: [OMP2], rows: (c) => [...startRows(c, "s1", 1), ...startRows(c, "s2", 5)] });
 two.input.prereg.exposure = { minStarts: 2, minSessions: 2 };
 const r = run(two);
 expect(flowOf(r, "sa")).toMatchObject({ startSessions: 2 });
 expect(flowOf(r, "sa").rows.start).toBe(2);
 expect(r.prerequisites.exposure).toBe("met");
 expect(r.status).toBe(ELIGIBLE);
});

test("elapsed eligibility needs both independent receipts, and row timestamps spanning the whole week do not stand in for them", () => {
 const rows = (c: Ctx): Row[] => [...startRows(c), c.prompt("s1", 5000)];
 const ok = run(fixture({ rows }));
 expect(ok.prerequisites.elapsed).toBe("met");
 for (const mutate of [
  (fx: Fx) => { fx.input.snapshot.receipts!.t0 = null; },
  (fx: Fx) => { fx.input.snapshot.receipts!.t1 = null; },
  (fx: Fx) => { delete fx.input.snapshot.receipts; },
  (fx: Fx) => { fx.input.snapshot.receipts!.t1 = T1 - 1; },
  (fx: Fx) => { fx.input.prereg.window.t1 = T0 + WEEK - 1; fx.input.snapshot.receipts!.t1 = T0 + WEEK - 1; },
 ]) {
  const fx = fixture({ rows });
  mutate(fx);
  const r = run(fx);
  expect(r.prerequisites.elapsed).toBe("unmet");
  expect(r.status).not.toBe(ELIGIBLE);
 }
});

// ---------------------------------------------------------------- spec review of f6a8e3f3: elapsed binding
const SHIFTED: [string, number, number][] = [
 ["the whole week shifted one day later", T0 + DAY, T1 + DAY],
 ["the whole week shifted one day earlier", T0 - DAY, T1 - DAY],
 ["T0 one millisecond early (a longer duration)", T0 - 1, T1],
 ["T1 one millisecond late (a longer duration)", T0, T1 + 1],
];
for (const [name, t0, t1] of SHIFTED) {
 test(`elapsed is bound to the preregistered week, not just its length: ${name} is rejected`, () => {
  expect(run(fixture()).prerequisites.elapsed).toBe("met"); // control: the exact preregistered receipts qualify
  const fx = fixture();
  fx.input.snapshot.receipts = { t0, t1 };
  const r = run(fx);
  expect(r.prerequisites.elapsed).toBe("unmet");
  expect(r.status).not.toBe(ELIGIBLE);
 });
}

const BAD_COUNTS = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY];
const FLOORS: [string, (fx: Fx, v: number) => void][] = [
 ["exposure.minStarts", (fx, v) => { fx.input.prereg.exposure.minStarts = v; }],
 ["exposure.minSessions", (fx, v) => { fx.input.prereg.exposure.minSessions = v; }],
 ["cohort.minAdmitted", (fx, v) => { fx.input.prereg.cohort.minAdmitted = v; }],
];
for (const [name, set] of FLOORS) {
 test(`a count floor that is negative, non-integer or non-finite is invalid input: ${name}`, () => {
  for (const v of BAD_COUNTS) {
   const fx = fixture();
   set(fx, v);
   const r = run(fx);
   expect(codes(r)).toContain("prereg-invalid");
   expect(r.status).toBe("INCOMPLETE");
  }
 });
}

test("a zero exposure floor never makes a vacuous week eligible: no start rows at all", () => {
 const fx = fixture({ rows: () => [] });
 fx.input.prereg.exposure = { minStarts: 0, minSessions: 0 };
 const r = run(fx);
 expect(r.prerequisites.exposure).toBe("unmet");
 expect(r.status).not.toBe(ELIGIBLE);
});
test("a zero exposure floor never makes a vacuous week eligible: one shadow flow never started", () => {
 const fx = fixture({ rows: (c) => startRows(c).slice(0, 2) });
 fx.input.prereg.exposure = { minStarts: 0, minSessions: 0 };
 const r = run(fx);
 expect(flowOf(r, "sc").rows.start).toBe(0);
 expect(r.prerequisites.exposure).toBe("unmet");
 expect(r.status).not.toBe(ELIGIBLE);
});
test("guard (already true before the fix): zero floors are valid input, so a week where every shadow flow started is not rejected for them", () => {
 const fx = fixture();
 fx.input.prereg.exposure = { minStarts: 0, minSessions: 0 };
 const r = run(fx);
 expect(codes(r)).not.toContain("prereg-invalid");
 expect(r.prerequisites.exposure).toBe("met");
 expect(r.status).toBe(ELIGIBLE);
});
test("guard (already true before the fix): a single zero floor with no start rows is still unmet", () => {
 for (const exposure of [{ minStarts: 0, minSessions: 1 }, { minStarts: 1, minSessions: 0 }]) {
  const fx = fixture({ rows: () => [] });
  fx.input.prereg.exposure = exposure;
  expect(run(fx).prerequisites.exposure).toBe("unmet");
 }
});

const BAD_DURATIONS: [string, number, number, number][] = [
 ["zero duration, floor 0", T0, T0, 0],
 ["zero duration, negative floor", T0, T0, -1],
 ["negative duration, negative floor", T1, T0, -2 * WEEK],
];
for (const [name, t0, t1, minMs] of BAD_DURATIONS) {
 test(`elapsed needs a positive duration even when the receipts equal the preregistered endpoints: ${name}`, () => {
  const fx = fixture();
  fx.input.prereg.window = { t0, t1, minMs };
  fx.input.snapshot.receipts = { t0, t1 };
  const r = run(fx);
  expect(r.prerequisites.elapsed).toBe("unmet");
  expect(r.status).not.toBe(ELIGIBLE);
 });
}

// ---------------------------------------------------------------- spec final report: the elapsed threshold and the cohort floor are positive
for (const minMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
 test(`the elapsed threshold must be a positive finite duration: window.minMs ${minMs} is invalid input and never satisfies elapsed`, () => {
  const fx = fixture();
  fx.input.prereg.window.minMs = minMs;
  const r = run(fx);
  expect(codes(r)).toContain("prereg-invalid");
  expect(r.prerequisites.elapsed).toBe("unmet");
  expect(r.status).not.toBe(ELIGIBLE);
 });
}
test("cohort.minAdmitted must be a positive integer: zero is invalid input and an empty cohort never reaches ELIGIBLE", () => {
 const fx = fixture();
 fx.input.prereg.cohort.minAdmitted = 0;
 const r = run(fx);
 expect(codes(r)).toContain("prereg-invalid");
 expect(r.prerequisites.admission).toBe("unmet");
 expect(r.status).toBe("INCOMPLETE");
});
