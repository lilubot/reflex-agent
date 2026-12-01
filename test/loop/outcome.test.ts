import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outcomesByHash, review, verdictRow } from "../../src/loop";
import { usageComparison } from "../../src/loop/outcome";
import { DEFAULT_CONFIG, type Config, type LogRow, type Reflex } from "../../src/types";

const tmpDirs: string[] = [];
afterEach(() => {
 for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
 tmpDirs.length = 0;
});

const HASH = "h-learned";
let n = 0;

/**
 * One session's episode: `npm test` fails, the rule fires on that result (delivered, holdout, or
 * shadow), then the agent retries `npm test` and either succeeds or keeps failing.
 */
function episode(session: string, arm: "treated" | "holdout" | "shadow", recovers: boolean, opts: { hash?: string; next?: string; root?: string; snippet?: string } = {}): LogRow[] {
 const fail = `c${++n}`;
 const retry = `c${++n}`;
 const root = opts.root;
 return [
  { ts: n, kind: "tool", tool: "bash", command: "npm test", call: fail, session, root },
  { ts: n, kind: "result", tool: "bash", error: true, text: "Error: missing dep", call: fail, session, root },
  {
   ts: n, kind: "fired", reflex: "r", hash: opts.hash ?? HASH, event: "result", action: "inject",
   shadow: arm !== "treated", delivered: arm === "treated", ...(arm === "holdout" ? { holdout: true } : {}),
   snippet: opts.snippet ?? "Last time this error was fixed by: npm install dep", call: fail, session, root,
  },
  { ts: n, kind: "tool", tool: "bash", command: opts.next ?? "npm test", call: retry, session, root },
  { ts: n, kind: "result", tool: "bash", error: !recovers, text: recovers ? "ok" : "Error: missing dep", call: retry, session, root },
 ];
}

const sessions = (prefix: string, arm: "treated" | "holdout" | "shadow", recovered: number, total: number, opts?: { hash?: string; next?: string; snippet?: string }) =>
 Array.from({ length: total }, (_, i) => episode(`${prefix}${i}`, arm, i < recovered, opts)).flat();

describe("outcomesByHash", () => {
 test("treated and holdout sessions form separate arms; one sample per session and arm", () => {
  const rows = [...sessions("t", "treated", 3, 4), ...episode("t0", "treated", false), ...sessions("c", "holdout", 1, 3)];
  const o = outcomesByHash(rows).get(HASH)!;
  expect(o.treated).toEqual({ n: 4, recovered: 3 }); // the repeat in session t0 is not a second vote
  expect(o.control).toEqual({ n: 3, recovered: 1 });
 });

 test("after delivery, plain shadow repeats are contaminated and never count as control", () => {
  const spentRepeat = episode("t0", "shadow", false); // once:session spent: shadow, no holdout flag
  const o = outcomesByHash([...episode("t0", "treated", true), ...spentRepeat])!.get(HASH)!;
  expect(o.control.n).toBe(0);
 });

 test("shadow-era fires (never delivered under this hash) are the no-hint baseline", () => {
  const o = outcomesByHash(sessions("s", "shadow", 2, 3)).get(HASH)!;
  expect(o.treated.n).toBe(0);
  expect(o.control).toEqual({ n: 3, recovered: 2 });
 });

 test("a retry of a different program is not recovery; three same-subject failures end the episode", () => {
  const unrelated = episode("u", "treated", true, { next: "ls" });
  expect(outcomesByHash(unrelated).get(HASH)!.treated).toEqual({ n: 1, recovered: 0 });
 });

 test("adoption: the next call reusing the suggested command is scored by its own result", () => {
  const followedFailed = sessions("f", "treated", 0, 2, { next: "npm install dep" });
  const followedOk = sessions("k", "treated", 1, 1, { next: "npm install dep" });
  const ignored = sessions("i", "treated", 1, 1);
  const o = outcomesByHash([...followedFailed, ...followedOk, ...ignored]).get(HASH)!;
  expect(o.followedFail).toBe(2);
  expect(o.followedOk).toBe(1);
 });

 test("prompt fires recover when no stop guard blocks later in the session", () => {
  const prompt = (session: string, blocked: boolean): LogRow[] => [
   { ts: 1, kind: "fired", reflex: "p", hash: "hp", event: "prompt", action: "inject", shadow: false, delivered: true, snippet: "x", session },
   ...(blocked ? [{ ts: 2, kind: "fired", reflex: "g", hash: "hg", event: "stop", action: "block", shadow: false, delivered: true, snippet: "y", session } as LogRow] : []),
  ];
  expect(outcomesByHash([...prompt("a", false), ...prompt("b", true)]).get("hp")!.treated).toEqual({ n: 2, recovered: 1 });
 });
});

describe("result-advice resolution endpoint (#78)", () => {
 const ADVICE = "This failure means the invocation is wrong; use the documented form instead of retrying.";
 const REMEDY = "Last time this error was fixed by: npm install dep";
 /** trigger (`npm test` fails) + fire, with the given snippet; the caller appends what follows */
 const fire = (session: string, snippet: string): LogRow[] => {
  const call = `c${++n}`;
  return [
   { ts: n, kind: "tool", tool: "bash", command: "npm test", call, session },
   { ts: n, kind: "result", tool: "bash", error: true, text: "Error: missing dep", call, session },
   { ts: n, kind: "fired", reflex: "r", hash: HASH, event: "result", action: "inject", shadow: false, delivered: true, snippet, call, session },
  ];
 };
 const res = (session: string, text: string, error: boolean, tool = "bash", path?: string): LogRow[] => {
  const call = `c${++n}`;
  return [
   ...(tool === "bash" || path !== undefined ? [{ ts: n, kind: "tool", tool, ...(path !== undefined ? { path } : { command: "npm test" }), call, session } as LogRow] : []),
   { ts: n, kind: "result", tool, error, text, call, session },
  ];
 };

 test("an advice episode resolves when its signature does not recur within 5 same-tool results", () => {
  const recurred = [...fire("a", ADVICE), ...res("a", "Error: missing dep", true)];
  const clean = [...fire("b", ADVICE), ...Array.from({ length: 5 }, (_, i) => res("b", `out ${i}`, false)).flat()];
  expect(outcomesByHash([...recurred, ...clean]).get(HASH)!.treated).toEqual({ n: 2, recovered: 1 });
 });

 test("successful diagnostic quotations resolve, but errored repetitions still recur", () => {
  const quoted = [...fire("quoted", ADVICE), ...res("quoted", "Error: missing dep", false)];
  const recurred = [...fire("recurred", ADVICE), ...res("recurred", "Error: missing dep", true)];
  const quotedThenRecurred = [...fire("both", ADVICE), ...res("both", "Error: missing dep", false), ...res("both", "Error: missing dep", true)];
  expect(outcomesByHash(recurred).get(HASH)!.treated).toEqual({ n: 1, recovered: 0 });
  expect(outcomesByHash(quotedThenRecurred).get(HASH)!.treated).toEqual({ n: 1, recovered: 0 });
  expect(outcomesByHash(quoted).get(HASH)!.treated).toEqual({ n: 1, recovered: 1 });
 });

 test("count-summary signatures are not measurable and do not enter the arm's sample count", () => {
  const summary = fire("summary", ADVICE).map((r) => r.kind === "result" ? { ...r, text: "1 failed" } : r);
  const rows = [...fire("scorable", ADVICE), ...res("scorable", "ok", false), ...summary, ...res("summary", "1 failed", true)];
  expect(outcomesByHash(rows).get(HASH)!.treated).toEqual({ n: 1, recovered: 1 });
 });

 test("a path-changing fix (narrowed find) resolves although the recovery endpoint would not score it", () => {
  const narrow = (() => {
   const t = `c${++n}`;
   return [
    { ts: n, kind: "tool" as const, tool: "find", path: "src", call: t, session: "f" },
    { ts: n, kind: "result" as const, tool: "find", error: true, text: "Error: find timed out after 30s", call: t, session: "f" },
    { ts: n, kind: "fired" as const, reflex: "r", hash: HASH, event: "result" as const, action: "inject" as const, shadow: false, delivered: true, snippet: ADVICE, call: t, session: "f" },
    { ts: ++n, kind: "tool" as const, tool: "find", path: "src/modules", call: `c${n}`, session: "f" },
    { ts: n, kind: "result" as const, tool: "find", error: false, text: "ok", call: `c${n}`, session: "f" },
   ];
  })();
  expect(outcomesByHash(narrow).get(HASH)!.treated).toEqual({ n: 1, recovered: 1 });
  const remedy = narrow.map((r) => (r.kind === "fired" ? { ...r, snippet: REMEDY } : r));
  expect(outcomesByHash(remedy).get(HASH)!.treated).toEqual({ n: 1, recovered: 0 });
 });

 test("an edit episode with an empty subject and a recurring signature is not resolved, although recovery would score it", () => {
  const rows = (snippet: string): LogRow[] => {
   const t = `c${++n}`;
   return [
    { ts: n, kind: "tool", tool: "edit", call: t, session: "e" },
    { ts: n, kind: "result", tool: "edit", error: true, text: "Error: validation failed for payload", call: t, session: "e" },
    { ts: n, kind: "fired", reflex: "r", hash: HASH, event: "result", action: "inject", shadow: false, delivered: true, snippet, call: t, session: "e" },
    { ts: ++n, kind: "tool", tool: "edit", call: `c${n}`, session: "e" },
    { ts: n, kind: "result", tool: "edit", error: true, text: "Error: validation failed for payload", call: `c${n}`, session: "e" },
    { ts: ++n, kind: "tool", tool: "edit", call: `c${n}`, session: "e" },
    { ts: n, kind: "result", tool: "edit", error: false, text: "ok", call: `c${n}`, session: "e" },
   ];
  };
  expect(outcomesByHash(rows(ADVICE)).get(HASH)!.treated).toEqual({ n: 1, recovered: 0 });
  expect(outcomesByHash(rows(REMEDY)).get(HASH)!.treated).toEqual({ n: 1, recovered: 1 });
 });

 test("zero same-tool results after an advice fire is not measurable", () => {
  expect(outcomesByHash(fire("z", ADVICE)).get(HASH)).toBeUndefined();
 });
});


describe("review — outcome verdicts and session-deduped promotion", () => {
 const cfg: Config = { ...DEFAULT_CONFIG, outcomeMinSamples: 3 };
 interface Dirs { root: string; learnedDir: string }
 function setup(): Dirs {
  const root = mkdtempSync(join(tmpdir(), "reflex-outcome-"));
  tmpDirs.push(root);
  mkdirSync(join(root, ".reflex"), { recursive: true });
  return { root, learnedDir: join(root, "home", "learned", "abc123def456") };
 }
 const learned = (learnedDir: string, state: "active" | "shadow", hash = HASH): Reflex => ({
  id: "fix",
  path: join(learnedDir, "fix.md"),
  scope: "project",
  on: "result",
  match: { kind: "regex", regex: /missing dep/i, source: "missing dep", field: "text" },
  do: "inject",
  state,
  when: [],
  once: "session",
  body: "Last time this error was fixed by: npm install dep",
  hash,
 });
 const lifecycle = (o: { reflexes: Reflex[]; rows: LogRow[]; config?: Config } & Dirs) =>
  review({ config: cfg, now: n + 1, key: "abc123def456", ...o }).filter((p) => p.kind !== "create");

 test("an active learned hint that does no better than its holdout is deleted with a verdict", () => {
  const s = setup();
  const rows = [...sessions("t", "treated", 1, 3), ...sessions("c", "holdout", 2, 3)];
  const [p] = lifecycle({ ...s, reflexes: [learned(s.learnedDir, "active")], rows });
  expect(p).toMatchObject({ kind: "delete", verdict: true });
  expect(p!.reason).toContain("with hint 1/3 sessions recovered, without 2/3");
 });

 test("a hint that beats its holdout is kept; too few samples judge nothing", () => {
  const s = setup();
  const r = learned(s.learnedDir, "active");
  expect(lifecycle({ ...s, reflexes: [r], rows: [...sessions("t", "treated", 3, 3), ...sessions("c", "holdout", 0, 3)] })).toEqual([]);
  expect(lifecycle({ ...s, reflexes: [r], rows: [...sessions("t", "treated", 0, 3), ...sessions("c", "holdout", 2, 2)] })).toEqual([]);
 });

 test("a suggestion followed and failing more often than working is deleted as misleading", () => {
  const s = setup();
  const rows = [...sessions("f", "treated", 0, 3, { next: "npm install dep" }), ...sessions("k", "treated", 1, 1, { next: "npm install dep" })];
  const [p] = lifecycle({ ...s, reflexes: [learned(s.learnedDir, "active")], rows });
  expect(p).toMatchObject({ kind: "delete", verdict: true });
  expect(p!.reason).toContain("followed 4x and failed 3x");
 });

 test("hand-written project injects are never outcome-judged", () => {
  const s = setup();
  const handWritten = { ...learned(s.learnedDir, "active"), path: join(s.root, ".reflex", "fix.md") };
  const rows = [...sessions("t", "treated", 0, 3), ...sessions("c", "holdout", 3, 3)];
  expect(lifecycle({ ...s, reflexes: [handWritten], rows })).toEqual([]);
 });

 test("shadow promotion counts distinct sessions, not fires", () => {
  const s = setup();
  const r = learned(s.learnedDir, "shadow");
  const oneSession = [episode("s1", "shadow", false), episode("s1", "shadow", false), episode("s1", "shadow", false)].flat();
  expect(lifecycle({ ...s, reflexes: [r], rows: oneSession })).toEqual([]);
  const [p] = lifecycle({ ...s, reflexes: [r], rows: sessions("s", "shadow", 0, 3) });
  expect(p).toMatchObject({ kind: "promote" });
  expect(p!.reason).toContain("across 3 session(s)");
 });

 test("a shadow rule whose no-hint sessions already recover is not promoted", () => {
  const s = setup();
  expect(lifecycle({ ...s, reflexes: [learned(s.learnedDir, "shadow")], rows: sessions("s", "shadow", 3, 3) })).toEqual([]);
 });

 test("a verdict keeps an advice rule whose treated arm resolves more often (#78)", () => {
  const s = setup();
  const advice = (session: string, arm: "treated" | "holdout", resolves: boolean): LogRow[] => {
   const snippet = "Use the documented form instead of retrying.";
   const call = `c${++n}`;
   const rows: LogRow[] = [
    { ts: n, kind: "tool", tool: "bash", command: "npm test", call, session },
    { ts: n, kind: "result", tool: "bash", error: true, text: "Error: missing dep", call, session },
    { ts: n, kind: "fired", reflex: "r", hash: HASH, event: "result", action: "inject", shadow: arm !== "treated", delivered: arm === "treated", ...(arm === "holdout" ? { holdout: true } : {}), snippet, call, session },
   ];
   return resolves
    ? [...rows, ...Array.from({ length: 5 }, () => ({ ts: n, kind: "result" as const, tool: "bash", error: false, text: "ok", call: `c${++n}`, session }))]
    : [...rows, { ts: n, kind: "result", tool: "bash", error: true, text: "Error: missing dep", call: `c${++n}`, session }];
  };
  const rows = [
   ...advice("at0", "treated", true), ...advice("at1", "treated", true), ...advice("at2", "treated", true),
   ...advice("ac0", "holdout", false), ...advice("ac1", "holdout", false), ...advice("ac2", "holdout", false),
  ];
  expect(lifecycle({ ...s, reflexes: [learned(s.learnedDir, "active")], rows })).toEqual([]);
 });

 test("a tombstoned identity is neither promoted nor kept active", () => {
  const s = setup();
  const shadow = learned(s.learnedDir, "shadow");
  const applied = verdictRow({ kind: "delete", path: shadow.path, reason: "outcome: x", reflex: shadow, verdict: true }, { status: "applied", path: shadow.path }, { session: "s" })!;
  expect(applied).toMatchObject({ kind: "verdict", reason: "outcome: x" });
  expect(lifecycle({ ...s, reflexes: [shadow], rows: [...sessions("s", "shadow", 0, 3), applied] })).toEqual([]);
  const active = learned(s.learnedDir, "active", "h-other");
  expect(lifecycle({ ...s, reflexes: [active], rows: [applied] })[0]).toMatchObject({ kind: "delete", verdict: true });
 });

 test("only applied verdict deletes leave a tombstone", () => {
  const s = setup();
  const r = learned(s.learnedDir, "active");
  expect(verdictRow({ kind: "delete", path: r.path, reason: "idle", reflex: r }, { status: "applied", path: r.path }, {})).toBeUndefined();
  expect(verdictRow({ kind: "delete", path: r.path, reason: "x", reflex: r, verdict: true }, { status: "skipped", path: r.path, reason: "stale" }, {})).toBeUndefined();
 });

 test("outcome-qualified learned rules take the verdict path even when also idle, so they leave a tombstone", () => {
  const s = setup();
  const rows = [...sessions("t", "treated", 1, 3), ...sessions("c", "holdout", 2, 3)];
  const [p] = review({ config: cfg, now: 1e12, key: "abc123def456", ...s, reflexes: [learned(s.learnedDir, "active")], rows }).filter((x) => x.kind !== "create");
  expect(p).toMatchObject({ kind: "delete", verdict: true });
 });

 test("with learnedInRepo a sibling worktree's tombstone is ignored; the shared home directory keeps project-wide verdicts", () => {
  const s = setup();
  const active = learned(s.learnedDir, "active");
  const tomb = verdictRow({ kind: "delete", path: active.path, reason: "outcome: x", reflex: active, verdict: true }, { status: "applied", path: active.path }, { root: join(s.root, "sibling") })!;
  expect(lifecycle({ ...s, reflexes: [active], rows: [tomb], config: { ...cfg, learnedInRepo: true } })).toEqual([]);
  expect(lifecycle({ ...s, reflexes: [active], rows: [tomb] })[0]).toMatchObject({ kind: "delete", verdict: true });
 });
});

describe("adoption scoring", () => {
 const chain = "Last time this error was fixed by: `npm run gen`, then `npm run cfg`";
 const chainRows = (steps: readonly { command: string; error: boolean }[], snippet = chain): LogRow[] => {
  const session = `chain-${++n}`;
  const fail = `c${++n}`;
  const rows: LogRow[] = [
   { ts: n, kind: "tool", tool: "bash", command: "npm test", call: fail, session },
   { ts: n, kind: "result", tool: "bash", error: true, text: "Error: missing dep", call: fail, session },
   { ts: n, kind: "fired", reflex: "r", hash: HASH, event: "result", action: "inject", shadow: false, delivered: true, snippet, call: fail, session },
  ];
  for (const step of steps) {
   const call = `c${++n}`;
   rows.push(
    { ts: n, kind: "tool", tool: "bash", command: step.command, call, session },
    { ts: n, kind: "result", tool: "bash", error: step.error, text: step.error ? "Error: setup failed" : "ok", call, session },
   );
  }
  return rows;
 };

 test.each([
  { name: "a failing later stage counts as followed and failed", steps: [{ command: "npm run gen", error: false }, { command: "npm run cfg", error: true }], ok: 0, fail: 1 },
  { name: "every successful stage in order counts as followed", steps: [{ command: "npm run gen", error: false }, { command: "npm run cfg", error: false }], ok: 1, fail: 0 },
  { name: "an incomplete chain is not scored", steps: [{ command: "npm run gen", error: false }], ok: 0, fail: 0 },
  { name: "successful repeats of satisfied stages are skipped", steps: [{ command: "npm run gen", error: false }, { command: "npm run gen", error: false }, { command: "npm run cfg", error: false }], ok: 1, fail: 0 },
  { name: "unrelated calls between stages are skipped", steps: [{ command: "npm run gen", error: false }, { command: "npm run unrelated", error: false }, { command: "npm run cfg", error: false }], ok: 1, fail: 0 },
  { name: "an out-of-order first stage is ignored", steps: [{ command: "npm run cfg", error: false }], ok: 0, fail: 0 },
  { name: "an appended procedure preserves single-command scoring", snippet: "Last time this error was fixed by: npm run gen\nRecovery procedure: `npm run gen`, then `npm run cfg`", steps: [{ command: "npm run gen", error: false }, { command: "npm run cfg", error: true }], ok: 1, fail: 0 },
 ])("$name", ({ steps, snippet, ok, fail }) => {
  const o = outcomesByHash(chainRows(steps, snippet)).get(HASH)!;
  expect(o.followedOk).toBe(ok);
  expect(o.followedFail).toBe(fail);
 });

 test("a hint without an explicit remedy is never scored, even if its first code span is retried and fails", () => {
  const correction = "Earlier correction after `npm`: Use the project wrapper.";
  const o = outcomesByHash(sessions("c", "treated", 0, 6, { snippet: correction, next: "npm test" })).get(HASH)!;
  expect(o.followedOk + o.followedFail).toBe(0);
 });
});

describe("terminal session usage", () => {
 const fixture = (): { rows: LogRow[] } => {
  const cases = readFileSync(join(import.meta.dir, "../../conformance/outcomes.jsonl"), "utf8")
   .trim().split("\n").map((line) => JSON.parse(line));
  return cases.find((row) => row.id === "usage-treated-control-delta");
 };

 test("shared fixture compares means at five-per-arm coverage, not arm sums", () => {
  const outcome = outcomesByHash(fixture().rows).get("usage-h")!;
  expect(outcome.treated.usage?.cost_usd).toEqual({ n: 5, sum: 1.5 });
  expect(outcome.control.usage?.cost_usd).toEqual({ n: 5, sum: 2 });
  const usage = usageComparison(outcome, 5);
  expect(usage.cost_usd.treated_mean).toBeCloseTo(0.3);
  expect(usage.cost_usd.control_mean).toBeCloseTo(0.4);
  expect(usage.cost_usd.delta).toBeCloseTo(-0.1);
  expect(usage.elapsed_ms.delta).toBe(-1000);
  expect(usage.tokens_in.delta).toBe(-10);
  expect(usage.tokens_out.delta).toBe(-2);
  expect(usageComparison(outcome, 6).cost_usd.delta).toBeNull();
  expect(usage.cost_usd.treated_basis).toBe("actual");
  expect(usage.cost_usd.control_basis).toBe("actual");
  expect(usage.cost_usd.delta_basis).toBe("actual");
 });

 test("each dimension has its own minimum while all recovery samples remain", () => {
  const rows = fixture().rows.map((row) => {
   if (row.kind !== "end" || row.session !== "t0") return row;
   const { cost_usd: _cost, ...missing } = row;
   return missing;
  });
  const outcome = outcomesByHash(rows).get("usage-h")!;
  expect(outcome.treated.n).toBe(5);
  const usage = usageComparison(outcome, 5);
  expect(usage.cost_usd.treated_n).toBe(4);
  expect(usage.cost_usd.control_n).toBe(5);
  expect(usage.cost_usd.delta).toBeNull();
  expect(usage.elapsed_ms.delta).toBe(-1000);
 });

 test.each([-1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])("invalid direct token observation %s is not measured", (tokens_in) => {
  const rows: LogRow[] = [
   { ts: 1, kind: "fired", session: "s", reflex: "r", hash: HASH, event: "prompt", action: "inject", delivered: true, shadow: false, snippet: "hint" },
   { ts: 2, kind: "end", session: "s", tokens_in },
  ];
  expect(outcomesByHash(rows).get(HASH)?.treated).toEqual({ n: 1, recovered: 1 });
 });

 test("one session can expose several rules, without dividing its bill", () => {
  const rows: LogRow[] = [
   { ts: 1, kind: "fired", session: "s", reflex: "r", hash: HASH, event: "prompt", action: "inject", delivered: true, shadow: false, snippet: "hint" },
   { ts: 2, kind: "fired", session: "s", reflex: "r2", hash: "other", event: "prompt", action: "inject", delivered: true, shadow: false, snippet: "hint" },
   { ts: 3, kind: "end", session: "s", cost_usd: 0.25 },
  ];
  const outcomes = outcomesByHash(rows);
  expect(outcomes.get(HASH)?.treated.usage?.cost_usd).toEqual({ n: 1, sum: 0.25 });
  expect(outcomes.get("other")?.treated.usage?.cost_usd).toEqual({ n: 1, sum: 0.25 });
 });

 test("estimated and mixed bills retain their basis in sums and comparisons", () => {
  const rows = fixture().rows.map((row) => row.kind === "end" && row.session === "t0"
   ? { ...row, cost_basis: "estimate" as const } : row);
  const outcome = outcomesByHash(rows).get("usage-h")!;
  expect(outcome.treated.usage?.cost_basis).toBe("mixed");
  expect(outcome.control.usage?.cost_basis).toBe("actual");
  expect(usageComparison(outcome, 5).cost_usd.delta_basis).toBe("mixed");
 });
});
