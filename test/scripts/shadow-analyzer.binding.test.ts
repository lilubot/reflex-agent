// SI-1 analyzer: lane / root / hash binding, state from pinned bytes, unverified candidates, summaries. Vocabulary, seam and the RED/mutant protocol: ./shadow-analyzer-fixture.ts. Static author output: nothing here was executed; Main alone runs RED/GREEN.
import { afterAll, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { act, actDiv, cand, type Cand, cleanDirs, codes, type Ctx, ELIGIBLE, fixture, flowOf, type Fx, HERMES, lane, type LaneOpt, OMP, OMP2, type Row, run, sha, startRows, STOP, stopDiv, stopDivOf } from "./shadow-analyzer-fixture";

afterAll(cleanDirs);

// ---------------------------------------------------------------- SI1-b: lane / writer / root / host / hash binding
test("the same flow, hash, writer and call in another host lane stays a separate summary, episode and attempt", () => {
 const fx = fixture({ lanes: [OMP, HERMES], rows: (c) => [...startRows(c), ...stopDiv(c, 10), ...stopDiv(c, 11), ...actDiv(c, 12, "c1")] });
 const r = run(fx, "RIGHT");
 expect(lane(fx, "hermes-main").log.snapshotSha256).toBe(lane(fx, "omp-main").log.snapshotSha256); // identical bytes: only lane/member can separate the ids
 expect(r.flows.filter((f) => f.flow === "pack/sa").length).toBe(2);
 expect(flowOf(r, "sa", "omp-main")).toMatchObject({ attempts: 3, episodes: 2 });
 expect(flowOf(r, "sa", "hermes-main")).toMatchObject({ attempts: 3, episodes: 2 });
 expect(r.episodes.length).toBe(4);
 expect(new Set(r.attempts.map((a) => a.id)).size).toBe(6);
 expect(r.status).toBe(ELIGIBLE);
});

test("a call id reused by another writer in the same lane joins uniquely per (writer, call)", () => {
 const fx = fixture({ lanes: [OMP2], rows: (c) => [...startRows(c, "s1", 1), ...startRows(c, "s2", 5), ...actDiv(c, 10, "c1", { w: "s1" }), ...actDiv(c, 11, "c1", { w: "s2" })] });
 const r = run(fx, "RIGHT");
 expect(r.episodes.length).toBe(2);
 expect(r.attempts.map((a) => a.context.status)).toEqual(["mapped", "mapped"]);
 expect(r.status).toBe(ELIGIBLE);
});

test("rows from another worktree root are excluded and counted, never a violation or attempt of this lane", () => {
 const other = "C:/owned/other-wt";
 const r = run(fixture({
  rows: (c) => [...startRows(c), c.fl("s1", 10, "sa", "block", { delivered: true, step: "census", reason: act("done"), root: other }), c.fl("s1", 11, "sa", "divergence", { step: "census", reason: STOP, root: other })],
 }));
 expect(r.excluded.foreignRoot).toBe(2);
 expect(r.violations).toEqual([]);
 expect(r.attempts).toEqual([]);
 expect(flowOf(r, "sa").rows.block).toBe(0);
 expect(r.status).toBe(ELIGIBLE);
});

test("rows for an enrolled flow key whose flow is not enrolled at all are excluded and counted without effect on status", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), c.fl("s1", 10, "sa", "block", { flow: "pack/zz", hash: "e".repeat(64), delivered: true })] }));
 expect(r.excluded.unenrolledFlow).toBe(1);
 expect(r.violations).toEqual([]);
 expect(r.status).toBe(ELIGIBLE);
});

test("a row for an enrolled flow key under an unpinned hash is counted nowhere in the flow and blocks eligibility", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), c.fl("s1", 10, "sa", "divergence", { step: "census", reason: STOP, hash: "f".repeat(64) })] }));
 expect(codes(r)).toContain("unpinned-hash");
 expect(r.status).toBe("INCOMPLETE");
 expect(flowOf(r, "sa").attempts).toBe(0);
 expect(flowOf(r, "sa").rows.divergence).toBe(0);
});

test("hash identity is over the exact stored bytes: the LF-normalized digest of a CRLF candidate is not pinned", () => {
 const crlf = cand("sc", "shadow", { crlf: true, bom: true });
 const lf = sha(crlf.bytes.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"));
 expect(lf).not.toBe(crlf.hash);
 const good = run(fixture({ flows: [cand("sa", "shadow"), cand("sb", "shadow"), crlf, cand("ax", null)] }));
 expect(flowOf(good, "sc")).toMatchObject({ state: "shadow", hash: crlf.hash });
 expect(good.status).toBe(ELIGIBLE);
 const bad = run(fixture({ flows: [cand("sa", "shadow"), cand("sb", "shadow"), crlf, cand("ax", null)], rows: (c) => [...startRows(c), c.fl("s1", 10, "sc", "start", { hash: lf })] }));
 expect(codes(bad)).toContain("unpinned-hash");
 expect(bad.status).toBe("INCOMPLETE");
});

// ---------------------------------------------------------------- paused-active vs shadow: state comes from the hash's bytes
const STATES: [string, Cand, "shadow" | "active"][] = [
 ["a frontmatter state: shadow line", cand("sa", "shadow"), "shadow"],
 ["no state line (parser default is active)", cand("sa", null), "active"],
 ["an explicit state: active line", cand("sa", "active"), "active"],
 ["a body line reading `state: shadow` outside the frontmatter", cand("sa", null, { bodyState: true }), "active"],
 ["a BOM + CRLF file whose frontmatter says shadow", cand("sa", "shadow", { bom: true, crlf: true }), "shadow"],
];
for (const [name, sa, want] of STATES) {
 test(`state is derived from the pinned bytes: ${name} => ${want}`, () => {
  const r = run(fixture({ flows: [sa, cand("sb", "shadow"), cand("sc", "shadow"), cand("ax", null)] }));
  expect(flowOf(r, "sa").state).toBe(want);
  expect(flowOf(r, "sa").hash).toBe(sa.hash);
 });
}

test("a candidate whose on-disk bytes differ from the preregistered digest is an evidence defect, never classified from those bytes", () => {
 const fx = fixture();
 writeFileSync(join(fx.dir, "flows", "sa.md"), cand("sa", "active").bytes);
 const r = run(fx);
 expect(codes(r)).toContain("candidate-digest-mismatch");
 expect(r.status).toBe("INCOMPLETE");
});

test("divergence under an active-bytes hash (paused-active) is not a shadow attempt, episode, violation or review item", () => {
 const r = run(fixture({
  rows: (c) => [...startRows(c), c.fl("s1", 4, "ax", "start"), ...stopDiv(c, 10, "s1", "ax"), ...actDiv(c, 11, "c1", { id: "ax" })],
 }));
 expect(r.attempts).toEqual([]);
 expect(r.episodes).toEqual([]);
 expect(r.violations).toEqual([]);
 expect(r.pausedActive.length).toBe(2);
 expect(r.pausedActive.every((p) => p.flow === "pack/ax" && p.hash === flowOf(r, "ax").hash)).toBe(true);
 expect(flowOf(r, "ax")).toMatchObject({ state: "active", attempts: 0, episodes: 0, pausedActive: 2 });
 expect(flowOf(r, "sa").pausedActive).toBe(0);
 expect(r.status).toBe(ELIGIBLE);
});

test("the same divergence under the explicit-shadow hash is a shadow attempt, and an identical row under an active hash is not pooled with it", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10, "s1", "sa"), ...stopDiv(c, 11, "s1", "ax")] }));
 expect(r.attempts.map((a) => a.flow)).toEqual(["pack/sa"]);
 expect(r.pausedActive.map((p) => p.flow)).toEqual(["pack/ax"]);
});

test("fewer verified explicit-shadow flows than the cohort minimum leaves admission unmet even with perfect rows", () => {
 const r = run(fixture({ flows: [cand("sa", "shadow"), cand("sb", "shadow"), cand("sc", "active"), cand("ax", null)] }));
 expect(flowOf(r, "sa").state).toBe("shadow");
 expect(flowOf(r, "sc").state).toBe("active");
 expect(r.prerequisites.admission).toBe("unmet");
 expect(r.status).not.toBe(ELIGIBLE);
});

const UNVERIFIED: [string, () => Fx][] = [
 ["its bytes differ from the preregistered digest", () => { const fx = fixture(); writeFileSync(join(fx.dir, "flows", "sa.md"), cand("sa", "active").bytes); return fx; }],
 ["its file is missing", () => { const fx = fixture(); rmSync(join(fx.dir, "flows", "sa.md")); return fx; }],
 ["its pinned bytes are not a flow file", () => {
  const bytes = Buffer.from("plain text, no frontmatter\n");
  return fixture({ flows: [{ id: "sa", key: "pack/sa", bytes, hash: sha(bytes) }, cand("sb", "shadow"), cand("sc", "shadow"), cand("ax", null)] });
 }],
];
for (const [name, build] of UNVERIFIED) {
 test(`an unverified candidate is never given a state: ${name} => unverified`, () => {
  const r = run(build());
  expect(flowOf(r, "sa").state).toBe("unverified");
  expect(flowOf(r, "sb").state).toBe("shadow");
  expect(flowOf(r, "ax").state).toBe("active");
  expect(r.prerequisites.admission).toBe("unmet");
 });
}
test("an unverified candidate's divergence is neither paused-active evidence nor a shadow attempt", () => {
 const fx = fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10, "s1", "sa")] });
 writeFileSync(join(fx.dir, "flows", "sa.md"), cand("sa", "active").bytes);
 const r = run(fx);
 expect(codes(r)).toContain("candidate-digest-mismatch");
 expect(r.pausedActive).toEqual([]);
 expect(r.attempts).toEqual([]);
 expect(flowOf(r, "sa").pausedActive).toBe(0);
 expect(flowOf(r, "sa").attempts).toBe(0);
});
test("an unverified candidate's stop divergence never evaluates a writer's batch: the next verified flow's divergence stays ambiguous", () => {
 const rows = (c: Ctx): Row[] => [...startRows(c), c.stop("s1", 10), stopDivOf(c, 10, "sc"), c.stop("s1", 11), stopDivOf(c, 11, "sa")];
 const control = run(fixture({ rows }), "RIGHT"); // sc verified shadow: its divergence evaluates the first batch, so sa maps to the second stop
 expect(control.attempts.map((a) => a.context.status)).toEqual(["mapped", "mapped"]);
 expect(control.status).toBe(ELIGIBLE);
 const fx = fixture({ rows });
 writeFileSync(join(fx.dir, "flows", "sc.md"), cand("sc", "active").bytes);
 const r = run(fx);
 expect(r.attempts.map((a) => a.flow)).toEqual(["pack/sa"]);
 expect(r.attempts[0]!.context).toMatchObject({ kind: "stop", status: "ambiguous", row: null });
});

// ---------------------------------------------------------------- spec review items 6-9: local input and admission checks
/** A flow file with exactly the given frontmatter lines (no implicit `flow: 1`). */
const rawFlow = (id: string, frontmatter: string[]): Cand => {
 const body = ["## facts", "x: a | b", "", "## census", "when: x=?", "act: command~^tool census", "sets: x", "Run census.", "", "## done", "when: x=a", "terminal: done", "Done.", ""];
 const bytes = Buffer.from(["---", ...frontmatter, "---", ...body].join("\n"), "utf8");
 return { id, key: `pack/${id}`, bytes, hash: sha(bytes) };
};
const NOT_FLOW_ONE: [string, string[]][] = [
 ["there is no flow: line (state: shadow)", ["start: prompt text~begin sa", "state: shadow"]],
 ["there is no flow: line and no state: line", ["start: prompt text~begin sa"]],
 ["the version is flow: 2", ["flow: 2", "start: prompt text~begin sa", "state: shadow"]],
 ["the version is flow: 0", ["flow: 0", "start: prompt text~begin sa", "state: shadow"]],
 ["the flow: value is empty", ["flow:", "start: prompt text~begin sa", "state: shadow"]],
];
for (const [name, frontmatter] of NOT_FLOW_ONE) {
 test(`pinned bytes without frontmatter flow: 1 are never a verified flow: ${name} => unverified`, () => {
  const r = run(fixture({ flows: [rawFlow("sa", frontmatter), cand("sb", "shadow"), cand("sc", "shadow"), cand("ax", null)] }));
  expect(flowOf(r, "sa").state).toBe("unverified");
  expect(codes(r)).toContain("candidate-not-flow");
  expect(r.prerequisites.admission).toBe("unmet"); // only sb and sc are verified shadow flows
 });
}
test("guard (already true before the fix): state parsing needs flow: 1 and nothing else: key order is free and start: is not required", () => {
 const r = run(fixture({ flows: [rawFlow("sa", ["state: shadow", "flow: 1"]), cand("sb", "shadow"), cand("sc", "shadow"), cand("ax", null)] }));
 expect(flowOf(r, "sa").state).toBe("shadow");
 expect(codes(r)).not.toContain("candidate-not-flow");
});

// ---------------------------------------------------------------- quality review: delimiter-free summary keys
test("lane x flow summaries never alias across NUL-bearing identities: lane a\\0b + flow c and lane a + flow b\\0c stay four summaries", () => {
 const fa: Cand = { ...cand("fa", "shadow"), key: "c" };
 const fb: Cand = { ...cand("fb", "shadow"), key: "b\u0000c" };
 const lanes: LaneOpt[] = [{ ...OMP, id: "a\u0000b", file: "lane-1" }, { ...OMP, id: "a", file: "lane-2" }];
 const fx = fixture({ flows: [fa, fb], lanes, rows: (c) => [c.fl("s1", 1, "fa", "start", { flow: "c" }), c.fl("s1", 2, "fb", "start", { flow: "b\u0000c" })] });
 const r = run(fx);
 expect(r.flows.length).toBe(4);
 for (const l of lanes) {
  for (const f of [fa, fb]) {
   const s = r.flows.find((x) => x.lane === l.id && x.flow === f.key);
   expect(s).toBeDefined();
   expect(s!.rows.start).toBe(1);
  }
 }
});
