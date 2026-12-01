// SI-1 analyzer: torn / changed / missing evidence, precedence, hostile input, duplicates, resources. Vocabulary, seam and the RED/mutant protocol: ./shadow-analyzer-fixture.ts. Static author output: nothing here was executed; Main alone runs RED/GREEN.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { act, analyzer, at, cleanDirs, codes, cov, type Ctx, ELIGIBLE, fileOf, fixture, type Fx, HERMES, lane, logPath, OMP, patch, reseal, type Result, type Row, run, setWindow, spans, startRows, STOP, stopDiv, T1, windowLines } from "./shadow-analyzer-fixture";

afterAll(cleanDirs);

// ---------------------------------------------------------------- SI1-d / SI1-e: torn, missing, changed evidence => INCOMPLETE; absence is never clean
const rowsWithDiv = (c: Ctx): Row[] => [...startRows(c), ...stopDiv(c, 10)];

const BAD: [string, string, () => Fx][] = [
 ["the log member is missing", "missing-log", () => { const fx = fixture(); rmSync(logPath(fx)); return fx; }],
 ["the log member is a directory, not a regular file", "not-regular-file", () => { const fx = fixture(); rmSync(logPath(fx)); mkdirSync(logPath(fx)); return fx; }],
 ["the log member escapes the evidence root", "member-outside-root", () => { const fx = fixture(); lane(fx).log.member = "../escaped.jsonl"; return fx; }],
 ["the file shrank below the covered end", "snapshot-shrunk", () => { const fx = fixture(); writeFileSync(logPath(fx), fileOf(fx).subarray(0, lane(fx).log.end - 20)); return fx; }],
 ["a baseline (prefix) byte changed", "prefix-changed", () => { const fx = fixture(); patch(fx, "baseline context", "baseline CONTEXT"); return fx; }],
 ["a byte inside the covered slice changed", "snapshot-digest-mismatch", () => { const fx = fixture(); patch(fx, '"session":"s1"', '"session":"s2"', lane(fx).log.start); return fx; }],
 ["the end offset falls inside a row", "offset-not-row-aligned", () => { const fx = fixture({ rows: rowsWithDiv }); const f = fileOf(fx); const rs = spans(f); reseal(fx, "omp-main", f, lane(fx).log.start, rs[rs.length - 1]!.start + 10); return fx; }],
 ["the start offset falls inside a row", "offset-not-row-aligned", () => { const fx = fixture(); const f = fileOf(fx); const first = spans(f).find((s) => s.start >= lane(fx).log.start)!; reseal(fx, "omp-main", f, first.start + 5, lane(fx).log.end); return fx; }],
 ["the final covered row is valid JSON but unterminated (a write in progress)", "torn-row", () => { const fx = fixture(); const f = fileOf(fx); reseal(fx, "omp-main", f.subarray(0, f.length - 1), lane(fx).log.start, f.length - 1); return fx; }],
 ["the final covered row is torn JSON", "torn-row", () => { const fx = fixture(); const f = Buffer.concat([fileOf(fx), Buffer.from('{"ts":1,"kind":"flo')]); reseal(fx, "omp-main", f, lane(fx).log.start, f.length); return fx; }],
 ["a covered row is not JSON", "invalid-row", () => { const fx = fixture(); setWindow(fx, [...windowLines(fx), "{not json"]); return fx; }],
 ["a covered row has an unknown kind", "invalid-row", () => { const fx = fixture(); setWindow(fx, [...windowLines(fx), JSON.stringify({ ts: at(9), kind: "mystery" })]); return fx; }],
 ["a covered flow row has an unknown event", "invalid-row", () => { const fx = fixture(); setWindow(fx, [...windowLines(fx), JSON.stringify({ ts: at(9), kind: "flow", flow: "pack/sa", hash: "a".repeat(64), event: "teleport" })]); return fx; }],
 ["a covered flow row has no hash", "invalid-row", () => { const fx = fixture(); setWindow(fx, [...windowLines(fx), JSON.stringify({ ts: at(9), kind: "flow", flow: "pack/sa", event: "start", session: "s1", root: OMP.root })]); return fx; }],
 ["a covered row has no ts", "invalid-row", () => { const fx = fixture(); setWindow(fx, [...windowLines(fx), JSON.stringify({ kind: "prompt", text: "x", session: "s1", root: OMP.root })]); return fx; }],
 ["a covered row is not valid UTF-8", "invalid-utf8", () => { const fx = fixture(); const f = Buffer.concat([fileOf(fx), Buffer.from([0xff, 0xfe, 0x0a])]); reseal(fx, "omp-main", f, lane(fx).log.start, f.length); return fx; }],
 ["a divergence row has ts 0 (broken clock): surfaced, not dropped", "timestamp-invalid", () => fixture({ rows: (c) => [...startRows(c), c.fl("s1", 10, "sa", "divergence", { step: "census", reason: STOP, ts: 0 })] })],
 ["a covered row is stamped before T0", "timestamp-invalid", () => fixture({ rows: (c) => [...startRows(c), c.prompt("s1", -1)] })],
 ["a covered row is stamped after T1", "timestamp-invalid", () => fixture({ rows: (c) => [...startRows(c), c.prompt("s1", 0, { ts: T1 + 1 })] })],
 ["the snapshot schema is unknown", "unknown-schema", () => { const fx = fixture(); fx.input.snapshot.schema = 2; return fx; }],
 ["the preregistration schema is unknown", "unknown-schema", () => { const fx = fixture(); fx.input.prereg.schema = 2; return fx; }],
 ["the loaded inventory is missing", "inventory-missing", () => { const fx = fixture(); cov(fx).inventory = null; return fx; }],
 ["the whole coverage receipt is missing", "inventory-missing", () => { const fx = fixture(); delete lane(fx).coverage; return fx; }],
 ["the inventory omits an enrolled flow", "inventory-mismatch", () => { const fx = fixture(); cov(fx).inventory?.pop(); return fx; }],
 ["the inventory names another hash for a flow", "inventory-mismatch", () => { const fx = fixture(); cov(fx).inventory![0]!.hash = "b".repeat(64); return fx; }],
 ["the inventory records another state for a flow", "inventory-mismatch", () => { const fx = fixture(); cov(fx).inventory![0]!.state = "active"; return fx; }],
 ["the inventory lists a flow nobody enrolled", "inventory-mismatch", () => { const fx = fixture(); cov(fx).inventory!.push({ flow: "pack/zz", hash: "c".repeat(64), state: "shadow" }); return fx; }],
 ["the inventory lists a flow twice", "inventory-duplicate", () => { const fx = fixture(); cov(fx).inventory!.push({ ...cov(fx).inventory![0]! }); return fx; }],
 ["no writer is enrolled for the lane", "writer-missing", () => { const fx = fixture(); cov(fx).writers = []; return fx; }],
 ["an enrolled writer has no terminal checkpoint", "terminal-missing", () => { const fx = fixture(); cov(fx).writers[0]!.terminal = false; return fx; }],
 ["an enrolled writer's terminal flag is absent", "terminal-missing", () => { const fx = fixture(); delete cov(fx).writers[0]!.terminal; return fx; }],
 ["a declared lane has no snapshot entry", "lane-missing", () => { const fx = fixture(); fx.input.snapshot.lanes = []; return fx; }],
 ["a lane appears twice in the snapshot", "lane-duplicate", () => { const fx = fixture(); fx.input.snapshot.lanes.push(structuredClone(lane(fx))); return fx; }],
 ["the snapshot carries a lane nobody declared", "lane-undeclared", () => { const fx = fixture(); const extra = structuredClone(lane(fx)); extra.id = "ghost"; fx.input.snapshot.lanes.push(extra); return fx; }],
 ["an unenrolled writer produced pinned flow rows", "unenrolled-writer", () => fixture({ rows: (c) => [...startRows(c), c.fl("s9", 10, "sa", "start")] })],
 ["a pinned flow row has no root", "root-missing", () => fixture({ rows: (c) => [...startRows(c), c.fl("s1", 10, "sa", "divergence", { step: "census", reason: STOP, root: undefined })] })],
];
for (const [name, code, build] of BAD) {
 test(`INCOMPLETE (${code}) when ${name}`, () => {
  const r = run(build());
  expect(r.status).toBe("INCOMPLETE");
  expect(codes(r)).toContain(code);
  expect(r.coverageBasis).toBe("trusted-distilled-receipt"); // every result says its coverage is a trusted receipt, never SI-2 proof
 });
}

test("a changed byte inside the slice is reported as a digest mismatch, not as a changed prefix", () => {
 const fx = fixture();
 patch(fx, '"session":"s1"', '"session":"s2"', lane(fx).log.start);
 const c = codes(run(fx));
 expect(c).toContain("snapshot-digest-mismatch");
 expect(c).not.toContain("prefix-changed");
});

test("a row with ts 0 stays in the attempts: timestamp anomalies are surfaced, not silently dropped to look clean", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), c.fl("s1", 10, "sa", "divergence", { step: "census", reason: STOP, ts: 0 })] }));
 expect(r.attempts.length).toBe(1);
 expect(r.status).toBe("INCOMPLETE");
});

test("reviews cannot repair an evidence defect", () => {
 const fx = BAD.find((b) => b[1] === "torn-row")![2]();
 const r = run(fx, "RIGHT");
 expect(codes(r)).toContain("torn-row");
 expect(r.status).toBe("INCOMPLETE");
});

test("precedence: an objective shadow violation is NOT_CLEAN even when the evidence is also defective", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), c.fl("s1", 10, "sa", "block", { step: "census", delivered: true, reason: act("done"), call: "c1" }), c.fl("s1", 11, "sa", "start", { ts: 0 })] }));
 expect(codes(r)).toContain("timestamp-invalid");
 expect(r.status).toBe("NOT_CLEAN");
});

test("every independent defect is retained next to a violation: precedence orders the status, it never drops findings", () => {
 const fx = fixture({
  rows: (c) => [
   ...startRows(c), ...stopDiv(c, 10),
   c.fl("s1", 11, "sa", "block", { step: "census", delivered: true, reason: act("done"), call: "c1" }),
   c.fl("s1", 12, "sb", "start", { ts: 0 }),
   c.fl("s1", 13, "sc", "divergence", { step: "census", reason: STOP, hash: "f".repeat(64) }),
  ],
 });
 cov(fx).inventory = null;
 cov(fx).writers[0]!.terminal = false;
 const r = run(fx);
 expect(r.status).toBe("NOT_CLEAN");
 for (const code of ["timestamp-invalid", "unpinned-hash", "inventory-missing", "terminal-missing"]) expect(codes(r)).toContain(code);
 expect(r.violations.map((v) => v.rule)).toContain("block");
 expect(r.attempts.length).toBe(1);
 expect(r.episodes.length).toBe(1);
 expect(r.prerequisites.capture).toBe("unmet");
 expect(r.prerequisites.review).toBe("unmet");
});

test("precedence: an evidence defect outranks an unreviewed episode", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), c.fl("s1", 11, "sb", "start", { ts: 0 })] }));
 expect(r.episodes.length).toBe(1);
 expect(r.status).toBe("INCOMPLETE");
});

test("precedence: an objective violation outranks an unreviewed episode (NOT_CLEAN over UNDECIDABLE)", () => {
 const block = (c: Ctx): Row => c.fl("s1", 11, "sa", "block", { step: "census", delivered: true, reason: act("done"), call: "c1" });
 const r = run(fixture({ rows: (c) => [...startRows(c), ...stopDiv(c, 10), block(c)] }));
 expect(r.defects).toEqual([]);
 expect(r.episodes.length).toBe(1);
 expect(r.prerequisites.review).toBe("unmet");
 expect(r.status).toBe("NOT_CLEAN");
});

test("precedence: a WRONG episode outranks an unresolved conflict attribution (NOT_CLEAN over UNDECIDABLE)", () => {
 const r = run(fixture({ rows: (c) => [...startRows(c), c.fl("s1", 4, "ax", "start"), ...stopDiv(c, 10), c.fl("s1", 12, "sa", "conflict", { reason: "blocked by pack/ax", call: "c1" })] }), "WRONG");
 expect(r.diagnostics.map((d) => d.attribution)).toEqual(["unresolved"]);
 expect(r.violations).toEqual([]);
 expect(r.defects).toEqual([]);
 expect(r.status).toBe("NOT_CLEAN");
});

test("an unreadable lane still yields a structured result: every candidate stays enrolled with zero rows", () => {
 const fx = fixture();
 rmSync(logPath(fx));
 const r = run(fx);
 expect(r.flows.length).toBe(4);
 expect(r.flows.every((f) => f.attempts === 0 && f.startSessions === 0)).toBe(true);
 expect(r.status).toBe("INCOMPLETE");
});

// ---------------------------------------------------------------- quality review: hostile input, duplicates and resources
const blockRow = (c: Ctx): Row => c.fl("s1", 20, "sa", "block", { step: "census", delivered: true, reason: act("done"), call: "c1" });

const BAD_WRITERS: [string, unknown][] = [
 ["a writer whose toString is not callable", { toString: null }],
 ["a writer object with no usable primitive form", { toString: 1, valueOf: 1 }],
];
/** [where the violation is relative to the malformed lane in analysis order, malformed lane, violating lane]; lanes are analyzed in code-unit id order. */
const WHERE = [["before", "omp-main", "hermes-main"], ["after", "hermes-main", "omp-main"]] as const;
for (const [name, bad] of BAD_WRITERS) {
 for (const [where, malformed, violating] of WHERE) {
  test(`a malformed coverage writer (${name}) is a per-entry defect: analysis continues and the violation of the lane analyzed ${where} it is kept`, () => {
   const fx = fixture({ lanes: [OMP, HERMES], rows: (c) => (c.lane.id === violating ? [...startRows(c), blockRow(c)] : startRows(c)) });
   Object.assign(cov(fx, malformed), { writers: [{ writer: "s1", terminal: true }, { writer: bad }, { writer: "s2", terminal: true }] });
   const r = run(fx);
   expect(codes(r)).not.toContain("analyzer-error");
   expect(codes(r)).toContain("writer-missing");
   expect(r.violations.filter((v) => v.rule === "block").length).toBe(1);
   expect(r.violations.every((v) => v.lane === violating)).toBe(true);
   expect(r.flows.length).toBe(8); // both lanes keep their enrolled candidates
   expect(r.status).toBe("NOT_CLEAN");
  });
 }
}

test("two manifests for one lane are ambiguous, not resolved by enumeration order: swapping them leaves the result byte-identical", () => {
 const fx = fixture({ lanes: [OMP, HERMES], rows: (c) => (c.lane.host === "hermes" ? [...startRows(c), blockRow(c)] : startRows(c)) });
 // the hermes log is re-declared under the omp id: two conflicting manifests (a clean log and a log with a shadow block) for lane omp-main
 fx.input.prereg.lanes = fx.input.prereg.lanes.filter((l) => l.id === "omp-main");
 lane(fx, "hermes-main").id = "omp-main";
 const a = run(fx);
 fx.input.snapshot.lanes.reverse();
 const b = run(fx);
 expect(codes(a)).toContain("lane-duplicate");
 expect(a.status).not.toBe(ELIGIBLE);
 expect(JSON.stringify(b)).toBe(JSON.stringify(a));
});

test("duplicate inventory entries for one flow are all inspected: a conflicting entry is a mismatch whichever comes first", () => {
 const withOrder = (badFirst: boolean): Result => {
  const fx = fixture();
  const inventory = cov(fx).inventory!;
  const good = inventory.find((e) => e.flow === "pack/sa")!;
  const bad = { ...good, hash: "b".repeat(64) };
  inventory.splice(inventory.indexOf(good), 1, ...(badFirst ? [bad, good] : [good, bad]));
  return run(fx);
 };
 const a = withOrder(false);
 const b = withOrder(true);
 for (const r of [a, b]) {
  expect(codes(r)).toContain("inventory-duplicate");
  expect(codes(r)).toContain("inventory-mismatch");
  expect(r.status).toBe("INCOMPLETE");
 }
 expect(JSON.stringify(b)).toBe(JSON.stringify(a));
});

/** Sizes passed to the Buffer allocators while `fn` runs; the allocators are restored afterwards. */
function allocations<T>(fn: () => T): { value: T; sizes: number[] } {
 const sizes: number[] = [];
 const names = ["alloc", "allocUnsafe", "allocUnsafeSlow"] as const;
 const saved = names.map((n) => Buffer[n]);
 names.forEach((n, i) => {
  const original = saved[i]!;
  Reflect.set(Buffer, n, (size: number, ...rest: unknown[]) => {
   sizes.push(size);
   return Reflect.apply(original, Buffer, [size, ...rest]);
  });
 });
 try {
  Buffer.alloc(7);
  expect(sizes).toContain(7); // the canary is only meaningful when the wrapper is live
  sizes.length = 0;
  return { value: fn(), sizes };
 } finally {
  names.forEach((n, i) => Reflect.set(Buffer, n, saved[i]));
 }
}

test("a log with a multi-megabyte baseline is analyzed without allocating the unread prefix: no single buffer comes near the baseline size", () => {
 const filler = "x".repeat(1024);
 const fx = fixture({
  baseline: (c) => Array.from({ length: 3000 }, (_, i) => c.prompt("s0", -5, { text: `${filler}${i}` })),
  rows: (c) => [...startRows(c), ...stopDiv(c, 10)],
 });
 const { start } = lane(fx).log;
 expect(start).toBeGreaterThan(3 * 1024 * 1024);
 const input = structuredClone(fx.input);
 const sut = analyzer();
 const { value: r, sizes } = allocations(() => sut(input));
 expect(r.defects).toEqual([]);
 expect(r.attempts.length).toBe(1); // analyzed normally, not rejected for its size
 expect(Math.max(0, ...sizes)).toBeLessThan(start / 2);
});

test("many rows sharing one (writer, call) stay one ambiguous join: the attempt is UNDECIDABLE and no row is guessed", () => {
 const fx = fixture({
  rows: (c) => [
   ...startRows(c),
   ...Array.from({ length: 2000 }, (_, i) => c.tool("s1", 9, "c1", { command: `tool census ${i}` })),
   c.fl("s1", 10, "sa", "divergence", { step: "census", reason: act("done"), call: "c1" }),
  ],
 });
 const r = run(fx, "RIGHT");
 expect(r.attempts.length).toBe(1);
 expect(r.attempts[0]!.context).toMatchObject({ kind: "tool", status: "ambiguous", row: null });
 expect(r.status).toBe("UNDECIDABLE");
});
