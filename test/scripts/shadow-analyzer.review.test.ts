// SI-1 analyzer: locators, reviews, snapshot-bound ids. Vocabulary, seam and the RED/mutant protocol: ./shadow-analyzer-fixture.ts. Static author output: nothing here was executed; Main alone runs RED/GREEN.
import { afterAll, expect, test } from "bun:test";
import { act, actDiv, type Attempt, cleanDirs, codes, type Ctx, ELIGIBLE, fileOf, fixture, flowOf, type Fx, lane, type Locator, reseal, type Result, type Row, run, sha, spans, startRows, STOP, stopDiv } from "./shadow-analyzer-fixture";

afterAll(cleanDirs);

// ---------------------------------------------------------------- review locators
test("every raw attempt is locatable: member, global line, exact row bytes, row digest, snapshot digest, writer, call", () => {
 const fx = fixture({ rows: (c) => [...startRows(c), ...actDiv(c, 10, "c1")] });
 const r = run(fx);
 expect(r.attempts.length).toBe(1);
 const f = fileOf(fx);
 const row = spans(f).find((s) => s.row?.event === "divergence")!;
 const a = r.attempts[0]!;
 expect(a).toMatchObject({ lane: "omp-main", writer: "s1", call: "c1", flow: "pack/sa", hash: flowOf(r, "sa").hash, step: "census", reason: act("done") });
 expect(a.locator).toMatchObject({ member: "logs/omp-main.jsonl", line: row.line, byteStart: row.start, byteEnd: row.end });
 expect(a.locator.line).toBeGreaterThan(1); // global to the file, not relative to the window
 expect(a.locator.rowSha256).toBe(sha(f.subarray(row.start, row.end)));
 expect(a.locator.snapshotSha256).toBe(lane(fx).log.snapshotSha256);
 expect(JSON.parse(f.subarray(a.locator.byteStart, a.locator.byteEnd).toString("utf8")).reason).toBe(act("done"));
});

test("with no review an episode is UNDECIDABLE and the review prerequisite is unmet", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10)] }));
 expect(r.status).toBe("UNDECIDABLE");
 expect(r.prerequisites.review).toBe("unmet");
});

test("a RIGHT review covering every attempt of every episode is the only way an episode stops blocking eligibility", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), ...stopDiv(c, 11), ...actDiv(c, 12, "c1")] }), "RIGHT");
 expect(r.episodes.length).toBe(2);
 expect(r.status).toBe(ELIGIBLE);
 expect(r.prerequisites.review).toBe("met");
});

test("a WRONG review makes the window NOT_CLEAN", () => {
 expect(run(fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10)] }), "WRONG").status).toBe("NOT_CLEAN");
});

test("a reviewer's UNDECIDABLE decision leaves the window UNDECIDABLE", () => {
 expect(run(fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10)] }), "UNDECIDABLE").status).toBe("UNDECIDABLE");
});

test("grouping never launders attempts: a review that omits one attempt of an episode does not clear it", () => {
 const fx = fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), ...stopDiv(c, 11)] });
 const first = run(fx);
 expect(first.episodes.length).toBe(1);
 fx.input.reviews = [{ episode: first.episodes[0]!.id, decision: "RIGHT", attempts: [first.episodes[0]!.attempts[0]!] }];
 const r = run(fx);
 expect(r.status).toBe("UNDECIDABLE");
 expect(r.prerequisites.review).toBe("unmet");
});

test("a review for an episode that is not in this snapshot is rejected, and the real episode stays unreviewed", () => {
 const fx = fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10)] });
 fx.input.reviews = [{ episode: "0".repeat(64), decision: "RIGHT", attempts: ["0".repeat(64)] }];
 const r = run(fx);
 expect(codes(r)).toContain("review-unknown-episode");
 expect(r.status).not.toBe(ELIGIBLE);
});

test("review ids are bound to file position: a review of an earlier snapshot does not carry over after the prefix shifts", () => {
 const rows = (c: Ctx): Row[] => [...startRows(c), ...stopDiv(c, 10)];
 const a = fixture({ rows });
 const ra = run(a, "RIGHT");
 expect(ra.status).toBe(ELIGIBLE);
 const b = fixture({ rows, baseline: (c) => [c.prompt("s0", -6), c.prompt("s0", -5)] });
 b.input.reviews = a.input.reviews;
 const rb = run(b);
 expect(codes(rb)).toContain("review-unknown-episode");
 expect(rb.status).not.toBe(ELIGIBLE);
});

// ---------------------------------------------------------------- ids bind the covered snapshot digest
const withText = (baseline: string, slice: string): Fx => fixture({
 baseline: (c) => [c.prompt("s0", -5, { text: baseline })],
 rows: (c) => [...startRows(c), c.prompt("s1", 9, { text: slice }), ...stopDiv(c, 10)],
});
/** Same lane, member, line/byte position and exact attempt row in both; only another covered byte differs. Reviews of `a` are replayed on `b`. */
function replayOnOtherSnapshot(a: Fx, b: Fx): { ra: Result; rb: Result } {
 const ra = run(a, "RIGHT");
 expect(ra.status).toBe(ELIGIBLE);
 expect(ra.attempts.length).toBe(1);
 expect(lane(b).log.end).toBe(lane(a).log.end);
 expect(lane(b).log.snapshotSha256).not.toBe(lane(a).log.snapshotSha256);
 b.input.reviews = structuredClone(a.input.reviews);
 const rb = run(b);
 expect(rb.attempts.length).toBe(1);
 expect(rb.attempts[0]!.locator).toMatchObject({ member: ra.attempts[0]!.locator.member, line: ra.attempts[0]!.locator.line, byteStart: ra.attempts[0]!.locator.byteStart, byteEnd: ra.attempts[0]!.locator.byteEnd, rowSha256: ra.attempts[0]!.locator.rowSha256 });
 return { ra, rb };
}

test("attempt and episode ids bind the covered snapshot digest: a same-length baseline edit invalidates earlier reviews", () => {
 const { ra, rb } = replayOnOtherSnapshot(withText("aaaaaaaa", "xxxx"), withText("bbbbbbbb", "xxxx"));
 expect(rb.attempts[0]!.id).not.toBe(ra.attempts[0]!.id);
 expect(rb.episodes[0]!.id).not.toBe(ra.episodes[0]!.id);
 expect(codes(rb)).toContain("review-unknown-episode");
 expect(rb.status).not.toBe(ELIGIBLE);
});

test("attempt and episode ids bind the covered snapshot digest: a same-length edit of another covered row invalidates earlier reviews", () => {
 const { ra, rb } = replayOnOtherSnapshot(withText("aaaaaaaa", "xxxx"), withText("aaaaaaaa", "yyyy"));
 expect(rb.attempts[0]!.id).not.toBe(ra.attempts[0]!.id);
 expect(rb.episodes[0]!.id).not.toBe(ra.episodes[0]!.id);
 expect(codes(rb)).toContain("review-unknown-episode");
 expect(rb.status).not.toBe(ELIGIBLE);
});

test("ids do not bind the evidence directory or bytes beyond the covered end: an identical snapshot keeps its reviews", () => {
 const a = withText("aaaaaaaa", "xxxx");
 const ra = run(a, "RIGHT");
 expect(ra.status).toBe(ELIGIBLE);
 const b = fixture({
  baseline: (c) => [c.prompt("s0", -5, { text: "aaaaaaaa" })],
  rows: (c) => [...startRows(c), c.prompt("s1", 9, { text: "xxxx" }), ...stopDiv(c, 10)],
  tail: (c) => [c.prompt("s1", 90, { text: "later" })],
 });
 expect(b.dir).not.toBe(a.dir);
 expect(lane(b).log.snapshotSha256).toBe(lane(a).log.snapshotSha256);
 b.input.reviews = structuredClone(a.input.reviews);
 const rb = run(b);
 expect(rb.attempts.map((x) => x.id)).toEqual(ra.attempts.map((x) => x.id));
 expect(rb.episodes.map((x) => x.id)).toEqual(ra.episodes.map((x) => x.id));
 expect(rb.defects).toEqual([]);
 expect(rb.status).toBe(ELIGIBLE);
});

test("two conflicting decisions for one episode are a review defect, never resolved by order", () => {
 const fx = fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10)] });
 const first = run(fx);
 expect(first.episodes.length).toBe(1);
 const e = first.episodes[0]!;
 fx.input.reviews = [
  { episode: e.id, decision: "RIGHT", attempts: [...e.attempts] },
  { episode: e.id, decision: "WRONG", attempts: [...e.attempts] },
 ];
 const r = run(fx);
 expect(codes(r)).toContain("review-conflict");
 expect(r.status).not.toBe(ELIGIBLE);
});

// ---------------------------------------------------------------- quality review: locators are bytes over a raw log (multibyte UTF-8, CRLF rows)
test("locators are byte offsets over the raw log: multibyte text and CRLF row endings keep line, start/end, the CR byte, row digest and joined rows exact", () => {
 const text = "héllo — 日本語 🎉";
 const fx = fixture({
  baseline: (c) => [c.prompt("s0", -5, { text }), c.prompt("s0", -4, { text })],
  rows: (c) => [
   ...startRows(c), c.prompt("s1", 9, { text }), ...stopDiv(c, 10),
   c.tool("s1", 11, "c1", { command: `tool census ${text}` }),
   c.fl("s1", 11, "sb", "divergence", { step: "census", reason: act("done"), call: "c1" }),
  ],
 });
 const crlf = (b: Buffer): Buffer => Buffer.from(b.toString("utf8").replace(/\n/g, "\r\n"), "utf8");
 const raw = fileOf(fx);
 const head = crlf(raw.subarray(0, lane(fx).log.start));
 const body = crlf(raw.subarray(lane(fx).log.start, lane(fx).log.end));
 reseal(fx, "omp-main", Buffer.concat([head, body]), head.length, head.length + body.length);
 const file = fileOf(fx);
 expect(file.length).toBeGreaterThan(file.toString("utf8").length); // multibyte: a byte offset is never a character offset
 expect(file.includes(Buffer.from("\r\n"))).toBe(true);

 const r = run(fx, "RIGHT");
 expect(r.defects).toEqual([]);
 expect(r.status).toBe(ELIGIBLE);
 expect(r.attempts.length).toBe(2);

 const rows = spans(file);
 const exact = (loc: Locator, s: { start: number; end: number; line: number }): void => {
  expect(loc).toMatchObject({ member: "logs/omp-main.jsonl", line: s.line, byteStart: s.start, byteEnd: s.end });
  expect(file[loc.byteEnd - 1]).toBe(0x0d); // the CR belongs to the row: byteEnd excludes only the LF
  expect(file[loc.byteEnd]).toBe(0x0a);
  expect(loc.rowSha256).toBe(sha(file.subarray(s.start, s.end)));
  expect(loc.rowSha256).not.toBe(sha(file.subarray(s.start, s.end - 1)));
  expect(file.subarray(0, s.start).toString("utf8").length).toBeLessThan(s.start); // not a character offset
  expect(loc.snapshotSha256).toBe(sha(file.subarray(0, lane(fx).log.end)));
 };
 const attemptOf = (reason: string): Attempt => r.attempts.find((a) => a.reason === reason)!;
 const divergenceOf = (reason: string) => rows.find((s) => s.row?.event === "divergence" && s.row?.reason === reason)!;
 const rowOf = (kind: string) => rows.find((s) => s.row?.kind === kind)!;
 exact(attemptOf(STOP).locator, divergenceOf(STOP));
 exact(attemptOf(STOP).context.row!, rowOf("stop"));
 exact(attemptOf(act("done")).locator, divergenceOf(act("done")));
 exact(attemptOf(act("done")).context.row!, rowOf("tool"));
});
