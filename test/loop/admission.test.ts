import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { learn } from "../../src/loop";
import type { LogRow, Proposal } from "../../src/types";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  tmpDirs.length = 0;
});
const mined = (rows: LogRow[]): Proposal[] => {
  const d = mkdtempSync(join(tmpdir(), "reflex-admit-"));
  tmpDirs.push(d);
  return learn(rows, { root: "/repo", learnedDir: d, key: "abc123def456", existing: [] });
};
const content = (p: Proposal): string => (p.kind === "create" ? p.content : "");
const fixes = (rows: LogRow[]) => mined(rows).map((p) => /fixed by: (.*)/.exec(content(p))?.[1]).filter((f) => f !== undefined);

const ERR = "Error: cannot find module 'dep'";
const tool = (session: string, call: string, command: string): LogRow => ({ ts: 0, kind: "tool", tool: "Bash", command, call, session });
const result = (session: string, call: string, error: boolean, text: string): LogRow => ({ ts: 0, kind: "result", tool: "Bash", error, text, call, session });
/** one session: `failures` × `npm test` failing with ERR, then `fix` succeeding */
const episode = (session: string, fix: string, failures = 2): LogRow[] => [
  ...Array.from({ length: failures }, (_, i) => [tool(session, `f${i}`, "npm test"), result(session, `f${i}`, true, ERR)]).flat(),
  tool(session, "fix", fix),
  result(session, "fix", false, "added 1 package"),
];
/** a passing run whose output quotes the error line */
const quoted = (session: string, n: number): LogRow[] =>
  Array.from({ length: n }, (_, i) => [tool(session, `q${i}`, "npm test"), result(session, `q${i}`, false, ERR)]).flat();

describe("learn admission (SPEC §10.1): a result hint must generalize beyond the episode that minted it", () => {
  test("a remedy seen in one session is not proposed; the same remedy in two sessions is", () => {
    expect(fixes(episode("a", "npm install dep"))).toEqual([]);
    const both = mined([...episode("a", "npm install dep"), ...episode("b", "npm install dep")]);
    expect(both.map((p) => /fixed by: (.*)/.exec(content(p))?.[1])).toEqual(["npm install dep"]);
    expect(both[0]!.reason).toContain("failures in 2 sessions, 0/4 matches on success output, remedy in 2 sessions");
  });

  test("failures in two sessions but the remedy only in one: not proposed", () => {
    const failOnly = [tool("b", "f0", "npm test"), result("b", "f0", true, ERR)];
    expect(fixes([...episode("a", "npm install dep"), ...failOnly])).toEqual([]);
  });

  test("precision: success output may be at most 10% of the matcher's hits", () => {
    // 9 failures + 1 quoted success = 10%: admitted
    expect(fixes([...episode("a", "npm install dep", 5), ...episode("b", "npm install dep", 4), ...quoted("c", 1)])).toEqual(["npm install dep"]);
    // 8 failures + 1 quoted success = 11%: rejected
    expect(fixes([...episode("a", "npm install dep", 4), ...episode("b", "npm install dep", 4), ...quoted("c", 1)])).toEqual([]);
  });

  test("conflicting remedies: the dominant one is proposed, a tie proposes none", () => {
    const base = [...episode("a", "npm install dep"), ...episode("b", "npm install dep")];
    expect(fixes([...base, ...episode("c", "npm ci")])).toEqual(["npm install dep"]);
    expect(fixes([...base, ...episode("c", "npm ci"), ...episode("d", "npm ci")])).toEqual([]);
  });

  test("precision counts success output case-insensitively, through path and digit wildcards", () => {
    const err = (n: number) => `Error: cannot load C:\\repo\\src\\gen${n}\\Api.ts:${n}`;
    const ep = (session: string): LogRow[] => [
      tool(session, "f0", "npm test"), result(session, "f0", true, err(1)),
      tool(session, "f1", "npm test"), result(session, "f1", true, err(2)),
      tool(session, "fix", "npm run codegen"), result(session, "fix", false, "generated"),
    ];
    expect(fixes([...ep("a"), ...ep("b")])).toEqual(["npm run codegen"]);
    // a passing run that echoes the error in another case and path: 1 of 5 matches is success output
    const echo = [tool("c", "q", "npm test"), result("c", "q", false, "ERROR: CANNOT LOAD /tmp/x/API.TS:77 (retried, ok)")];
    expect(fixes([...ep("a"), ...ep("b"), ...echo])).toEqual([]);
  });

  test("a stuck hint needs futile identical retries in two sessions", () => {
    const stuck = (session: string, n: number): LogRow[] =>
      Array.from({ length: n }, (_, i) => [tool(session, `s${i}`, "npm test"), result(session, `s${i}`, true, ERR)]).flat();
    const hint = (rows: LogRow[]) => mined(rows).filter((p) => content(p).includes("Do not retry it unchanged"));
    expect(hint(stuck("a", 3))).toHaveLength(0);
    // session b fails once and never retries: the error recurs, but retrying is only shown futile in a
    expect(hint([...stuck("a", 3), ...stuck("b", 1)])).toHaveLength(0);
    expect(hint([...stuck("a", 3), ...stuck("b", 2)])).toHaveLength(1);
  });

  test("a failure that unchanged retries usually fix is transient, not stuck", () => {
    const flaky = (session: string): LogRow[] => [
      ...Array.from({ length: 3 }, (_, i) => [tool(session, `s${i}`, "npm test"), result(session, `s${i}`, true, ERR)]).flat(),
      tool(session, "ok", "npm test"),
      result(session, "ok", false, "1 passing"),
    ];
    const recovered = (session: string): LogRow[] =>
      [0, 1].flatMap((i) => [tool(session, `f${i}`, "npm test"), result(session, `f${i}`, true, ERR), tool(session, `r${i}`, "npm test"), result(session, `r${i}`, false, "1 passing")]);
    const hint = (rows: LogRow[]) => mined(rows).filter((p) => content(p).includes("Do not retry it unchanged"));
    // 4 futile retries in 2 sessions vs 2 recovering ones: still mostly futile
    expect(hint([...flaky("a"), ...flaky("b")])).toHaveLength(1);
    // plus 4 more sessions where the identical retry worked: futile 4 < half of 4 + 6
    expect(hint([...flaky("a"), ...flaky("b"), ...recovered("c"), ...recovered("d")])).toHaveLength(0);
  });

  test("a rejected fix does not swallow the group's stuck hint (#47)", () => {
    const repeat = (session: string, n: number): LogRow[] =>
      Array.from({ length: n }, (_, i) => [tool(session, `s${i}`, "npm test"), result(session, `s${i}`, true, ERR)]).flat();
    const remedy = (session: string): LogRow[] => [tool(session, "fix", "npm install dep"), result(session, "fix", false, "added 1 package")];
    const hint = (rows: LogRow[]): number => mined(rows).filter((p) => content(p).includes("Do not retry it unchanged")).length;
    // sessions a, b, c each repeat the same failing call 3+ times; only session a ever sees the remedy
    const rejected = [...repeat("a", 3), ...remedy("a"), ...repeat("b", 3), ...repeat("c", 3)];
    expect(fixes(rejected)).toEqual([]); // remedy in 1 session: the fix candidate is rejected
    expect(hint(rejected)).toBe(1); // ...so the cross-session stuck evidence must still earn its hint
    // negative: once the remedy recurs in a second session it is admitted and the hint stays moot
    const admittedFix = [...repeat("a", 3), ...remedy("a"), ...repeat("b", 3), ...remedy("b")];
    expect(fixes(admittedFix)).toEqual(["npm install dep"]);
    expect(hint(admittedFix)).toBe(0);
  });

  test("case variants of one signature pool their failure and remedy evidence (#47)", () => {
    const variant = (session: string, text: string): LogRow[] => [
      tool(session, "f0", "npm test"),
      result(session, "f0", true, text),
      tool(session, "f1", "npm test"),
      result(session, "f1", true, text),
      tool(session, "fix", "npm install dep"),
      result(session, "fix", false, "added 1 package"),
    ];
    // same signature after folding, different match-source case
    const rows = [...variant("a", ERR), ...variant("b", "error: cannot find module 'dep'")];
    const got = fixes(rows);
    expect(got.length).toBeGreaterThanOrEqual(1);
    expect(new Set(got)).toEqual(new Set(["npm install dep"]));
    expect(mined(rows).some((p) => p.reason.includes("remedy in 2 sessions"))).toBe(true);
  });

  test("prevention only cites an admitted remedy", () => {
    const prevention = (rows: LogRow[]) => mined(rows).filter((p) => content(p).includes("What worked instead"));
    // `npm test` errs 3 of 3 times in session a, but its remedy is single-session evidence
    expect(prevention(episode("a", "npm install dep", 3))).toHaveLength(0);
    const both = prevention([...episode("a", "npm install dep"), ...episode("b", "npm install dep")]);
    expect(both).toHaveLength(1);
    expect(content(both[0]!)).toContain("What worked instead: `npm install dep`");
  });
});

describe("learn admission: host refusal text (guard blocks) mints nothing", () => {
 const GUARD = "BLOCKED by ACME secret guard — tool call was NOT executed: tool Bash arguments contain a secret. Use acme mem recall instead.";
 /** one session: `npm test` refused by the host guard twice, then a related rerun passes */
 const guardEpisode = (session: string): LogRow[] => [
  ...Array.from({ length: 2 }, (_, i) => [tool(session, `g${i}`, "npm test"), result(session, `g${i}`, true, GUARD)]).flat(),
  tool(session, "ok", "npm test --silent"),
  result(session, "ok", false, "ok"),
 ];
 const minedWhy = (rows: LogRow[]): { proposals: Proposal[]; gates: string[] } => {
  const d = mkdtempSync(join(tmpdir(), "reflex-admit-"));
  tmpDirs.push(d);
  const gates: string[] = [];
  const proposals = learn(rows, { root: "/repo", learnedDir: d, key: "abc123def456", existing: [], why: (r) => gates.push(r.gate) });
  return { proposals, gates };
 };

 test("the only recurring failure being guard-block text yields no candidate, only gate host-refusal", () => {
  const { proposals, gates } = minedWhy([...guardEpisode("s1"), ...guardEpisode("s2")]);
  expect(proposals).toHaveLength(0);
  expect(gates.length).toBeGreaterThan(0);
  expect(gates.every((g) => g === "host-refusal")).toBe(true);
 });

 test("a normal error→fix pair still yields its candidate", () => {
  expect(fixes([...episode("n1", "npm install dep"), ...episode("n2", "npm install dep")])).toEqual(["npm install dep"]);
 });
});
