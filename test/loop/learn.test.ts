import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluate, parseReflex } from "../../src/core";
import { applyProposal, identityDigest, learn } from "../../src/loop";
import { errorPattern, errorSignature, failureEvidence } from "../../src/loop/learn";
import { compileSessionBound, compileSessionBoundPattern, SESSION_BOUND } from "../../src/loop/learn/command";
import { compileSafeRegex } from "../../src/loop/learn/nfa";
import { DEFAULT_CONFIG, type LogRow, type Proposal, type Reflex } from "../../src/types";

/** learn() only ever returns creates; narrow once at the test boundary. */
const created = (p: Proposal) => {
 if (p.kind !== "create") throw new Error("expected a create proposal");
 return p;
};

const KEY = "abc123def456";
/** learned command matchers tolerate the `cd <dir> &&` prefixes the miner strips */
const CD = String.raw`^(?:cd\s+(?:"[^"]*"|'[^']*'|[^"'\s]\S*)\s*(?:&&|;)\s*)*`;
const dir = (): string => {
 const d = mkdtempSync(join(tmpdir(), "reflex-learn-"));
 tmpDirs.push(d);
 return d;
};

const tmpDirs: string[] = [];
afterEach(() => {
 for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
 tmpDirs.length = 0;
});

let seq = 0;
function existingReflex(o: { on: "tool" | "result"; source: string; body: string }): Reflex {
 seq++;
 return {
  id: `e${seq}`,
  path: `/nowhere/e${seq}.md`,
  scope: "project",
  on: o.on,
  match: { kind: "regex", regex: new RegExp(o.source, "i"), source: o.source },
  do: "inject",
  state: "shadow",
  when: [],
  once: "turn",
  body: o.body,
  hash: `x${seq}`,
 };
}

/** Admission (SPEC §10.1) needs cross-session evidence: the same episode replayed by a second writer session. */
const twice = (rows: LogRow[]): LogRow[] => [
 ...rows,
 ...rows.map((r) => ("session" in r && r.session !== undefined ? { ...r, session: `${r.session}~2` } : r)),
];

/** A correction must recur in a second writer session (SPEC §10.1, #49); session-less legacy rows replay as session "~2". */
const again = (rows: LogRow[]): LogRow[] => [
 ...rows,
 ...rows.map((r) => (r.kind === "prompt" || r.kind === "tool" || r.kind === "result" ? { ...r, session: `${r.session ?? ""}~2` } : r)),
];

describe("learn (a) — repeated errors then a fix (correlated by invocation)", () => {
 const S = "sess-1";
 const toolRow = (call: string, command: string): LogRow => ({ ts: 0, kind: "tool", tool: "Bash", command, call, session: S });
 const errA = (call: string, code: number): LogRow => ({ ts: 0, kind: "result", tool: "Bash", error: true, text: `Error: cannot find module 'dep' (code ${code})`, call, session: S });
 const okA = (call: string): LogRow => ({ ts: 0, kind: "result", tool: "Bash", error: false, text: "ok", call, session: S });

 test("two same-signature errors then a different successful command → create", () => {
  const rows: LogRow[] = twice([
   toolRow("c1", "npm test"),
   errA("c1", 1),
   toolRow("c2", "npm test"),
   errA("c2", 2), // digits normalize to '#': same signature
   toolRow("c3", "npm install dep"),
   okA("c3"),
  ]);
  const proposals = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  // the replayed episode also earns the prevention hint its admitted fix now feeds (SPEC §10.1)
  expect(proposals).toHaveLength(2);
  const p = proposals[0]!;
  expect(p.kind).toBe("create");
  expect(p.path).toContain("reflex-learn-"); // the configured learned directory
  expect(p.path).toMatch(/-[0-9a-f]{16}\.md$/); // canonical identity digest, not a slug alone
  expect(created(p).content).toContain("on: result");
  expect(created(p).content).toContain("do: inject");
  expect(created(p).content).toContain("state: shadow");
  expect(created(p).content).toContain("Last time this error was fixed by: npm install dep");
  // the learned file must actually fire on the raw error that produced it (digits and paths vary)
  const learned = parseReflex(created(p).content, p.path, "project");
  if ("message" in learned) throw new Error(learned.message);
  const laterError = "Error: cannot find module 'dep' (code 42)\nstack…";
  const v = evaluate([{ ...learned, state: "active" }], { event: "result", fields: { tool: "Bash", text: laterError } }, DEFAULT_CONFIG);
  expect(v.inject.map((f) => f.reflex.body)).toEqual(["Last time this error was fixed by: npm install dep"]);
  expect(evaluate([learned], { event: "result", fields: { tool: "Bash", text: "Error: something else" } }, DEFAULT_CONFIG).fired).toEqual([]);
 });

 test("learned files render once: session; the dedupe key ignores once (old files still suppress re-create)", () => {
  const rows: LogRow[] = twice([
   toolRow("c1", "npm test"),
   errA("c1", 1),
   toolRow("c2", "npm test"),
   errA("c2", 2),
   toolRow("c3", "npm install dep"),
   okA("c3"),
  ]);
  const root = dir();
  const opts = { root, learnedDir: join(root, "learned"), key: KEY };
  const first = learn(rows, { ...opts, existing: [] });
  expect(first).toHaveLength(2); // the fix plus its shape's prevention hint
  const p = created(first[0]!); // the fix is always proposed first
  const learned = parseReflex(p.content, p.path, "project");
  if ("message" in learned) throw new Error(learned.message);
  expect(learned.once).toBe("session"); // render → parse round-trip keeps the allowance
  const prevention = parseReflex(created(first[1]!).content, created(first[1]!).path, "project");
  if ("message" in prevention) throw new Error(prevention.message);
  // Legacy once:turn files still dedupe by canonical event/field/source/body identity.
  expect(learn(rows, { ...opts, existing: [{ ...learned, once: "turn" }, prevention] })).toEqual([]);
  expect(learn(rows, { ...opts, existing: [learned, prevention] })).toEqual([]);
 });

 test("paths in signatures normalize to basenames and match across dirs", () => {
  const rows: LogRow[] = twice([
   toolRow("c1", "npm run build"),
   { ts: 2, kind: "result", tool: "Bash", error: true, text: "SyntaxError at C:\\repo\\src\\a.ts:12", call: "c1", session: S },
   toolRow("c2", "npm run build"),
   { ts: 4, kind: "result", tool: "Bash", error: true, text: "SyntaxError at D:\\elsewhere\\a.ts:99", call: "c2", session: S }, // same basename → same signature
   toolRow("c3", "npm run format"), // related fix: same program as the failing build
   okA("c3"),
  ]);
  const proposals = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  expect(proposals).toHaveLength(1); // the fix shares the failing shape (`npm run`), so it earns no prevention hint
  const learned = parseReflex(created(proposals[0]!).content, proposals[0]!.path, "project");
  if ("message" in learned) throw new Error(learned.message);
  for (const text of ["SyntaxError at C:\\repo\\src\\a.ts:12", "SyntaxError at /home/u/a.ts:7"]) {
   expect(evaluate([learned], { event: "result", fields: { tool: "Bash", text } }, DEFAULT_CONFIG).fired).toHaveLength(1);
  }
 });

 test("a single error → nothing", () => {
  const rows: LogRow[] = twice([toolRow("c1", "npm test"), errA("c1", 1), toolRow("c2", "npm install dep"), okA("c2")]);
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("fix more than 3 semantic rows after the error → nothing", () => {
  const rows: LogRow[] = [
   toolRow("c1", "npm test"),
   errA("c1", 1),
   toolRow("c2", "npm test"),
   errA("c2", 2),
   { ts: 5, kind: "prompt", text: "hmm", session: S },
   { ts: 6, kind: "prompt", text: "still broken", session: S },
   { ts: 7, kind: "prompt", text: "trying something", session: S },
   toolRow("c3", "npm install dep"), // 4 semantic rows after
   okA("c3"),
  ];
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 // An agent that reads before fixing (the normal case) left no mined rule: the fix sat outside the 3-row window.
 const read = (call: string, path: string): LogRow[] => [
  { ts: 0, kind: "tool", tool: "Read", path, call, session: S },
  { ts: 0, kind: "result", tool: "Read", error: false, text: "contents", call, session: S },
 ];
 const investigated = (retryOk: boolean): LogRow[] => [
  toolRow("c1", "npm test"),
  errA("c1", 1),
  toolRow("c2", "npm test"),
  errA("c2", 2),
  ...read("r1", "README.md"),
  ...read("r2", "package.json"),
  toolRow("c3", "npm run inspect"), // related, succeeds, but the retry has not happened yet
  okA("c3"),
  toolRow("c4", "npm install dep"),
  okA("c4"),
  toolRow("c5", "npm test"),
  retryOk ? okA("c5") : errA("c5", 3),
 ];

 const fixes = (rows: LogRow[]) =>
  learn(twice(rows), { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })
   .map((p) => /fixed by: (.*)/.exec(created(p).content)?.[1])
   .filter((f) => f !== undefined);

 test("investigation before the fix, then a passing retry → the last success before the retry is the fix", () => {
  expect(fixes(investigated(true))).toEqual(["npm install dep"]);
 });

 test("investigation then a fix whose retry still fails → no fix (no proven recovery)", () => {
  expect(fixes(investigated(false))).toEqual([]);
 });

 test("two-step recovery: a retry that fails with a NEW error credits the fix before it, not the later fix", () => {
  const errB = (call: string): LogRow => ({ ts: 0, kind: "result", tool: "Bash", error: true, text: "Error: CONFIG_PROFILE_MISSING", call, session: S });
  const rows: LogRow[] = [
   toolRow("c1", "npm test"),
   errA("c1", 1),
   toolRow("c2", "npm test"),
   errA("c2", 2),
   ...read("r1", "README.md"),
   ...read("r2", "package.json"),
   toolRow("c3", "npm run codegen"),
   okA("c3"),
   toolRow("c4", "npm test"),
   errB("c4"), // the module error is gone; a different one surfaced
   ...read("r3", "src/config.cjs"),
   ...read("r4", "README.md"),
   toolRow("c5", "npm run init-config"),
   okA("c5"),
   toolRow("c6", "npm test"),
   okA("c6"),
  ];
  expect(fixes(rows)).toEqual(["npm run codegen"]);
 });

 // R0 real-log replay (issues #31-#33): noise classes that minted remedies from ordinary work.
 const result = (call: string, error: boolean, text: string): LogRow => ({ ts: 0, kind: "result", tool: "Bash", error, text, call, session: S });

 test("#31: the host's empty-output placeholder with a nonzero exit is not failure evidence", () => {
  const silent = "(no output)\n\nCommand exited with code 1";
  const rows: LogRow[] = [
   toolRow("c1", "grep -n alpha src/a.ts"),
   result("c1", true, silent),
   toolRow("c2", "grep -n beta src/b.ts"),
   result("c2", true, silent),
   toolRow("c3", "grep -n gamma src/c.ts"),
   okA("c3"),
  ];
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("#32: a runner banner with no failure line inside the captured text yields no remedy", () => {
  const capped = "bun test v1.4.2 (744846f84)\n\ntest\\scripts\\report.test.ts:\n207 |   const json = JSON.parse(run(\"--json\").stdout)";
  const rows: LogRow[] = [
   toolRow("c1", "bun test test/a.test.ts"),
   result("c1", true, capped),
   toolRow("c2", "bun test test/a.test.ts"),
   result("c2", true, capped),
   toolRow("c3", "bun test test/b.test.ts"),
   okA("c3"),
  ];
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("#32: an aggregate pass/fail summary line is never the signature when a real failure line exists", () => {
  expect(errorSignature("Pytest: 3 passed, 1 failed in 2.10s\nAssertionError: totals differ")).toBe("assertionerror: totals differ");
  expect(errorSignature("Pytest: 12 passed, 2 failed in 0.40s")).toBe("");
 });

 test("#50: the host's exit/wall-time trailer and rtk's log pointer are never the signature", () => {
  const tb = (exc: string) => `Traceback (most recent call last):\n  File "<string>", line 3, in <module>\n${exc}\n\nWall time: 0.41 seconds\n\nCommand exited with code 1`;
  expect(errorSignature(tb("TypeError: x"))).toBe("typeerror: x");
  expect(errorSignature(tb("KeyError: 'y'"))).toBe("keyerror: 'y'"); // distinct exceptions stay distinct groups
  // rtk's count summary and full-log pointer around a real failure line
  expect(errorSignature('PASS (4) FAIL (1)\n\n1. parser rejects empty match\n[full output: "~/rtk/tee/1_vitest.log"]\n\nCommand exited with code 1')).toBe("#. parser rejects empty match");
  // counts and trailers alone name no failure
  expect(failureEvidence('PASS (0) FAIL (0)\n[full output: "~/rtk/tee/1_vitest.log"]\n\nWall time: 2.27 seconds\n\nCommand exited with code 1')).toBe(false);
 });

 test("#31 with a wall-time line: a silent nonzero exit is still not failure evidence", () => {
  expect(failureEvidence("(no output)\n\nWall time: 0.28 seconds\n\nCommand exited with code 1")).toBe(false);
 });

 test("#33: a read-only inspection is never credited as the fix, inside or outside the 3-row window", () => {
  const dirty = (call: string) => result(call, true, "error: cannot rebase: You have unstaged changes.");
  const rows: LogRow[] = [
   toolRow("c1", "git rebase main"),
   dirty("c1"),
   toolRow("c2", "git rebase main"),
   dirty("c2"),
   toolRow("c3", "git status --short && rg -n \"<<<<<<|======\" src/a.ts"), // related, succeeds, changes nothing; the quoted | is no pipe
   okA("c3"),
   toolRow("c4", "git stash"),
   okA("c4"),
   toolRow("c5", "git log --oneline -3"),
   okA("c5"),
   toolRow("c6", "git rebase main"),
   okA("c6"),
  ];
  expect(fixes(rows)).toEqual(["git stash"]);
 });

 // PR #34 review cases: the precision rules must not discard real failures or real fixes.
 const twoFailsThen = (failCmd: string, errText: string, fixCmd: string): LogRow[] => [
  toolRow("c1", failCmd), result("c1", true, errText),
  toolRow("c2", failCmd), result("c2", true, errText),
  toolRow("c3", fixCmd), okA("c3"),
  toolRow("c4", failCmd), okA("c4"),
 ];

 test("an error line that merely contains a count is still evidence; only whole summary lines are skipped", () => {
  expect(errorSignature("AssertionError: expected 1 failed request, got 0")).toBe("assertionerror: expected # failed request, got #");
  expect(errorSignature("Error: 2 errors found in tsconfig.json")).toBe("error: # errors found in file");
 });

 test("a TAP 'not ok' record after the banner is the failure line", () => {
  expect(errorSignature("TAP version 13\nnot ok 1 - adds two numbers")).toBe("not ok # - adds two numbers");
 });

 test("an inspection verb that writes through redirection is a real fix", () => {
  expect(fixes(twoFailsThen("git diff --check", "src/a.ts:12: trailing whitespace.", "git show HEAD:src/a.ts > src/a.ts"))).toEqual(["git show HEAD:src/a.ts > src/a.ts"]);
 });

 test("gh api with attached method or field flags is a mutation, not an inspection", () => {
  expect(fixes(twoFailsThen("gh api repos/o/r/issues", "HTTP 422: Validation Failed", "gh api repos/o/r -XPOST -fbody=fix"))).toEqual(["gh api repos/o/r -XPOST -fbody=fix"]);
 });

 test("an escaped quote inside a quoted argument does not split an inspection into segments", () => {
  expect(fixes(twoFailsThen("rg -n foo data.txt", "rg: data.txt: No such file or directory", 'rg "foo\\";bar" data.txt'))).toEqual([]);
 });

 test("Bun's singular pass/fail count lines are summaries, never the signature", () => {
  expect(errorSignature("bun test v1.4.2\n1 pass\n1 fail\nAssertionError: totals differ")).toBe("assertionerror: totals differ");
  expect(errorSignature("bun test v1.4.2\n1 pass\n1 fail")).toBe("");
 });

 test("an indented TAP 'not ok' (nested subtest) is still the failure line", () => {
  expect(errorSignature("TAP version 13\n    not ok 1 - adds two numbers")).toBe("not ok # - adds two numbers");
 });

 test("a redirect to a file merely named like the null device writes a file", () => {
  expect(fixes(twoFailsThen("git diff --check", "src/a.ts:12: trailing whitespace.", "git show HEAD:src/a.ts > nul-output.txt"))).toEqual(["git show HEAD:src/a.ts > nul-output.txt"]);
 });

 test("git diff --output writes a file, so it can be a fix", () => {
  expect(fixes(twoFailsThen("git apply change.patch", "error: patch failed: src/a.ts:3", "git diff --output=change.patch"))).toEqual(["git diff --output=change.patch"]);
 });

 test("an option value that looks like a write flag does not turn a gh api read into a fix", () => {
  expect(fixes(twoFailsThen("gh api repos/o/r/issues", "HTTP 404: Not Found", 'gh api repos/o/r --template "-Found {{.name}}"'))).toEqual([]);
 });

 test("git global options before the subcommand do not hide an inspection", () => {
  const dirty = (call: string) => result(call, true, "error: cannot rebase: You have unstaged changes.");
  const rows: LogRow[] = [
   toolRow("c1", "git rebase main"), dirty("c1"),
   toolRow("c2", "git rebase main"), dirty("c2"),
   toolRow("c3", "git --no-pager diff --stat"), okA("c3"),
   toolRow("c4", "git -C . -c color.ui=never log -1"), okA("c4"),
   toolRow("c5", "git stash"), okA("c5"),
   toolRow("c6", "git rebase main"), okA("c6"),
  ];
  expect(fixes(rows)).toEqual(["git stash"]);
 });

 test("fix on a different tool → nothing; failed fix → nothing", () => {
  const otherTool: LogRow[] = [
   toolRow("c1", "npm test"),
   errA("c1", 1),
   toolRow("c2", "npm test"),
   errA("c2", 2),
   { ts: 5, kind: "tool", tool: "Node", command: "node fix.js", call: "c3", session: S },
   { ts: 6, kind: "result", tool: "Node", error: false, text: "ok", call: "c3", session: S },
  ];
  expect(learn(otherTool, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
  const failedFix: LogRow[] = [
   toolRow("c1", "npm test"),
   errA("c1", 1),
   toolRow("c2", "npm test"),
   errA("c2", 2),
   toolRow("c3", "npm install dep"),
   { ts: 6, kind: "result", tool: "Bash", error: true, text: "still broken", call: "c3", session: S },
  ];
  expect(learn(failedFix, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("a blocked supposed-fix is never named; the fix must have its own successful result (audit C6)", () => {
  const rows: LogRow[] = [
   toolRow("c1", "npm run build"),
   errA("c1", 1),
   toolRow("c2", "npm run build"),
   errA("c2", 2),
   toolRow("c3", "npx tsc --noEmit"), // BLOCKED by a guard: no result row ever exists
   toolRow("c4", "ls"),
   okA("c4"), // an unrelated later success
  ];
  const proposals = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  for (const p of proposals) {
   expect(created(p).content).not.toContain("npx tsc");
  }
 });

 test("out-of-order and interleaved same-tool calls correlate by identity, not position (audit C6)", () => {
  const rows: LogRow[] = twice([
   toolRow("c1", "python a.py"),
   toolRow("c2", "python b.py"),
   errA("c1", 1), // arrives after b.py was issued: positionally 'lastCmd' would be b.py
   toolRow("c3", "python a.py"),
   errA("c3", 2),
   toolRow("c4", "python b.py"),
   okA("c4"),
  ]);
  const proposals = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  expect(proposals).toHaveLength(2); // the admitted fix plus its shape's prevention hint
  expect(created(proposals[0]!).content).toContain("Last time this error was fixed by: python b.py");
 });

 test("foreign-session rows between a failure and its fix do not hide the fix (F4)", () => {
  const foreign = (n: number): LogRow => ({ ts: 0, kind: "tool", tool: "Bash", command: `ls ${n}`, call: `f${n}`, session: "sub" });
  const rows: LogRow[] = twice([
   toolRow("c1", "npm test"),
   errA("c1", 1),
   toolRow("c2", "npm test"),
   errA("c2", 2),
   foreign(1),
   foreign(2),
   foreign(3), // three foreign rows: the fix is 3 foreign + 1 own rows after the error
   toolRow("c3", "npm install dep"),
   okA("c3"),
  ]);
  const proposals = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  expect(proposals).toHaveLength(2); // the admitted fix plus its shape's prevention hint
  expect(created(proposals[0]!).content).toContain("Last time this error was fixed by: npm install dep");
 });

 test("legacy rows without invocation identity never produce result-fix evidence", () => {
  const rows: LogRow[] = [
   { ts: 1, kind: "tool", tool: "Bash", command: "npm test" },
   { ts: 2, kind: "result", tool: "Bash", error: true, text: "Error: cannot find module 'dep' (code 1)" },
   { ts: 3, kind: "tool", tool: "Bash", command: "npm test" },
   { ts: 4, kind: "result", tool: "Bash", error: true, text: "Error: cannot find module 'dep' (code 2)" },
   { ts: 5, kind: "tool", tool: "Bash", command: "npm install dep" },
   { ts: 6, kind: "result", tool: "Bash", error: false, text: "ok" },
  ];
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]); // readable, but no inferred pairing
 });
});

describe("learn (a2) — issue #36: a narrowed rerun of the failing test runner is verification, never the fix", () => {
 const S = "sess-36";
 const toolRow = (call: string, command: string): LogRow => ({ ts: 0, kind: "tool", tool: "Bash", command, call, session: S });
 const err = (call: string): LogRow => ({ ts: 0, kind: "result", tool: "Bash", error: true, text: "Failures: test_app.py::test_login assert 1 == 2", call, session: S });
 const ok = (call: string): LogRow => ({ ts: 0, kind: "result", tool: "Bash", error: false, text: "passed", call, session: S });
 const read = (call: string, path: string): LogRow[] => [
  { ts: 0, kind: "tool", tool: "Read", path, call, session: S },
  { ts: 0, kind: "result", tool: "Read", error: false, text: "contents", call, session: S },
 ];
 const fixes = (rows: LogRow[]) =>
  learn(twice(rows), { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })
   .map((p) => /fixed by: (.*)/.exec(created(p).content)?.[1])
   .filter((f) => f !== undefined);

 test("recovery credits the real remedy, not the narrowed test-id rerun before the full retry", () => {
  const rows: LogRow[] = [
   toolRow("c1", "uv run pytest"),
   err("c1"),
   toolRow("c2", "uv run pytest"),
   err("c2"),
   ...read("r1", "pyproject.toml"), // investigation pushes the remedy past the 3-row window
   ...read("r2", "tests/test_app.py"),
   toolRow("c3", "uv sync"), // the genuine remedy: reinstall the missing dependency
   ok("c3"),
   toolRow("c4", "uv run pytest tests/test_app.py::test_login"), // narrowed verification
   ok("c4"),
   toolRow("c5", "uv run pytest"), // the full retry
   ok("c5"),
  ];
  expect(fixes(rows)).toEqual(["uv sync"]);
 });

 test("recovery credits the real remedy over a -k rerun carrying an env prefix and cd-prefixed failures", () => {
  const rows: LogRow[] = [
   toolRow("c1", "cd /repo && uv run pytest"),
   err("c1"),
   toolRow("c2", "uv run pytest"),
   err("c2"),
   ...read("r1", "pyproject.toml"),
   ...read("r2", "uv.lock"),
   toolRow("c3", "uv add pytest-mock"),
   ok("c3"),
   toolRow("c4", "CI=1 uv run pytest -k test_login"), // env prefix + -k filter: still just the runner narrowed
   ok("c4"),
   toolRow("c5", "uv run pytest"),
   ok("c5"),
  ];
  expect(fixes(rows)).toEqual(["uv add pytest-mock"]);
 });

 test("near-window: the narrowed rerun sits inside the 3-row window, the remedy just outside it", () => {
  const rows: LogRow[] = [
   toolRow("c1", "python -m pytest"),
   err("c1"),
   toolRow("c2", "python -m pytest"),
   err("c2"),
   toolRow("c3", "python -m pytest tests/test_app.py::test_login"), // slot 1: findFix would name it
   ok("c3"),
   { ts: 0, kind: "prompt", text: "still failing overall", session: S }, // slot 3 closes the window
   toolRow("c4", "python -m pip install dep"), // slot 4: only recovery can reach it
   ok("c4"),
   toolRow("c5", "python -m pytest"),
   ok("c5"),
  ];
  expect(fixes(rows)).toEqual(["python -m pip install dep"]);
 });

 test("no real remedy: a narrowed rerun plus a passing full retry names nothing", () => {
  const rows: LogRow[] = [
   toolRow("c1", "uv run pytest"),
   err("c1"),
   toolRow("c2", "uv run pytest"),
   err("c2"),
   toolRow("c3", "uv run pytest -k test_login"),
   ok("c3"),
   toolRow("c4", "uv run pytest"),
   ok("c4"),
  ];
  expect(fixes(rows)).toEqual([]);
 });

 test("negative control: a genuinely different same-runner invocation stays the fix", () => {
  const rows: LogRow[] = [
   toolRow("c1", "uv run pytest"),
   err("c1"),
   toolRow("c2", "uv run pytest"),
   err("c2"),
   ...read("r1", "pyproject.toml"),
   ...read("r2", "README.md"),
   toolRow("c3", "uv run pytest -p no:randomly"), // changes how the run behaves, not which tests run
   ok("c3"),
   toolRow("c4", "uv run pytest"),
   ok("c4"),
  ];
  expect(fixes(rows)).toEqual(["uv run pytest -p no:randomly"]);
 });

 test("negative control: a non-test remedy keeps its fix status", () => {
  const rows: LogRow[] = [
   toolRow("c1", "npm test"),
   err("c1"),
   toolRow("c2", "npm test"),
   err("c2"),
   toolRow("c3", "npm install dep"),
   ok("c3"),
   toolRow("c4", "npm test"),
   ok("c4"),
  ];
  expect(fixes(rows)).toEqual(["npm install dep"]);
 });

 test("negative control: a full retry failing with the SAME signature still discards the candidate", () => {
  const rows: LogRow[] = [
   toolRow("c1", "uv run pytest"),
   err("c1"),
   toolRow("c2", "uv run pytest"),
   err("c2"),
   ...read("r1", "pyproject.toml"),
   ...read("r2", "uv.lock"),
   toolRow("c3", "uv sync"),
   ok("c3"),
   toolRow("c4", "uv run pytest tests/test_app.py::test_login"),
   ok("c4"),
   toolRow("c5", "uv run pytest"), // the retry fails with the same signature again
   err("c5"),
  ];
  expect(fixes(rows)).toEqual([]);
 });

 for (const selector of ["-k login", "-k=login", '-k "login or logout"', "-k 'login or logout'", '-k="login or logout"']) {
  test(`recovery retains uv sync before selector verification: ${selector}`, () => {
   const rows: LogRow[] = [
    toolRow("c1", "uv run pytest"), err("c1"),
    toolRow("c2", "uv run pytest"), err("c2"),
    ...read("r1", "pyproject.toml"),
    ...read("r2", "uv.lock"), // beyond the 3-row window
    toolRow("c3", "uv sync"), ok("c3"),
    toolRow("c4", `uv run pytest ${selector}`), ok("c4"),
    toolRow("c5", "uv run pytest"), ok("c5"),
   ];
   expect(fixes(rows)).toEqual(["uv sync"]);
  });

  test(`recovery without a genuine remedy learns nothing: ${selector}`, () => {
   const rows: LogRow[] = [
    toolRow("c1", "uv run pytest"), err("c1"),
    toolRow("c2", "uv run pytest"), err("c2"),
    ...read("r1", "pyproject.toml"),
    ...read("r2", "uv.lock"),
    toolRow("c3", `uv run pytest ${selector}`), ok("c3"),
    toolRow("c4", "uv run pytest"), ok("c4"),
   ];
   expect(fixes(rows)).toEqual([]);
  });

  test(`near-window skips selector verification before the real remedy: ${selector}`, () => {
   const rows: LogRow[] = [
    toolRow("c1", "uv run pytest"), err("c1"),
    toolRow("c2", "uv run pytest"), err("c2"),
    toolRow("c3", `uv run pytest ${selector}`), ok("c3"),
    { ts: 0, kind: "prompt", text: "investigate the full failure", session: S },
    toolRow("c4", "uv sync"), ok("c4"), // slot 4: only recovery reaches this
    toolRow("c5", "uv run pytest"), ok("c5"),
   ];
   expect(fixes(rows)).toEqual(["uv sync"]);
  });

  test(`near-window without a genuine remedy learns nothing: ${selector}`, () => {
   const rows: LogRow[] = [
    toolRow("c1", "uv run pytest"), err("c1"),
    toolRow("c2", "uv run pytest"), err("c2"),
    toolRow("c3", `uv run pytest ${selector}`), ok("c3"),
    toolRow("c4", "uv run pytest"), ok("c4"),
   ];
   expect(fixes(rows)).toEqual([]);
  });
 }

 for (const options of [
  "-p=no:randomly", "-t 1000", "-t=1000", "-t 1.5", "-t=1.5", "--unknown=login", "-klogin",
  "-k", "-k=", '-k ""', "-k ''", '-k="   "', "-k=-p",
  "-k --snapshot-update", "-k -p=no:randomly",
  '-k "login', "-k 'login", "-k login&&uv", "-k login;uv", "-k login|uv",
  "-k login>out", '-k "$(uv sync)"', "-k `uv`", "-k login\\",
 ]) {
  test(`non-selection or uncertain syntax is not silently excluded: ${options}`, () => {
   const command = `uv run pytest ${options}`;
   const rows: LogRow[] = [
    toolRow("c1", "uv run pytest"), err("c1"),
    toolRow("c2", "uv run pytest"), err("c2"),
    ...read("r1", "pyproject.toml"),
    ...read("r2", "uv.lock"),
    toolRow("c3", command), ok("c3"),
    toolRow("c4", "uv run pytest"), ok("c4"),
   ];
   expect(fixes(rows)).toEqual([command]);
  });
 }
 // issue #42: output-only flags and ONE trailing read-only filter change what a rerun
 // PRINTS, never what it proves — the narrowed rerun stays verification
 test("issue #42 synthetic repro: -q on the narrowed rerun names nothing", () => {
  const rows: LogRow[] = [
   toolRow("c1", "uv run pytest"),
   err("c1"),
   toolRow("c2", "uv run pytest"),
   err("c2"),
   toolRow("c3", "uv run pytest -k test_login -q"),
   ok("c3"),
   toolRow("c4", "uv run pytest"),
   ok("c4"),
  ];
  expect(fixes(rows)).toEqual([]);
 });

 for (const rerun of [
  "-k test_login -q", "-k test_login -qq", "-k test_login --quiet",
  "tests/test_app.py::test_login -q", "tests/test_app.py::test_login --tb=line",
  "tests/test_app.py::test_login --tb line", "tests/test_app.py::test_login --tb=short --no-header",
  "-k test_login --no-summary --color=no",
  "-k test_login | tail -30", "-k test_login | tail -n 30", "-k test_login | head -20",
  "-k test_login | cat", "tests/test_app.py::test_login | grep -E FAIL",
  "-k test_login 2>&1 | tail -30",
 ]) {
  test(`output-only rider keeps the real remedy, not the rerun: ${rerun}`, () => {
   const rows: LogRow[] = [
    toolRow("c1", "uv run pytest"), err("c1"),
    toolRow("c2", "uv run pytest"), err("c2"),
    ...read("r1", "pyproject.toml"),
    ...read("r2", "uv.lock"),
    toolRow("c3", "uv sync"), ok("c3"),
    toolRow("c4", `uv run pytest ${rerun}`), ok("c4"),
    toolRow("c5", "uv run pytest"), ok("c5"),
   ];
   expect(fixes(rows)).toEqual(["uv sync"]);
  });

  test(`output-only rider without a genuine remedy names nothing: ${rerun}`, () => {
   const rows: LogRow[] = [
    toolRow("c1", "uv run pytest"), err("c1"),
    toolRow("c2", "uv run pytest"), err("c2"),
    ...read("r1", "pyproject.toml"),
    ...read("r2", "uv.lock"),
    toolRow("c3", `uv run pytest ${rerun}`), ok("c3"),
    toolRow("c4", "uv run pytest"), ok("c4"),
   ];
   expect(fixes(rows)).toEqual([]);
  });
 }

 test("issue #42: a failing command ending in a read-only pipe is normalised too", () => {
  const rows: LogRow[] = [
   toolRow("c1", "uv run pytest | tail -30"), err("c1"),
   toolRow("c2", "uv run pytest | tail -30"), err("c2"),
   toolRow("c3", "uv run pytest -k test_login"), ok("c3"),
   toolRow("c4", "uv run pytest | tail -30"), ok("c4"),
  ];
  expect(fixes(rows)).toEqual([]);
 });

 test("issue #42: a failing command carrying an output-only flag is normalised too", () => {
  const rows: LogRow[] = [
   toolRow("c1", "uv run pytest --no-header"), err("c1"),
   toolRow("c2", "uv run pytest --no-header"), err("c2"),
   toolRow("c3", "uv run pytest -k test_login"), ok("c3"),
   toolRow("c4", "uv run pytest --no-header"), ok("c4"),
  ];
  expect(fixes(rows)).toEqual([]);
 });

 // issue #42 preservation: a behavior-changing or uncertain rider keeps remedy status
 for (const rerun of [
  "-k test_login -x", "-k test_login --snapshot-update", "-k test_login -p no:randomly",
  "-k test_login -m slow", "-k test_login --lf", "-k test_login -n 2",
  "-k test_login --collect-only", "-k test_login -W error", "-k test_login -s",
  "-k test_login --maxfail=1",
  "-k test_login | tee log.txt", "-k test_login | sed -n 1,10p", "-k test_login | xargs cat",
  "-k test_login | cat | tail -5", "-k test_login | tail -30 > out.txt",
  "-k test_login | grep $(pwd)",
  "-k test_login > out.txt", "-k test_login && echo green", "-k test_login; echo green",
  '-k "$(uv sync)"',
 ]) {
  test(`behavior-changing or uncertain rerun stays the fix: ${rerun}`, () => {
   const rows: LogRow[] = [
    toolRow("c1", "uv run pytest"), err("c1"),
    toolRow("c2", "uv run pytest"), err("c2"),
    ...read("r1", "pyproject.toml"),
    ...read("r2", "uv.lock"),
    toolRow("c3", `uv run pytest ${rerun}`), ok("c3"),
    toolRow("c4", "uv run pytest"), ok("c4"),
   ];
   expect(fixes(rows)).toEqual([`uv run pytest ${rerun}`]);
  });
 }
});

describe("learn (b) — correction after a tool row", () => {
 test("correction prompt within 2 rows → on:tool reflex with escaped first token", () => {
  const rows: LogRow[] = again([
   { ts: 1, kind: "tool", tool: "Bash", command: "npm i -D left-pad" },
   { ts: 2, kind: "prompt", text: "Don't use npm here, this repo uses pnpm." },
  ]);
  const proposals = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  expect(proposals).toHaveLength(1);
  expect(created(proposals[0]!).content).toContain("on: tool");
  expect(created(proposals[0]!).content).toContain(`match: command~${CD}npm\\b`);
  expect(created(proposals[0]!).content).toContain("Earlier correction after `npm`: Don't use npm here, this repo uses pnpm.");
  expect(proposals[0]!.reason).toContain("(instruction in 2 sessions)");
 });

 test("a correction from a single session is not proposed (#49)", () => {
  const rows: LogRow[] = [
   { ts: 1, kind: "tool", tool: "Bash", command: "npm i -D left-pad", session: "s1" },
   { ts: 2, kind: "prompt", text: "Don't use npm here, this repo uses pnpm.", session: "s1" },
   // the same session repeating itself is still one person's instruction once
   { ts: 3, kind: "tool", tool: "Bash", command: "npm i b", session: "s1" },
   { ts: 4, kind: "prompt", text: "Don't use npm here, this repo uses pnpm.", session: "s1" },
  ];
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("fired/override metadata rows never break learning proximity (audit C7)", () => {
  const withMeta: LogRow[] = [
   { ts: 1, kind: "tool", tool: "bash", command: "npm i -D x", call: "c1", session: "s1" },
   { ts: 2, kind: "result", tool: "bash", error: false, text: "", call: "c1", session: "s1" },
   { ts: 3, kind: "fired", reflex: "r", hash: "h", event: "tool", action: "inject", shadow: false, delivered: true, snippet: "" },
   { ts: 4, kind: "fired", reflex: "r2", hash: "h2", event: "result", action: "inject", shadow: true, delivered: false, snippet: "" },
   { ts: 5, kind: "prompt", text: "no, use pnpm here", session: "s1" },
  ];
  const withoutMeta: LogRow[] = [
   { ts: 1, kind: "tool", tool: "bash", command: "npm i -D x", call: "c1", session: "s1" },
   { ts: 2, kind: "result", tool: "bash", error: false, text: "", call: "c1", session: "s1" },
   { ts: 3, kind: "prompt", text: "no, use pnpm here", session: "s1" },
  ];
  const expectOne = learn(again(withMeta), { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  expect(expectOne).toHaveLength(1); // metadata did not push the correction out of the window
  expect(learn(again(withoutMeta), { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toHaveLength(1); // same learning either way
 });

 test("adjacency never crosses a writer-session boundary (subagents interleave in one log)", () => {
  const rows: LogRow[] = [
   { ts: 1, kind: "tool", tool: "Bash", command: "npm i -D x", call: "c1", session: "main" },
   // a subagent's rows interleave between the main session's tool call and correction
   { ts: 2, kind: "tool", tool: "Bash", command: "npm i -D y", call: "s1", session: "sub" },
   { ts: 3, kind: "prompt", text: "no, use pnpm here", session: "main" }, // 2 semantic rows back, but crossed sessions for the sub row
   { ts: 4, kind: "prompt", text: "sub never corrects anything", session: "sub" },
  ];
  const proposals = learn(again(rows), { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  // the main-session correction still pairs with its own tool row (npm), and the
  // subagent's tool row is not smuggled into main's window
  expect(proposals).toHaveLength(1);
  expect(created(proposals[0]!).content).toContain(`match: command~${CD}npm\\b`);
 });

 test("foreign-session rows never consume this session's window slots (F4)", () => {
  const foreign = (ts: number): LogRow => ({ ts, kind: "tool", tool: "Bash", command: `ls ${ts}`, call: `f${ts}`, session: "sub" });
  // three foreign rows between the main session's tool call and its correction
  const rows: LogRow[] = [
   { ts: 1, kind: "tool", tool: "Bash", command: "npm i -D x", call: "c1", session: "main" },
   foreign(2),
   foreign(3),
   foreign(4),
   { ts: 5, kind: "prompt", text: "no, use pnpm here", session: "main" },
  ];
  const proposals = learn(again(rows), { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  expect(proposals).toHaveLength(1);
  expect(created(proposals[0]!).content).toContain(`match: command~${CD}npm\\b`);
  // the window is still 2 rows OF THE SAME SESSION: a third same-session row hides the tool
  const tooFar: LogRow[] = [
   { ts: 1, kind: "tool", tool: "Bash", command: "npm i -D x", call: "c1", session: "main" },
   foreign(2),
   { ts: 3, kind: "result", tool: "Bash", error: false, text: "", call: "c1", session: "main" },
   { ts: 4, kind: "prompt", text: "hello", session: "main" },
   { ts: 5, kind: "prompt", text: "no, use pnpm here", session: "main" },
  ];
  expect(learn(again(tooFar), { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("regex metachars in the command are escaped", () => {
  const rows: LogRow[] = [
   { ts: 1, kind: "tool", tool: "Bash", command: "./node_modules/.bin/tsc --noEmit" },
   { ts: 2, kind: "prompt", text: "no, run the watcher instead" },
  ];
  const proposals = learn(again(rows), { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  expect(proposals).toHaveLength(1);
  expect(created(proposals[0]!).content).toContain(`match: command~${CD}\\./node_modules/\\.bin/tsc\\b`);
 });

 test("correction 3+ rows after the tool row → nothing", () => {
  const rows: LogRow[] = [
   { ts: 1, kind: "tool", tool: "Bash", command: "npm i -D x" },
   { ts: 2, kind: "result", tool: "Bash", error: false, text: "" },
   { ts: 3, kind: "prompt", text: "hello" },
   { ts: 4, kind: "prompt", text: "never do that again" },
  ];
  expect(learn(again(rows), { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("non-correction prompt → nothing", () => {
  const rows: LogRow[] = [
   { ts: 1, kind: "tool", tool: "Bash", command: "npm i -D x" },
   { ts: 2, kind: "prompt", text: "looks good, thanks" },
  ];
  expect(learn(again(rows), { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("dedupes against existing reflexes by (on, match.source, body)", () => {
  const rows: LogRow[] = [
   { ts: 1, kind: "tool", tool: "Bash", command: "npm i -D left-pad" },
   { ts: 2, kind: "prompt", text: "Don't use npm here, this repo uses pnpm." },
  ];
  const reflexes = [existingReflex({ on: "tool", source: `${CD}npm\\b`, body: "Earlier correction after `npm`: Don't use npm here, this repo uses pnpm." })];
  expect(learn(again(rows), { root: "/repo", learnedDir: dir(), key: KEY, existing: reflexes })).toEqual([]);
 });

 test("dedupes against itself when the pattern repeats", () => {
  const rows: LogRow[] = [
   { ts: 1, kind: "tool", tool: "Bash", command: "npm i -D a" },
   { ts: 2, kind: "prompt", text: "stop using npm" },
   { ts: 3, kind: "tool", tool: "Bash", command: "npm i b" },
   { ts: 4, kind: "prompt", text: "stop using npm" },
  ];
  expect(learn(again(rows), { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toHaveLength(1);
 });

 test("same correction for distinct commands preserves both learned candidates", () => {
  const proposals = learn(
   again([
    { ts: 1, kind: "tool", tool: "bash", command: "npm install" },
    { ts: 2, kind: "prompt", text: "no, use the project wrapper" },
    { ts: 3, kind: "tool", tool: "bash", command: "npx tool" },
    { ts: 4, kind: "prompt", text: "no, use the project wrapper" },
   ]),
   { root: "/repo", learnedDir: dir(), key: KEY, existing: [] },
  );
  expect(proposals).toHaveLength(2);
  expect(created(proposals[0]!).path).not.toBe(created(proposals[1]!).path);
  for (const p of proposals) {
   const parsed = parseReflex(created(p).content, created(p).path, "project");
   if ("message" in parsed) throw new Error(parsed.message);
  }
 });

 test("same source with a different effective field is a different candidate", () => {
  // an existing reflex pinning `tool~` must not absorb a `command~` candidate with the same regex text
  const existing = existingReflex({ on: "tool", source: `${CD}npm\\b`, body: "Earlier correction after `npm`: Use the project wrapper." });
  if (existing.match.kind !== "regex") throw new Error("expected regex matcher");
  existing.match.field = "tool";
  const rows: LogRow[] = [
   { ts: 1, kind: "tool", tool: "Bash", command: "npm i -D a" },
   { ts: 2, kind: "prompt", text: "no, use the project wrapper" },
  ];
  const proposals = learn(again(rows), { root: "/repo", learnedDir: dir(), key: KEY, existing: [existing] });
  expect(proposals).toHaveLength(1); // command~^npm\b is NOT deduped against tool~^npm\b
  expect(created(proposals[0]!).content).toContain(`match: command~${CD}npm\\b`);
 });

 test("an overlong escaped token produces no candidate, not a sliced or broadened matcher", () => {
  const long = `${"x".repeat(400)} file.js`; // the escaped FIRST TOKEN is what lands in the regex
  const rows: LogRow[] = [
   { ts: 1, kind: "tool", tool: "Bash", command: long },
   { ts: 2, kind: "prompt", text: "no, use the project wrapper" },
  ];
  expect(learn(again(rows), { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("distinct candidates survive application and both still match their originating signal", () => {
  const realRoot = mkdtempSync(join(tmpdir(), "reflex-learn-"));
  tmpDirs.push(realRoot);
  mkdirSync(join(realRoot, ".reflex"), { recursive: true });
  const proposals = learn(
   again([
    { ts: 1, kind: "tool", tool: "bash", command: "npm install" },
    { ts: 2, kind: "prompt", text: "no, use the project wrapper" },
    { ts: 3, kind: "tool", tool: "bash", command: "npx tool" },
    { ts: 4, kind: "prompt", text: "no, use the project wrapper" },
   ]),
   { root: realRoot, learnedDir: join(realRoot, ".reflex", "learned"), key: KEY, existing: [] },
  );
  const paths = proposals.map((p) => {
   const outcome = applyProposal(created(p), { root: realRoot });
   expect(outcome.status).toBe("applied");
   return outcome.status === "applied" ? outcome.path : "";
  });
  expect(new Set(paths).size).toBe(2);
  const learned = paths.map((p) => {
   const parsed = parseReflex(readFileSync(p, "utf8"), p, "project");
   if ("message" in parsed) throw new Error(parsed.message);
   return parsed;
  });
  expect(evaluate([{ ...learned[0]!, state: "active" }], { event: "tool", fields: { tool: "bash", command: "npm install" } }, DEFAULT_CONFIG).fired).toHaveLength(1);
  expect(evaluate([{ ...learned[1]!, state: "active" }], { event: "tool", fields: { tool: "bash", command: "npx tool" } }, DEFAULT_CONFIG).fired).toHaveLength(1);
  expect(evaluate([{ ...learned[0]!, state: "active" }], { event: "tool", fields: { tool: "bash", command: "npx tool" } }, DEFAULT_CONFIG).fired).toHaveLength(0);
 });
});

describe("learn — tracebacks, session-bound fixes, storage, provenance", () => {
 const TS = Date.UTC(2026, 9, 15, 12, 0, 0);
 const S = "sess-1";
 const traceback = (exc: string): string =>
  `Traceback (most recent call last):\n  File "/repo/src/y.py", line 3, in <module>\n    run()\n${exc}`;
 const tbErr = (exc: string, ts: number, call: string): LogRow => ({ ts, kind: "result", tool: "Bash", error: true, text: traceback(exc), call, session: S });
 const cmd = (call: string, command: string, ts: number): LogRow => ({ ts, kind: "tool", tool: "Bash", command, call, session: S });
 const ok = (call: string, ts: number): LogRow => ({ ts, kind: "result", tool: "Bash", error: false, text: "ok", call, session: S });
 const ORCH_SEND =
  "env -u PYTHONPATH /usr/local/bin/orca orchestration send --from term_deadbeef-0000 --thread thr_deadbeef00000000 --task-id task_deadbeef0000";

 test("same traceback header, different final exception lines → no grouping, no rule", () => {
  const rows: LogRow[] = [
   cmd("c1", "uv run y.py", 1),
   tbErr("ValueError: cannot reorder 3 items", TS, "c1"),
   cmd("c2", "uv run y.py", 3),
   tbErr("ModuleNotFoundError: No module named 'requests'", TS + 1, "c2"),
   cmd("c3", ORCH_SEND, 5),
   ok("c3", 6),
  ];
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("repeated identical exception line → pattern keyed on the exception, not the header", () => {
  const rows: LogRow[] = twice([
   cmd("c1", "uv run y.py", 1),
   tbErr("ValueError: cannot reorder 3 items", TS, "c1"),
   cmd("c2", "uv run y.py", 3),
   tbErr("ValueError: cannot reorder 9 items", TS + 1, "c2"),
   cmd("c3", "uv add requests", 5),
   ok("c3", 6),
  ]);
  const proposals = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  expect(proposals).toHaveLength(2); // the admitted fix plus its shape's prevention hint
  const p = created(proposals[0]!);
  expect(p.content).toContain("match: text~ValueError: cannot reorder \\d+ items");
  expect(p.content).not.toContain("Traceback");
  const learned = parseReflex(p.content, p.path, "project");
  if ("message" in learned) throw new Error(learned.message);
  const same = evaluate(
   [{ ...learned, state: "active" }],
   { event: "result", fields: { tool: "Bash", text: traceback("ValueError: cannot reorder 42 items") } },
   DEFAULT_CONFIG,
  );
  expect(same.inject.map((f) => f.reflex.body)).toEqual(["Last time this error was fixed by: uv add requests"]);
  // a different exception behind the same generic header must not fire
  const other = evaluate([learned], { event: "result", fields: { tool: "Bash", text: traceback("KeyError: 'other'") } }, DEFAULT_CONFIG);
  expect(other.fired).toEqual([]);
 });

 test("a succeeding session-bound orchestration command is never learned as a fix", () => {
  const rows: LogRow[] = [
   cmd("c1", "uv run y.py", 1),
   tbErr("ValueError: cannot reorder 3 items", TS, "c1"),
   cmd("c2", "uv run y.py", 3),
   tbErr("ValueError: cannot reorder 4 items", TS + 1, "c2"),
   cmd("c3", ORCH_SEND, 5),
   { ts: 6, kind: "result", tool: "Bash", error: false, text: "sent ok", call: "c3", session: S },
  ];
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
  const acme: LogRow[] = [
   cmd("c1", "uv run y.py", 1),
   tbErr("ValueError: cannot reorder 3 items", TS, "c1"),
   cmd("c2", "uv run y.py", 3),
   tbErr("ValueError: cannot reorder 4 items", TS + 1, "c2"),
   cmd("c3", "acme comms send --to intake --thread thr_deadbeef00000000 --topic worker-done", 5),
   ok("c3", 6),
  ];
  expect(learn(acme, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("bare acme/orca verbs without generic handles are not filtered by default, and are filtered when configured via sessionBoundPatterns", () => {
  const bareAcme: LogRow[] = twice([
   cmd("c1", "acme orch open --objective x", 1),
   tbErr("ValueError: cannot reorder 3 items", TS, "c1"),
   cmd("c2", "acme orch open --objective y", 3),
   tbErr("ValueError: cannot reorder 4 items", TS + 1, "c2"),
   cmd("c3", "acme orch open --json", 5),
   ok("c3", 6),
  ]);
  const bareOrcaCorrection: LogRow[] = twice([
   cmd("c1", "orca orchestration send", 1),
   { ts: 2, kind: "prompt", text: "no, pass --json too", session: S },
  ]);

  expect(learn(bareAcme, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] }).length).toBeGreaterThan(0);
  expect(learn(bareOrcaCorrection, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] }).length).toBeGreaterThan(0);

  const patterns = ["\\b(?:orca\\s+orchestration|acme\\s+orch)\\b"];
  expect(learn(bareAcme, { root: "/repo", learnedDir: dir(), key: KEY, existing: [], sessionBoundPatterns: patterns })).toEqual([]);
  expect(learn(bareOrcaCorrection, { root: "/repo", learnedDir: dir(), key: KEY, existing: [], sessionBoundPatterns: patterns })).toEqual([]);
 });

 test("compileSessionBound and learn() reject ReDoS nested-quantifier patterns without stalling", () => {
  expect(compileSessionBound(["(a+)+$", "(a*)*", "(a|aa)+", "(a|a?)+", "([a-z]+)+"])).toEqual([SESSION_BOUND]);
  const validCompiled = compileSessionBound(["(?:orca|acme)\\s+orch"]);
  expect(validCompiled).toHaveLength(2);

  const longCmd = `run ${"a".repeat(30)}!`;
  const rows: LogRow[] = twice([
   cmd("c1", "uv run y.py", 1),
   tbErr("ValueError: cannot reorder 3 items", TS, "c1"),
   cmd("c2", "uv run y.py", 3),
   tbErr("ValueError: cannot reorder 4 items", TS + 1, "c2"),
   cmd("c3", longCmd, 5),
   ok("c3", 6),
  ]);
  const start = Date.now();
  const out = learn(rows, {
   root: "/repo",
   learnedDir: dir(),
   key: KEY,
   existing: [],
   sessionBoundPatterns: ["(a+)+$", "(a*)*", "(a|aa)+"],
  });
  expect(Date.now() - start).toBeLessThan(1000);
  expect(out.length).toBeGreaterThan(0);
 });

 test("compileSessionBound and learn() reject Iter 2 EDA/IDA ReDoS patterns, lookarounds, backreferences, and state-cap overflows without stalling", () => {
  const redosPatterns = [
   "(a+)+$",
   "(a?a)+$",
   "(?:a?a)+$",
   "(?:\\w?\\w)+$",
   "(a?b?a)+$",
   "((?:a|b)?a)+$",
   "([a-z]?[a-z])+$",
   "(a{0,2}a)+$",
   "a+a+a+a+a+a+a+a+a+a+$",
   "\\w+\\w+\\w+\\w+\\w+\\w+\\w+\\w+$",
   "(?:a)+(?:a)+(?:a)+(?:a)+(?:a)+(?:a)+(?:a)+(?:a)+$",
   ".*.*.*.*.*.*.*.*.*.*!$",
   "(?=a)b",
   "(a)\\1",
   "a{1000}",
   "(a{10,20}){10,20}",
  ];
  expect(compileSessionBound(redosPatterns)).toEqual([SESSION_BOUND]);
  for (const p of redosPatterns) {
   expect(compileSessionBoundPattern(p)).toBeUndefined();
   expect(compileSafeRegex(p)).toBeUndefined();
  }

  const longCmd = `run ${"a".repeat(38)}!`;
  const rows: LogRow[] = twice([
   cmd("c1", "uv run y.py", 1),
   tbErr("ValueError: cannot reorder 3 items", TS, "c1"),
   cmd("c2", "uv run y.py", 3),
   tbErr("ValueError: cannot reorder 4 items", TS + 1, "c2"),
   cmd("c3", longCmd, 5),
   ok("c3", 6),
  ]);
  const start = Date.now();
  const out = learn(rows, {
   root: "/repo",
   learnedDir: dir(),
   key: KEY,
   existing: [],
   sessionBoundPatterns: redosPatterns,
  });
  expect(Date.now() - start).toBeLessThan(500);
  expect(out.length).toBeGreaterThan(0);
 });

 test("Thompson NFA matches JS RegExp /i parity for valid CLI patterns and evaluates 10k-char inputs in < 5ms", () => {
  const validCliPatterns = [
   "\\b(?:acme\\s+orch|orca\\s+orchestration)\\b",
   "--from\\s+\\S+",
   "(?:orca|acme)\\s+orch",
   "(?:--?[a-z]+)",
   "(?:--from|--thread)+",
   "\\b(?:term_|thr_|task_|ctx_|run_)[0-9a-f-]{4,}",
   "[(a+)+]",
   "\\(a+\\)+",
   "(?:\\w+|\\d+)",
   "\\u{2}",
   "[^a-z]+",
   "[\\d-a]+",
   "^start$",
  ];
  const sampleInputs = [
   "",
   "acme orch status",
   "ACME\tORCH",
   "orca orchestration send",
   "uv run --from thr_deadbeef-0000",
   "--thread",
   "--from--thread",
   "[(a+)+]",
   "(aaa)+",
   "run term_1234",
   "uu",
   "\u0002",
   "123",
   "9-a",
   "start",
   "START",
   "start\n",
  ];
  for (const p of validCliPatterns) {
   const matcher = compileSessionBoundPattern(p);
   expect(matcher).toBeDefined();
   const jsRe = new RegExp(p, "i");
   for (const input of sampleInputs) {
    expect(matcher!.test(input)).toBe(jsRe.test(input));
   }
  }
  const longInput = `${"a".repeat(10_000)}!`;
  const compiled = compileSessionBound(validCliPatterns);
  // Best of 5: a single cold call on a busy CI runner under --coverage measured 15.6ms (run 46491507734)
  // while matching stays linear. Catastrophic backtracking still exceeds the bound on every attempt.
  for (const m of compiled) {
   let best = Number.POSITIVE_INFINITY;
   for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    m.test(longInput);
    best = Math.min(best, performance.now() - t0);
   }
   expect(best).toBeLessThan(5);
  }
 });

 test("a correction after a session-bound command is not learned", () => {
  const rows: LogRow[] = [
   cmd("c1", "orca orchestration check --terminal term_deadbeef-0000", 1),
   { ts: 2, kind: "prompt", text: "no, use the dispatch id too", session: S },
  ];
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("provenance footer: written into the file, stripped from body, excluded from dedupe", () => {
  const rows: LogRow[] = twice([
   cmd("c1", "uv run y.py", 1),
   tbErr("ValueError: cannot reorder 3 items", TS, "c1"),
   cmd("c2", "uv run y.py", 3),
   tbErr("ValueError: cannot reorder 9 items", TS + 3, "c2"), // trigger row → provenance timestamp
   cmd("c3", "uv add requests", 5),
   ok("c3", 6),
  ]);
  const proposals = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  expect(proposals).toHaveLength(2); // the admitted fix plus its shape's prevention hint
  const footer = `<!-- reflex: learned ${new Date(TS + 3).toISOString()} · project=${KEY} · tool=Bash · sig=valueerror: cannot reorder # items -->`;
  expect(created(proposals[0]!).content).toContain(footer);
  const learned = parseReflex(created(proposals[0]!).content, proposals[0]!.path, "project");
  if ("message" in learned) throw new Error(learned.message);
  expect(learned.body).toBe("Last time this error was fixed by: uv add requests"); // footer never injects
  const prevention = parseReflex(created(proposals[1]!).content, proposals[1]!.path, "project");
  if ("message" in prevention) throw new Error(prevention.message);
  // a re-run against the parsed files dedupes despite the footer's timestamp
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [learned, prevention] })).toEqual([]);
 });
});

describe("learn — one shared log, two worktrees (root filtering)", () => {
 // project.key hashes the REMOTE, so two worktrees of one remote share one log file.
 // A's rows and B's rows interleave; only B contains a correction pattern.
 const A = "C:/wt/proj-a";
 const B = "C:\\wt\\proj-b\\";
 const rows: LogRow[] = [
  { ts: 1, kind: "tool", tool: "Bash", command: "git status", session: "sA", root: A },
  { ts: 2, kind: "tool", tool: "Bash", command: "rm -rf build", session: "sB", root: B },
  { ts: 3, kind: "prompt", text: "Don't use rm here, use node scripts/clean.js.", session: "sB", root: B },
  { ts: 4, kind: "prompt", text: "hello", session: "sA", root: A },
 ];

 test("learning for root A proposes nothing from B's rows (roots normalize: \\, trailing /)", () => {
  expect(learn(again(rows), { root: "C:\\wt\\proj-a\\", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("learning for root B still mines B's correction", () => {
  const proposals = learn(again(rows), { root: "C:/wt/proj-b", learnedDir: dir(), key: KEY, existing: [] });
  expect(proposals).toHaveLength(1);
  expect(created(proposals[0]!).content).toContain(`match: command~${CD}rm\\b`);
 });

 test("legacy rows without root stay usable from any root", () => {
  const legacy: LogRow[] = [
   { ts: 1, kind: "tool", tool: "Bash", command: "npm i -D x" },
   { ts: 2, kind: "prompt", text: "no, use pnpm here" },
  ];
  expect(learn(again(legacy), { root: A, learnedDir: dir(), key: KEY, existing: [] })).toHaveLength(1);
 });
});

describe("learn — fix quality, prevention, stuck loops, path fixes, shift-left", () => {
 const S = "sess-q";
 let n = 0;
 /** one invocation: its tool row and its own correlated result */
 const run = (command: string, error: boolean, text = "Error: build failed in step 3", session = S): LogRow[] => {
  const call = `q${++n}`;
  return [
   { ts: n, kind: "tool", tool: "Bash", command, call, session },
   { ts: n, kind: "result", tool: "Bash", error, text: error ? text : "ok", call, session },
  ];
 };
 const mined = (rows: LogRow[], existing: Reflex[] = []) => learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing }).map((p) => created(p).content);
 const parsed = (content: string): Reflex => {
  const r = parseReflex(content, "/x/l.md", "project");
  if ("message" in r) throw new Error(r.message);
  return { ...r, state: "active" };
 };

 test("a cd-prefixed fix is learned without its machine-specific directory", () => {
  const out = mined(twice([...run("npm run build", true), ...run("npm run build", true), ...run('cd "C:/work/app" && npm ci', false)]));
  expect(out).toHaveLength(2); // the admitted fix plus its shape's prevention hint
  expect(out[0]).toContain("Last time this error was fixed by: npm ci");
  expect(out[0]).not.toContain("C:/work");
 });

 test("multi-line, absolute-path, and unrelated successes are never named as fixes", () => {
  for (const fix of ["node -e \"\nfs.writeFileSync('x')\"", "npm --prefix C:/Users/me/app ci", "gh run list --limit 5"]) {
   expect(mined([...run("npm run build", true), ...run("npm run build", true), ...run(fix, false)])).toEqual([]);
  }
 });

 test("a reliably failing command shape gets an on:tool hint that fires before the error, not on its remedy", () => {
  const out = mined(twice([
   ...run("pnpm build --filter web", true),
   ...run("pnpm build --filter web", true),
   ...run("pnpm build --filter web", true),
   ...run("pnpm -w build", false),
  ]));
  const tool = out.find((c) => c.includes("on: tool"));
  expect(tool).toBeDefined();
  expect(tool).toContain("What worked instead: `pnpm -w build`");
  expect(tool).toContain("failed 6 of 6 times"); // the second session's identical failures count too
  const hint = parsed(tool!);
  const fires = (command: string) => evaluate([hint], { event: "tool", fields: { tool: "Bash", command } }, DEFAULT_CONFIG).fired.length;
  expect(fires("cd web && pnpm build --filter docs")).toBe(1);
  expect(fires("pnpm -w build")).toBe(0);
  expect(fires("pnpm builder")).toBe(0);
 });

 test("a shape that usually succeeds yields no prevention hint", () => {
  const out = mined([
   ...run("pnpm build --filter web", true),
   ...run("pnpm build --filter web", true),
   ...run("pnpm -w build", false),
   ...run("pnpm build --filter api", false),
   ...run("pnpm build --filter docs", false),
  ]);
  expect(out.some((c) => c.includes("on: tool"))).toBe(false);
 });

 test("the same call failing 3x in one session with no fix → a stop-retrying hint; 2x → nothing", () => {
  const three = mined(twice([...run("make deploy", true), ...run("make deploy", true), ...run("make deploy", true)]));
  expect(three).toHaveLength(1);
  expect(three[0]).toContain("Do not retry it unchanged");
  expect(mined(twice([...run("make deploy", true), ...run("make deploy", true)]))).toEqual([]);
 });

 test("path-tool failures resolved by re-reading the file teach that sequence", () => {
  const edit = (call: string, error: boolean): LogRow[] => [
   { ts: 1, kind: "tool", tool: "edit", path: "src\\a.ts", call, session: S },
   { ts: 1, kind: "result", tool: "edit", error, text: error ? "This edit anchors to lines 4 of src/a.ts that were not displayed" : "ok", call, session: S },
  ];
  const out = mined(twice([
   ...edit("e1", true),
   ...edit("e2", true),
   { ts: 2, kind: "tool", tool: "read", path: "src/a.ts", call: "r1", session: S },
   { ts: 2, kind: "result", tool: "read", error: false, text: "...", call: "r1", session: S },
   ...edit("e3", false),
  ]));
  expect(out).toHaveLength(1);
  expect(out[0]).toContain("resolved by running read on the same file first");
  expect(evaluate([parsed(out[0]!)], { event: "result", fields: { tool: "edit", text: "This edit anchors to lines 9 of x/a.ts that were not displayed" } }, DEFAULT_CONFIG).fired).toHaveLength(1);
 });

 test("a failed or never-run helper call is never named as the path fix", () => {
  const edit = (call: string, error: boolean): LogRow[] => [
   { ts: 1, kind: "tool", tool: "edit", path: "src/a.ts", call, session: S },
   { ts: 1, kind: "result", tool: "edit", error, text: error ? "This edit anchors to lines 4 of src/a.ts that were not displayed" : "ok", call, session: S },
  ];
  expect(
   mined([
    ...edit("e1", true),
    ...edit("e2", true),
    { ts: 2, kind: "tool", tool: "read", path: "src/a.ts", call: "r1", session: S },
    { ts: 2, kind: "result", tool: "read", error: true, text: "ENOENT", call: "r1", session: S },
    ...edit("e3", false),
   ]),
  ).toEqual([]);
 });

 test("a banner first line (test runner header) is skipped for the line that names the failure", () => {
  const text = (k: number) => `bun test v1.4.${k} (abc123)\n(fail) parser > rejects empty match`;
  const out = mined(twice([...run("bun test", true, text(1)), ...run("bun test", true, text(2)), ...run("bun install left-pad", false)]));
  expect(out).toHaveLength(2); // the admitted fix plus its shape's prevention hint
  expect(out[0]).toContain("match: text~\\(fail\\) parser > rejects empty match");
 });

 test("Node's echoed source line is skipped for the thrown error line, so distinct errors stay distinct", () => {
  // captured layout: file:line, the failing source (naming BOTH errors), caret, blank, thrown line
  const node = (tok: string) =>
   `C:\\t\\check.cjs:1\nconst s=process.env.X;if(!s)throw new Error("ENV_SLOT_MISSING");else throw new Error("LOCAL_IMPORT_TYPO")\n` +
   `                            ^\n\nError: ${tok}\n    at Object.<anonymous> (C:\\t\\check.cjs:1:35)\n\nNode.js v22.22.2\n`;
  const env = node("ENV_SLOT_MISSING"), typo = node("LOCAL_IMPORT_TYPO");
  expect(errorSignature(env)).toBe("error: env_slot_missing");
  expect(errorSignature(typo)).toBe("error: local_import_typo");
  const envRule = new RegExp(errorPattern(env)!, "i"); // Node layout always yields a line
  expect(envRule.test(env)).toBe(true);
  expect(envRule.test(typo)).toBe(false); // the learned env remedy must not fire on the typo failure
  const out = mined(twice([...run("node check.cjs", true, env), ...run("node check.cjs", true, env), ...run("node check.cjs --slot", false)]));
  expect(out).toHaveLength(2); // the admitted fix plus its command-token delta (#74)
  expect(out[0]).toContain("match: text~Error: ENV_SLOT_MISSING");
  expect(out[1]).toContain("This error was resolved by adding `--slot`.");
 });

 test("outside Node's file:line layout a captured 'Error:' log line does not displace the runner's failure line", () => {
  const cargo = "running 2 tests\ntest tests::foo ... FAILED\nerror: connection reset while dialing db\ntest result: FAILED. 1 passed; 1 failed";
  expect(errorSignature(cargo)).toBe("test tests::foo ... failed");
 });

 test("git fetch chatter keys on git's own diagnostic: two fatals stay two signatures, never the chatter (issue #35)", () => {
  const chatter = "From github.com:org/repo\n * branch            main -> FETCH_HEAD\n * [new ref]         refs/pull/34/head -> FETCH_HEAD\n";
  const lock = `${chatter}error: cannot lock ref refs/heads/main: unable to create lock: File exists\n`;
  const resolve = `${chatter}fatal: could not resolve refs/heads/main: reference broken\n`;
  // the diagnostic line is the signature — identical chatter collapses nothing
  expect(errorSignature(lock)).toBe("error: cannot lock ref main: unable to create lock: file exists");
  expect(errorSignature(resolve)).toBe("fatal: could not resolve main: reference broken");
  const lockRule = new RegExp(errorPattern(lock)!, "i");
  const resolveRule = new RegExp(errorPattern(resolve)!, "i");
  // mid-output matching: each pattern fires on its own raw fetch output (chatter + diagnostic)…
  expect(lockRule.test(lock)).toBe(true);
  expect(resolveRule.test(resolve)).toBe(true);
  // …on the other failure never, on pure chatter never
  expect(lockRule.test(resolve)).toBe(false);
  expect(resolveRule.test(lock)).toBe(false);
  expect(lockRule.test(chatter)).toBe(false);
  expect(resolveRule.test(chatter)).toBe(false);
 });

 test("identical fetch chatter with two different diagnostics yields two remedies keyed on the diagnostics (issue #35)", () => {
  const chatter = "From github.com:org/repo\n * branch            main -> FETCH_HEAD\n";
  const lock = `${chatter}error: cannot lock ref refs/heads/main: File exists\n`;
  const resolve = `${chatter}fatal: could not resolve refs/heads/main: reference broken\n`;
  const out = mined(
   twice([
    ...run("git fetch origin main", true, lock),
    ...run("git fetch origin main", true, lock),
    ...run("git remote prune origin", false),
    ...run("git fetch origin main", true, resolve),
    ...run("git fetch origin main", true, resolve),
    ...run("git fetch origin --no-tags", false),
   ]),
  );
  expect(out.some((c) => c.includes("match: text~error: cannot lock ref \\S*main: File exists") && c.includes("fixed by: git remote prune origin"))).toBe(true);
  expect(out.some((c) => c.includes("match: text~fatal: could not resolve \\S*main: reference broken") && c.includes("fixed by: git fetch origin --no-tags"))).toBe(true);
  // no learned matcher is the chatter: nothing anchors on `From …` or a ref-update line
  expect(out.some((c) => c.includes("match: text~^"))).toBe(false);
  const remedies = out.filter((c) => c.includes("fixed by:")).map((c) => parsed(c));
  const lockRemedy = remedies.find((r) => r.match.kind === "regex" && r.match.regex.source.includes("cannot lock"))!;
  const resolveRemedy = remedies.find((r) => r.match.kind === "regex" && r.match.regex.source.includes("could not resolve"))!;
  expect(evaluate([lockRemedy], { event: "result", fields: { tool: "Bash", text: lock } }, DEFAULT_CONFIG).fired).toHaveLength(1);
  expect(evaluate([resolveRemedy], { event: "result", fields: { tool: "Bash", text: resolve } }, DEFAULT_CONFIG).fired).toHaveLength(1);
  // neither remedy fires on the other failure, and neither on pure chatter
  expect(evaluate([lockRemedy], { event: "result", fields: { tool: "Bash", text: resolve } }, DEFAULT_CONFIG).fired).toEqual([]);
  expect(evaluate([resolveRemedy], { event: "result", fields: { tool: "Bash", text: lock } }, DEFAULT_CONFIG).fired).toEqual([]);
  expect(evaluate([lockRemedy, resolveRemedy], { event: "result", fields: { tool: "Bash", text: chatter } }, DEFAULT_CONFIG).fired).toEqual([]);
 });

 test("git chatter without an error:/fatal: diagnostic admits no candidate — not even error-ish branch names (issue #35)", () => {
  const chatter = (branch: string) => `From github.com:org/repo\n * [new branch]      ${branch} -> origin/${branch}\n../worktrees/${branch}\n`;
  expect(errorSignature(chatter("pr-triage"))).toBeUndefined();
  expect(errorPattern(chatter("pr-triage"))).toBeUndefined();
  // a branch line carrying error wording is still ref chatter, not failure evidence
  expect(errorSignature(chatter("fix-error-handling"))).toBeUndefined();
  // two failures + a fix would mint a remedy if a signature existed; none does
  expect(mined([...run("git fetch origin", true, chatter("pr-triage")), ...run("git fetch origin", true, chatter("pr-triage")), ...run("git remote prune origin", false)])).toEqual([]);
  // and no stuck hint either: 3 identical chatter failures mint nothing
  expect(mined([...run("git fetch origin", true, chatter("pr-triage")), ...run("git fetch origin", true, chatter("pr-triage")), ...run("git fetch origin", true, chatter("pr-triage"))]).filter((c) => c.includes("Do not retry"))).toEqual([]);
 });

 test("a path-only line with no git chatter markers keeps its existing signature — path-like output is not assumed to be git (issue #35)", () => {
  expect(errorSignature("/repo/worktrees/pr-triage")).toBe("pr-triage");
  expect(errorPattern("/repo/worktrees/pr-triage")).toBe("^\\S*pr-triage");
 });

 test("hashline edit anchors with different files, tags, and line lists share one signature", () => {
  const anchor = "this edit anchors to lines # of file that tag never displayed";
  const a = "This edit anchors to lines 12 of src/omp/index.ts that [src/omp/index.ts#FCF7] never displayed (it showed a partial range, a search hit, or a folded summary).\n  12: throw new Error(\"x\")";
  const b = "This edit anchors to lines 419-457 of test/loop/lifecycle.test.ts that [test/loop/lifecycle.test.ts#4EE3] never displayed (it showed a partial range, a search hit, or a folded summary).";
  const c = "This edit anchors to lines 9, 10, 11 of C:\\repo\\app.py that #3F2A never displayed (it showed a partial range,";
  expect(errorSignature(a)).toBe(anchor);
  expect(errorSignature(b)).toBe(anchor);
  expect(errorSignature(c)).toBe(anchor);
  expect(errorSignature("This edit anchors to lines 7 of docs/decisions/905.md that were not fully displayed. Read the file.")).not.toBe(anchor);
  expect(errorSignature("TypeError: x")).not.toBe(errorSignature("KeyError: 'y'"));
  const rule = new RegExp(errorPattern(a)!, "i");
  expect(rule.test(a)).toBe(true);
  expect(rule.test(b)).toBe(true);
  expect(rule.test(c)).toBe(true);
  expect(rule.test("This edit anchors to lines 7 of docs/decisions/905.md that were not fully displayed.")).toBe(false);
  expect(rule.test("Error: 2 errors found in package.json")).toBe(false);
 });

 test("a hashline tag slot does not alternate away the rest of the pattern", () => {
  const text = "This edit anchors to lines 12 of src/a.ts that [src/a.ts#FCF7] never displayed";
  const rule = new RegExp(errorPattern(text)!, "i");
  expect(rule.test(text)).toBe(true);
  expect(rule.test("This edit anchors to lines 3 of lib/app.py that #AB12 never displayed")).toBe(true);
  expect(rule.test("#FCF7 never displayed")).toBe(false);
  expect(rule.test("[src/a.ts#FCF7]")).toBe(false);
 });

 test("a bare file:line folds to the same signature as the same path", () => {
  expect(errorSignature("Error: cannot load app.ts:12")).toBe("error: cannot load file");
  expect(errorSignature("Error: cannot load src/app.ts:12")).toBe("error: cannot load file");
 });

 test("digits in an extensionless basename stay in step between signature and pattern", () => {
  const a = "Error: missing /usr/bin/python3";
  const b = "Error: missing /opt/python4";
  expect(errorSignature(a)).toBe("error: missing python#");
  expect(errorSignature(b)).toBe(errorSignature(a));
  const rule = new RegExp(errorPattern(a)!, "i");
  expect(rule.test(a)).toBe(true);
  expect(rule.test(b)).toBe(true);
  expect(rule.test("Error: missing /usr/bin/python")).toBe(false);
 });

 test("a scrub marker cut by the signature cap still matches the raw token", () => {
  const token = "ghp_abcdefghij";
  const raw = `${"E".repeat(100)} TOKEN=${token} and a long tail past the cap ${"z".repeat(40)}`;
  expect(new RegExp(errorPattern(raw)!, "i").test(raw)).toBe(true);
 });

test("the file slot's extension has a right boundary — config.json does not match config.json5 (PRRT_kwDOVLINh86uLSAA)", () => {
  const rule = new RegExp(errorPattern("Error in config.json")!, "i");
  expect(rule.test("Error in config.json")).toBe(true);
  expect(rule.test("Error in config.json5")).toBe(false);
  expect(errorSignature("Error in config.json5")).toBe("error in config.json#"); // a 5-char extension is not a file slot
  // the boundary must not un-match a same-shaped file: tsconfig.json's pattern still matches package.json
  expect(new RegExp(errorPattern("Error: 2 errors found in tsconfig.json")!, "i").test("Error: 2 errors found in package.json")).toBe(true);
  expect(new RegExp(errorPattern("tsconfig.json:12:5")!, "i").test("tsconfig.json:12:5")).toBe(true);
});

test("a slot cut by the signature cap keeps its whole slot pattern; only literal text is cut (PRRT_kwDOVLINh86uLR_6)", () => {
  for (const pad of [112, 114, 115, 116, 117, 118]) {
    const t = "E".repeat(pad) + " src/x.ts boom";
    expect(new RegExp(errorPattern(t)!, "i").test(t)).toBe(true); // the pattern must fire on the text it was mined from
  }
});

test("a path or basename slot beginning near the cap still matches the raw error (PRRT_kwDOVLINh86uMlgp)", () => {
  const path = "E".repeat(113) + " boom src/very/deep/file.ts failed"; // the path starts at char 118
  expect(new RegExp(errorPattern(path)!, "i").test(path)).toBe(true);
  const base = "E".repeat(113) + " boom /deep/dir boom"; // extensionless basename slot at the same offset
  expect(new RegExp(errorPattern(base)!, "i").test(base)).toBe(true);
});

test("bare dotted tokens that are not files keep distinct signatures (PRRT_kwDOVLINh86uMlgk)", () => {
  expect(errorSignature("TypeError: x.map is not a function")).toBe("typeerror: x.map is not a function");
  expect(errorSignature("TypeError: x.then is not a function")).toBe("typeerror: x.then is not a function");
  expect(errorSignature("TypeError: x.map is not a function")).not.toBe(errorSignature("TypeError: x.then is not a function"));
  expect(errorSignature("ModuleNotFoundError: No module named 'foo.bar'")).toBe("modulenotfounderror: no module named 'foo.bar'");
  expect(errorSignature("ModuleNotFoundError: No module named 'foo.baz'")).toBe("modulenotfounderror: no module named 'foo.baz'");
  expect(errorSignature("ModuleNotFoundError: No module named 'foo.bar'")).not.toBe(errorSignature("ModuleNotFoundError: No module named 'foo.baz'"));
});

 test("a project stop guard blocking in 3 sessions is surfaced at prompt time; pack guards are not", () => {
  const guard = (scope: "project" | "pack"): Reflex => ({ ...existingReflex({ on: "tool", source: "x", body: "Run the tests first." }), on: "stop", do: "block", state: "active", scope });
  const blocks = (g: Reflex): LogRow[] => ["s1", "s2", "s3"].map((session, i) => ({
   ts: i, kind: "fired", reflex: g.id, hash: g.hash, event: "stop", action: "block", shadow: false, delivered: true, snippet: g.body, session,
  }));
  const project = guard("project");
  const out = mined(blocks(project), [project]);
  expect(out).toHaveLength(1);
  expect(out[0]).toContain("on: prompt");
  expect(out[0]).toContain("will require: Run the tests first.");
  const pack = guard("pack");
  expect(mined(blocks(pack), [pack])).toEqual([]);
  expect(mined(blocks(project).slice(0, 2), [project])).toEqual([]); // 2 sessions: not yet a pattern
 });

 test("an identity tombstoned by an outcome verdict is never proposed again", () => {
  const rows = [...run("npm run build", true), ...run("npm run build", true), ...run("npm ci", false)];
  const [content] = mined(twice(rows));
  const identity = identityDigest(parsed(content!));
  const tomb: LogRow = { ts: 99, kind: "verdict", reflex: "x", hash: "h", identity, reason: "outcome: no measurable help" };
  // the prevention hint carries its own identity; only the tombstoned remedy must vanish
  expect(mined([...twice(rows), tomb]).filter((c) => c.includes("fixed by:"))).toEqual([]);
 });
});

describe("learn — issue #8: failure-evidence admission and lane provenance", () => {
 const S = "sess-8";
 const tool = (call: string, command: string, root = "/repo"): LogRow => ({ ts: 0, kind: "tool", tool: "bash", command, call, session: S, root });
 const flagged = (call: string, text: string, root = "/repo"): LogRow => ({ ts: 0, kind: "result", tool: "bash", error: true, text, call, session: S, root });
 const ok = (call: string, root = "/repo"): LogRow => ({ ts: 0, kind: "result", tool: "bash", error: false, text: "ok", call, session: S, root });
 const LANE = "0a1b2c3d4e5f6071";

 test("aggregate-error blank and whitespace stdout never mints a match-everything remedy", () => {
  const rows: LogRow[] = [
   tool("c1", "grep foo out | head"), flagged("c1", ""),
   tool("c2", "grep foo out | head"), flagged("c2", "   "),
   tool("c3", "cat out"), ok("c3"),
  ];
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("a literal zero count is not failure evidence", () => {
  const rows: LogRow[] = [
   tool("c1", "gh api comments --jq length"), flagged("c1", "0"),
   tool("c2", "gh api comments --jq length"), flagged("c2", "0"),
   tool("c3", "gh api comments"), ok("c3"),
  ];
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test("host-flagged errors with real text still learn (bare zero-count words included)", () => {
  const rows: LogRow[] = twice([
   tool("c1", "gh pr view 1"), flagged("c1", "0 comments on pull request"),
   tool("c2", "gh pr view 2"), flagged("c2", "0 comments on pull request"),
   tool("c3", "gh pr review 1 --comment -b ok"), ok("c3"), // a state-changing fix; read-only commands never qualify (#33)
  ]);
  const p = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  expect(p).toHaveLength(1);
  expect(created(p[0]!).content).toContain("match: text~^\\d+ comments on pull request");
 });

 test("lane digest is stamped in the footer and parsed back as rule provenance", () => {
  const rows: LogRow[] = twice([
   tool("c1", "pytest -q a.py"), flagged("c1", "AssertionError: drift 1"),
   tool("c2", "pytest -q a.py"), flagged("c2", "AssertionError: drift 2"),
   tool("c3", "pytest -x fix.py"), ok("c3"),
  ]);
  const p = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [], lane: LANE });
  expect(created(p[0]!).content).toContain(` · lane=${LANE} -->`);
  const parsed = parseReflex(created(p[0]!).content, created(p[0]!).path, "project");
  if ("message" in parsed) throw new Error(parsed.message);
  expect(parsed.learned).toBe(true);
  expect(parsed.learnedLane).toBe(LANE);
  // the lane lives in the footer only: body and dedupe identity are unchanged
  expect(parsed.body).toBe("Last time this error was fixed by: pytest -x fix.py");
  const prevention = parseReflex(created(p[1]!).content, created(p[1]!).path, "project");
  if ("message" in prevention) throw new Error(prevention.message);
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [parsed, prevention] })).toEqual([]);
 });

 test("without a lane the footer stays lane-free but still marks the rule learned", () => {
  const rows: LogRow[] = twice([
   tool("c1", "pytest -q b.py"), flagged("c1", "ValueError: drift 1"),
   tool("c2", "pytest -q b.py"), flagged("c2", "ValueError: drift 2"),
   tool("c3", "pytest -x fixb.py"), ok("c3"),
  ]);
  const p = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  expect(created(p[0]!).content).not.toContain("lane=");
  const parsed = parseReflex(created(p[0]!).content, created(p[0]!).path, "project");
  if ("message" in parsed) throw new Error(parsed.message);
  expect(parsed.learned).toBe(true);
  expect(parsed.learnedLane).toBeUndefined();
 });

 test("rootless legacy evidence mints a lane-less remedy even when a lane is offered", () => {
  // explicit literals: a helper's `undefined` argument would fall back to the rooted default
  const rows: LogRow[] = twice([
   { ts: 0, kind: "tool", tool: "bash", command: "pytest -q c.py", call: "c1", session: S },
   { ts: 0, kind: "result", tool: "bash", error: true, text: "KeyError: drift 1", call: "c1", session: S },
   { ts: 0, kind: "tool", tool: "bash", command: "pytest -q c.py", call: "c2", session: S },
   { ts: 0, kind: "result", tool: "bash", error: true, text: "KeyError: drift 2", call: "c2", session: S },
   { ts: 0, kind: "tool", tool: "bash", command: "pytest -x fixc.py", call: "c3", session: S },
   { ts: 0, kind: "result", tool: "bash", error: false, text: "ok", call: "c3", session: S },
  ]);
  const p = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [], lane: LANE });
  expect(p).toHaveLength(2); // the lane-less fix plus its shape's lane-less prevention hint
  expect(created(p[0]!).content).not.toContain("lane=");
 });

 test("a sibling lane re-mines the same error and fix into its own file (gate: independent re-mining)", () => {
  const rows: LogRow[] = twice([
   tool("c1", "pytest -q d.py"), flagged("c1", "IndexError: drift 1"),
   tool("c2", "pytest -q d.py"), flagged("c2", "IndexError: drift 2"),
   tool("c3", "pytest -x fixd.py"), ok("c3"),
  ]);
  const other = "ffffffffffffffff";
  const a = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [], lane: LANE });
  expect(a).toHaveLength(2); // the stamped fix plus its shape's stamped prevention hint
  const parsedA = parseReflex(created(a[0]!).content, created(a[0]!).path, "project");
  if ("message" in parsedA) throw new Error(parsedA.message);
  const prevA = parseReflex(created(a[1]!).content, created(a[1]!).path, "project");
  if ("message" in prevA) throw new Error(prevA.message);
  // lane B independently observes the same evidence: not a duplicate of lane A's file
  const b = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [parsedA], lane: other });
  expect(b).toHaveLength(2);
  expect(created(b[0]!).content).toContain(` · lane=${other} -->`);
  expect(created(b[0]!).path).not.toBe(created(a[0]!).path);
  // same lane re-observing IS a duplicate
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [parsedA, prevA], lane: LANE })).toEqual([]);
 });

 test("a lane-less legacy file never blocks rooted re-mining beside it (gate: recovery)", () => {
  // gate r2: the retained rootless prefix that minted the legacy file STAYS in the
  // log — recovery must hold in mixed history, not only a fully-rooted re-mine
  const prefix: LogRow[] = [
   { ts: 0, kind: "tool", tool: "bash", command: "pytest -q e.py", call: "p1", session: S },
   { ts: 0, kind: "result", tool: "bash", error: true, text: "OSError: drift 1", call: "p1", session: S },
   { ts: 0, kind: "tool", tool: "bash", command: "pytest -q e.py", call: "p2", session: S },
   { ts: 0, kind: "result", tool: "bash", error: true, text: "OSError: drift 2", call: "p2", session: S },
   { ts: 0, kind: "tool", tool: "bash", command: "pytest -x oldfix.py", call: "p3", session: S },
   { ts: 0, kind: "result", tool: "bash", error: false, text: "ok", call: "p3", session: S },
  ];
  // admission (SPEC §10.1): the rooted evidence replays in a second writer session; the
  // rootless prefix stays single-session so its old remedy cannot tie with the rooted one
  const rows: LogRow[] = [
   ...prefix,
   ...twice([
    tool("c1", "pytest -q e.py"), flagged("c1", "OSError: drift 3"),
    tool("c2", "pytest -q e.py"), flagged("c2", "OSError: drift 4"),
    tool("c3", "pytest -x fixe.py"), ok("c3"),
   ]),
  ];
  const legacy = learn(twice(prefix), { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  expect(legacy).toHaveLength(2); // the lane-less remedy plus its shape's lane-less prevention hint
  const parsedLegacy = parseReflex(created(legacy[0]!).content, created(legacy[0]!).path, "project");
  if ("message" in parsedLegacy) throw new Error(parsedLegacy.message);
  const parseAll = (ps: Proposal[]): Reflex[] =>
   ps.map((p) => {
    const parsed = parseReflex(created(p).content, created(p).path, "project");
    if ("message" in parsed) throw new Error(parsed.message);
    return parsed;
   });
  // the advertised recovery: rooted evidence re-mines WITH a lane, beside the legacy
  // file AND beside the retained rootless prefix. Mixed history may also mint an
  // intermediate lane-less copy (its threshold leaned on the rootless rows) — the
  // recovery claim is the DISTINCT lane-stamped proposal, so assert on that one
  const again = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [parsedLegacy], lane: LANE });
  // the admitted remedy's prevention hint is lane-stamped too; the recovery claim is the remedy
  const stamped = again.filter((p) => created(p).content.includes(` · lane=${LANE} -->`) && created(p).content.includes("fixed by:"));
  expect(stamped).toHaveLength(1);
  expect(created(stamped[0]!).path).not.toBe(created(legacy[0]!).path);
  expect(created(stamped[0]!).content).toContain(` · lane=${LANE} -->`);
  expect(created(stamped[0]!).content).toContain("Last time this error was fixed by: pytest -x fixe.py");
  // the legacy file is preserved: no proposal ever targets its path again
  for (const p of again) expect(created(p).path).not.toBe(created(legacy[0]!).path);
  // same-lane recall: with the stamped file on disk, this lane re-observing is a no-op
  const onDisk = [parsedLegacy, ...parseAll(again)];
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: onDisk, lane: LANE })).toEqual([]);
  // sibling-lane isolation: a foreign lane still mints its own stamped copy
  const sibling = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: onDisk, lane: "ffffffffffffffff" });
  expect(sibling).toHaveLength(1); // only the remedy re-mines lane-stamped: its prevention stays lane-less
  expect(created(sibling[0]!).content).toContain(" · lane=ffffffffffffffff -->");
  expect(created(sibling[0]!).path).not.toBe(created(stamped[0]!).path);
 });

 test("a rootless failure never counts toward a rooted candidate's threshold (gate r2)", () => {
  // total failures reach the threshold, but only ONE is rooted: a candidate backed
  // partly by rootless evidence must stay lane-less even with a rooted fix
  // admission (SPEC §10.1) needs the remedy derived in a second session; that replay
  // stays rootless so the rooted threshold is still met by ONE rooted failure alone
  const rows: LogRow[] = [
   { ts: 0, kind: "tool", tool: "bash", command: "pytest -q f.py", call: "c1", session: S },
   { ts: 0, kind: "result", tool: "bash", error: true, text: "RuntimeError: drift 1", call: "c1", session: S },
   tool("c2", "pytest -q f.py"), flagged("c2", "RuntimeError: drift 2"),
   tool("c3", "pytest -x fixf.py"), ok("c3"),
   { ts: 0, kind: "tool", tool: "bash", command: "pytest -q f.py", call: "c1r", session: `${S}~2` },
   { ts: 0, kind: "result", tool: "bash", error: true, text: "RuntimeError: drift 3", call: "c1r", session: `${S}~2` },
   { ts: 0, kind: "tool", tool: "bash", command: "pytest -x fixf.py", call: "c3r", session: `${S}~2` },
   { ts: 0, kind: "result", tool: "bash", error: false, text: "ok", call: "c3r", session: `${S}~2` },
  ];
  const p = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [], lane: LANE });
  expect(p).toHaveLength(2); // the lane-less fix plus its shape's lane-less prevention hint
  expect(created(p[0]!).content).not.toContain("lane=");
 });

 test("a rooted threshold with a rootless fix command stays lane-less (fix rows must be rooted too)", () => {
  const rows: LogRow[] = twice([
   tool("c1", "pytest -q g.py"), flagged("c1", "LookupError: drift 1"),
   tool("c2", "pytest -q g.py"), flagged("c2", "LookupError: drift 2"),
   { ts: 0, kind: "tool", tool: "bash", command: "pytest -x fixg.py", call: "c3", session: S },
   ok("c3"),
  ]);
  const p = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [], lane: LANE });
  expect(p).toHaveLength(2); // the lane-less fix plus its shape's lane-less prevention hint
  expect(created(p[0]!).content).not.toContain("lane=");
 });
});

describe("learn — issue #41: a shared launcher word is not relatedness", () => {
 const S = "sess-41";
 const toolRow = (call: string, command: string): LogRow => ({ ts: 0, kind: "tool", tool: "Bash", command, call, session: S });
 const err = (call: string, text: string): LogRow => ({ ts: 0, kind: "result", tool: "Bash", error: true, text, call, session: S });
 const ok = (call: string): LogRow => ({ ts: 0, kind: "result", tool: "Bash", error: false, text: "ok", call, session: S });
 const SERVE_ERR = "Service mode does not accept async or timeout; use ready.timeout for readiness.";

 const fixes = (rows: LogRow[]): string[] =>
  learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })
   .map((p) => /fixed by: (.*)/.exec(created(p).content)?.[1])
   .filter((f) => f !== undefined);

 /** the episode in two sessions: admission (#47) needs remedy evidence in both, so a "not the fix"
  * expectation is decided by relatedness, never by single-session rejection */
 const twoFailsThen = (failCmd: string, errText: string, fixCmd: string): LogRow[] => {
  const one = [toolRow("c1", failCmd), err("c1", errText), toolRow("c2", failCmd), err("c2", errText), toolRow("c3", fixCmd), ok("c3")];
  return [...one, ...one.map((r) => ({ ...r, session: `${S}-b` }))];
 };

 test("#41 repro: 'uv run pytest' is not the fix for 'uv run serve' failures", () => {
  expect(fixes(twoFailsThen("uv run serve --async", SERVE_ERR, "uv run pytest tests/x.py -q"))).toEqual([]);
 });

 test("'uv run serve --ready' after the same failures stays the fix", () => {
  expect(fixes(twoFailsThen("uv run serve --async", SERVE_ERR, "uv run serve --ready"))).toEqual(["uv run serve --ready"]);
 });

 test("real-log shape: 'uv run python -m pytest … | grep …' is not a fix for 'uv run serve' failures", () => {
  expect(fixes(twoFailsThen("uv run serve --async", SERVE_ERR, 'uv run python -m pytest tests/x.py -q | grep -E "passed|failed"'))).toEqual([]);
 });

 test("'python -m serve --ready' behind a different launcher stays the fix", () => {
  expect(fixes(twoFailsThen("uv run serve --async", SERVE_ERR, "python -m serve --ready"))).toEqual(["python -m serve --ready"]);
 });

 test("'pnpm build' is not the fix for 'pnpm test' failures", () => {
  expect(fixes(twoFailsThen("pnpm test", "Error: vitest run failed", "pnpm build"))).toEqual([]);
 });

 test("'npm run build' is not the fix for 'npm test' failures", () => {
  expect(fixes(twoFailsThen("npm test", "Error: vitest run failed", "npm run build"))).toEqual([]);
 });

 test("'npx jest' is not the fix for 'npx vitest' failures", () => {
  expect(fixes(twoFailsThen("npx vitest run", "Error: vitest run failed", "npx jest --runInBand"))).toEqual([]);
 });

 test("'uv sync' under the same wrapper keeps its remedy status (#36 plumbing)", () => {
  expect(fixes(twoFailsThen("uv run pytest", "Failures: test_app.py::test_login assert 1 == 2", "uv sync"))).toEqual(["uv sync"]);
 });
});

describe("learn (a3) — issue #43: a multi-stage recovery does not credit its last command", () => {
 // The issue fixture: test.cjs checks generated/state.json (schema) BEFORE generated/config.json
 // (config); compile-schema writes only the schema state, init-config only the configuration, so
 // neither command alone repairs the schema failure. Session 1 retries between the two stages
 // (the schema error becomes the config error); session 2 runs both stages, then one passing retry.
 const SCHEMA_ERR = "Error: E6 generated schema module missing";
 const CONFIG_ERR = "Error: E6 local configuration missing";
 const tool = (call: string, command: string, session: string): LogRow => ({ ts: 0, kind: "tool", tool: "Bash", command, call, session });
 const err = (call: string, text: string, session: string): LogRow => ({ ts: 0, kind: "result", tool: "Bash", error: true, text, call, session });
 const ok = (call: string, session: string): LogRow => ({ ts: 0, kind: "result", tool: "Bash", error: false, text: "ok", call, session });
 const read = (call: string, path: string, session: string): LogRow[] => [
  { ts: 0, kind: "tool", tool: "Read", path, call, session },
  { ts: 0, kind: "result", tool: "Read", error: false, text: "contents", call, session },
 ];

 interface SessionCmds {
  test: string;
  schema: string;
  config: string;
 }
 /** One training session: schema failure → investigation → schema stage → (optional retry) → config stage → passing retry. */
 const session = (s: string, retryText: string | undefined, cmds: SessionCmds): LogRow[] => {
  const rows: LogRow[] = [
   tool("t1", cmds.test, s),
   err("t1", SCHEMA_ERR, s),
   { ts: 0, kind: "prompt", text: "check what is on disk", session: s }, // pushes the remedy past the 3-row window
   ...read("r1", "generated/state.json", s),
   tool("t2", cmds.schema, s),
   ok("t2", s),
  ];
  if (retryText !== undefined) rows.push(tool("t3", cmds.test, s), err("t3", retryText, s));
  rows.push(tool("t4", cmds.config, s), ok("t4", s), tool("t5", cmds.test, s), ok("t5", s));
  return rows;
 };

 const NODE: SessionCmds = { test: "node test.cjs", schema: "node scripts/compile-schema.cjs", config: "node scripts/init-config.cjs --profile test" };
 // Related to the failing check by >=30% token overlap beyond the shared first word, so the
 // regression survives lane #41 tightening launcher-first-word relatedness.
 const TOKENS: SessionCmds = { test: "npm run verify config", schema: "npm run compile schema config", config: "npm run init config" };

 const mined = (rows: LogRow[]): string[] => learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] }).map((p) => created(p).content);
 /** fix-command bodies whose candidate belongs to the given error signature */
 const fixesFor = (contents: string[], signature: RegExp): string[] =>
  contents
   .filter((c) => signature.test(c) && c.includes("fixed by: "))
   .map((c) => /fixed by: (.*)/.exec(c)?.[1])
   .filter((f): f is string => f !== undefined);
 const schemaSig = /generated schema module missing/;

 for (const [name, cmds] of [["node launcher", NODE], ["token overlap", TOKENS]] as const) {
  // admission (#47) needs the remedy in two sessions: the issue's session pair, seen twice
  test(`${name}: the two issue sessions mined together credit the demonstrated schema stage, never init-config`, () => {
   const contents = mined([...session("s1", CONFIG_ERR, cmds), ...session("s2", undefined, cmds), ...session("s3", CONFIG_ERR, cmds), ...session("s4", undefined, cmds)]);
   const schemaFixes = fixesFor(contents, schemaSig);
   // the recovery of session 2 proves a two-command SEQUENCE; session 1's error transition
   // (schema → config after the schema stage alone) demonstrates the first stage
   expect(schemaFixes).not.toContain(cmds.config);
   expect(schemaFixes).toContain(cmds.schema);
   for (const body of fixesFor(contents, /.*/)) expect(body).not.toContain("&&"); // never a synthesized compound
  });

  test(`${name}: session 2 alone has a single schema occurrence → nothing is mined`, () => {
   const contents = mined(session("s2", undefined, cmds));
   expect(fixesFor(contents, schemaSig)).toEqual([]);
   expect(fixesFor(contents, /.*/)).toEqual([]);
  });

  test(`${name}: retried sessions (issue session 1 shape) keep crediting the schema stage`, () => {
   const contents = mined(["s1", "s2", "s3", "s4"].flatMap((s) => session(s, CONFIG_ERR, cmds)));
   expect(fixesFor(contents, schemaSig)).toEqual([cmds.schema]);
  });
 }

 test("a same-signature retry between the stages disproves the first: the last candidate before the passing retry stands", () => {
  const cmds = NODE;
  const rows = (s: string): LogRow[] => [
   tool("c1", cmds.test, s),
   err("c1", SCHEMA_ERR, s),
   tool("c2", cmds.test, s),
   err("c2", SCHEMA_ERR, s), // count 2: mined here
   { ts: 0, kind: "prompt", text: "check what is on disk", session: s },
   ...read("r1", "generated/state.json", s),
   tool("c3", cmds.schema, s),
   ok("c3", s),
   tool("c4", cmds.test, s),
   err("c4", SCHEMA_ERR, s), // same signature: the schema stage alone repaired nothing
   tool("c5", cmds.config, s),
   ok("c5", s),
   tool("c6", cmds.test, s),
   ok("c6", s),
  ];
  expect(fixesFor(mined([...rows("s1"), ...rows("s2")]), schemaSig)).toEqual([cmds.config]);
 });
});

describe("learn — issue #59: procedures that recur across sessions (chains, start-up hints)", () => {
 const SCHEMA_ERR = "Error: generated schema module missing";
 const CONFIG_ERR = "Error: local configuration missing";
 const LANE = "7f3e2d1c0b9a8065";

 /** per-session Bash row factory; a `root` on every row makes the session rooted (issue #8) */
 const sess = (s: string, root?: string) => {
  let n = 0;
  const tool = (command: string, ok: boolean, text: string): LogRow[] => {
   const call = `${s}-${n++}`;
   return root === undefined
    ? [
     { ts: n, kind: "tool", tool: "Bash", command, call, session: s },
     { ts: n, kind: "result", tool: "Bash", error: !ok, text, call, session: s },
    ]
    : [
     { ts: n, kind: "tool", tool: "Bash", command, call, session: s, root },
     { ts: n, kind: "result", tool: "Bash", error: !ok, text, call, session: s, root },
    ];
  };
  return tool;
 };

 interface Cmds {
  test: string;
  schema: string;
  config: string;
  other: string;
  decoy: string;
  rebuild: string;
  check: string;
 }
 const NODE: Cmds = { test: "node test.cjs", schema: "node scripts/compile-schema.cjs", config: "node scripts/init-config.cjs --profile test", other: "node scripts/other.cjs", decoy: "node scripts/decoy.cjs", rebuild: "node scripts/rebuild.cjs", check: "node check.cjs" };
 // token overlap beyond the wrapper carries relatedness where a shared launcher head alone would not (#41)
 const TOKENS: Cmds = { test: "npm run verify config", schema: "npm run compile schema config", config: "npm run init config", other: "npm run other config", decoy: "npm run decoy config", rebuild: "npm run rebuild config", check: "npm run audit config" };

 const mined = (rows: LogRow[], lane?: string): string[] =>
  learn(rows, lane === undefined ? { root: "/repo", learnedDir: dir(), key: KEY, existing: [] } : { root: "/repo", learnedDir: dir(), key: KEY, existing: [], lane }).map((p) => created(p).content);
 /** fix-command first body lines whose candidate belongs to the given error signature */
 const fixesFor = (contents: string[], signature: RegExp): string[] =>
  contents
   .filter((c) => signature.test(c) && c.includes("fixed by: "))
   .map((c) => /fixed by: (.*)/.exec(c)?.[1])
   .filter((f): f is string => f !== undefined);
 const startup = (contents: string[]): string[] => contents.filter((c) => c.includes("on: prompt") && c.includes("Known start-up failure"));
 const schemaSig = /generated schema module missing/;
 const inOrder = (steps: string[]): string => steps.map((s) => `\`${s}\``).join(", then ");

 /** two-stage setup: a retry between the stages fails with a DIFFERENT error, proving the first stage (#43) */
 const twoStage = (s: string, c: Cmds, retestBetween: boolean): LogRow[] => {
  const t = sess(s);
  return [
   ...t(c.test, false, SCHEMA_ERR),
   ...t(c.schema, true, "codegen done"),
   ...(retestBetween ? t(c.test, false, CONFIG_ERR) : []),
   ...t(c.config, true, "config ready"),
   ...t(c.test, true, "PASS"),
  ];
 };
 const oneFix = (s: string, c: Cmds, fix: string): LogRow[] => {
  const t = sess(s);
  return [...t(c.test, false, SCHEMA_ERR), ...t(fix, true, "ok"), ...t(c.test, true, "PASS")];
 };

 for (const [name, c] of [["node launcher", NODE], ["token overlap", TOKENS]] as const) {
  test(`${name}: two sessions recovering through both stages name the full chain, not the bare last stage`, () => {
   const contents = mined([...twoStage("a", c, true), ...twoStage("b", c, false)]);
   // a DIFFERENT follow-up error keeps the earlier step, so the procedure is both stages in order
   expect(fixesFor(contents, schemaSig)).toEqual([inOrder([c.schema, c.config])]);
   expect(startup(contents)).toEqual([expect.stringContaining(`Run first: ${inOrder([c.schema, c.config])}. Then \`${c.test}\`.`)]);
  });

  test(`${name}: an independently demonstrated stage keeps first-line credit; the chain rides along as the procedure`, () => {
   // the #43 four-session shape: s1/s3 retry between the stages (demonstrating the schema
   // stage), s2/s4 run both stages before one passing retry — three candidate-bearing sessions
   const contents = mined([...twoStage("s1", c, true), ...twoStage("s2", c, false), ...twoStage("s3", c, true), ...twoStage("s4", c, false)]);
   expect(fixesFor(contents, schemaSig)).toEqual([c.schema]); // the demonstrated stage, unchanged
   expect(contents.join("\n")).toContain(`Recovery procedure: ${inOrder([c.schema, c.config])}`);
   expect(startup(contents).join("\n")).toContain(`Run first: ${inOrder([c.schema, c.config])}. Then \`${c.test}\`.`);
  });

  test(`${name}: a retry failing with the SAME signature resets the procedure; the stage that repaired names the fix`, () => {
   const sameAgain = (s: string): LogRow[] => {
    const t = sess(s);
    return [
     ...t(c.test, false, SCHEMA_ERR),
     ...t(c.schema, true, "codegen done"),
     ...t(c.test, false, SCHEMA_ERR), // identical failure: the first stage repaired nothing
     ...t(c.other, true, "ok"),
     ...t(c.test, true, "PASS"),
    ];
   };
   const contents = mined([...sameAgain("a"), ...sameAgain("b")]);
   expect(fixesFor(contents, schemaSig)).toEqual([c.other]); // the classic path lands on the real remedy
   expect(fixesFor(contents, /.*/).filter((f) => f.includes(", then "))).toEqual([]); // never a chain
   expect(contents.filter((x) => x.includes("Recovery procedure:"))).toEqual([]);
   const hints = startup(contents);
   expect(hints).toHaveLength(1);
   expect(hints[0]).toContain(`Run first: \`${c.other}\`. Then \`${c.test}\`.`);
   expect(hints[0]).not.toContain(c.schema); // the disproved stage never re-enters any procedure
  });

  test(`${name}: the same recovery in two sessions becomes a first-prompt hint; one session alone is not`, () => {
   const proposals = learn([...oneFix("a", c, c.schema), ...oneFix("b", c, c.schema)], { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
   const hint = proposals.find((p) => p.kind === "create" && p.content.includes("Known start-up failure"));
   if (!hint || hint.kind !== "create") throw new Error("expected a start-up hint proposal");
   expect(hint.content).toContain("match: text~\\S");
   expect(hint.content).toContain(`Known start-up failure in this project: \`${c.test}\` fails with`);
   expect(hint.content).toContain(`Run first: \`${c.schema}\`. Then \`${c.test}\`.`);
   // injected at the FIRST prompt of a later session, before any command runs
   const parsed = parseReflex(hint.content, hint.path, "project");
   if ("message" in parsed) throw new Error(parsed.message);
   expect(parsed.once).toBe("session");
   const fired = evaluate([{ ...parsed, state: "active" }], { event: "prompt", fields: { text: "start where we left off" } }, DEFAULT_CONFIG);
   const bodies = fired.inject.map((f) => f.reflex.body);
   expect(bodies).toHaveLength(1);
   expect(bodies[0]).toContain(`Run first: \`${c.schema}\`. Then \`${c.test}\`.`);
   expect(startup(mined(oneFix("solo", c, c.schema)))).toEqual([]); // one session is not a pattern (#47)
  });
 }

 {
  const c = TOKENS;

  test("an informed session (setup, then a first-run pass) counts as the second session of start-up evidence", () => {
   const failed = sess("a");
   const informed = sess("b");
   const rows: LogRow[] = [
    ...failed(c.test, false, SCHEMA_ERR),
    ...failed(c.schema, true, "codegen done"),
    ...failed(c.test, true, "PASS"),
    ...informed(c.decoy, true, "ok"), // varies per session: never part of the procedure
    ...informed(c.schema, true, "codegen done"),
    ...informed(c.test, true, "PASS"),
   ];
   const hints = startup(mined(rows));
   expect(hints).toHaveLength(1);
   expect(hints[0]).toContain(`Run first: \`${c.schema}\`. Then \`${c.test}\`.`);
   expect(hints[0]).not.toContain("decoy");
  });

  test("sessions that only ever passed, with no failure of the command, never create a hint", () => {
   const one = (s: string): LogRow[] => {
    const t = sess(s);
    return [...t(c.schema, true, "codegen done"), ...t(c.test, true, "PASS")];
   };
   expect(mined([...one("a"), ...one("b"), ...one("c")])).toEqual([]);
  });

  test("the start-up hint is withheld when the failing command varies or the sessions disagree on the fix", () => {
   const mk = (s: string, failing: string, fix: string): LogRow[] => {
    const t = sess(s);
    return [...t(failing, false, SCHEMA_ERR), ...t(fix, true, "ok"), ...t(failing, true, "PASS")];
   };
   const varied = [...mk("a", c.test, c.schema), ...mk("b", c.check, c.schema)];
   const disagree = [...mk("a", c.test, c.schema), ...mk("b", c.test, c.rebuild)];
   expect(startup(mined(varied))).toEqual([]);
   expect(startup(mined(disagree))).toEqual([]);
  });

  test("ritual evidence can mint the start-up hint but never a result chain: only one session recovered", () => {
   const a = sess("a"); // the only real recovery
   const b = sess("b"); // informed session: the same setup, then a first-run pass
   const d = sess("d"); // a failure that never recovered
   const contents = mined([
    ...a(c.test, false, SCHEMA_ERR), ...a(c.schema, true, "ok"), ...a(c.config, true, "ok"), ...a(c.test, true, "PASS"),
    ...b(c.schema, true, "ok"), ...b(c.config, true, "ok"), ...b(c.test, true, "PASS"),
    ...d(c.test, false, SCHEMA_ERR),
   ]);
   // the start-up procedure has two sessions behind it (one recovery + one informed run) …
   expect(startup(contents)).toEqual([expect.stringContaining(`Run first: ${inOrder([c.schema, c.config])}. Then \`${c.test}\`.`)]);
   // … but a RESULT chain names a fix for the error, and only one session ever recovered it
   expect(fixesFor(contents, schemaSig)).toEqual([]);
   expect(contents.filter((x) => x.includes("Recovery procedure:"))).toEqual([]);
  });

  test("two agreeing recoveries keep their chain even when an informed session ran a different setup", () => {
   const rec = (s: string): LogRow[] => {
    const t = sess(s);
    return [...t(c.test, false, SCHEMA_ERR), ...t(c.schema, true, "ok"), ...t(c.config, true, "ok"), ...t(c.test, true, "PASS")];
   };
   const r = sess("r"); // informed, but with an unrelated ritual of its own
   const contents = mined([...rec("a"), ...rec("b"), ...r(c.rebuild, true, "ok"), ...r(c.test, true, "PASS")]);
   expect(contents.some((x) => x.includes(`fixed by: ${inOrder([c.schema, c.config])}`) || x.includes(`Recovery procedure: ${inOrder([c.schema, c.config])}`))).toBe(true);
   expect(contents.join("\n")).not.toContain(c.rebuild); // the foreign ritual never leaks into the procedure
  });

  test("a rooted recovery plus a rooted informed session earns a lane-stamped hint; a rootless ritual does not", () => {
   const a = sess("a", "/repo");
   const rooted = [...a(c.test, false, SCHEMA_ERR), ...a(c.schema, true, "ok"), ...a(c.test, true, "PASS")];
   const b = sess("b", "/repo");
   const stamped = startup(mined([...rooted, ...b(c.schema, true, "ok"), ...b(c.test, true, "PASS")], LANE));
   expect(stamped).toHaveLength(1);
   // only ONE rooted failure exists, so the lane comes from the recovery and the informed
   // session both being rooted — not from a second rooted failure
   expect(stamped[0]).toContain(`lane=${LANE}`);
   expect(stamped[0]).toContain(`Run first: \`${c.schema}\`. Then \`${c.test}\`.`);
   const u = sess("u"); // same evidence, but the informed session is rootless legacy shape
   const loose = startup(mined([...rooted, ...u(c.schema, true, "ok"), ...u(c.test, true, "PASS")], LANE));
   expect(loose).toHaveLength(1);
   expect(loose[0]).not.toContain("lane=");
  });

  test("a read-only look between failure and recovery is never a procedure step (#33 boundary)", () => {
   const look = "grep verify config"; // an inspection head, yet >=30% work-token overlap with the failing check
   const ep = (s: string): LogRow[] => {
    const t = sess(s);
    return [...t(c.test, false, SCHEMA_ERR), ...t(look, true, "state on disk"), ...t(c.schema, true, "ok"), ...t(c.test, true, "PASS")];
   };
   const contents = mined([...ep("a"), ...ep("b")]);
   expect(contents.join("\n")).not.toContain(look); // teaching a look teaches nothing
   expect(startup(contents).join("\n")).toContain(`Run first: \`${c.schema}\`. Then \`${c.test}\`.`);
  });

  test("a narrowed verification rerun is never a procedure step (#36 boundary)", () => {
   const ep = (s: string): LogRow[] => {
    const t = sess(s);
    return [...t("pytest -q", false, SCHEMA_ERR), ...t("pytest -q tests/suite.py::test_login", true, "ok"), ...t("pytest --snapshot-update", true, "updated"), ...t("pytest -q", true, "PASS")];
   };
   const contents = mined([...ep("a"), ...ep("b")]);
   expect(contents.join("\n")).not.toContain("suite.py::test_login"); // the rerun only verifies a fix
   expect(startup(contents).join("\n")).toContain("Run first: `pytest --snapshot-update`. Then `pytest -q`.");
  });

  test("an unrelated success between failure and recovery never joins the procedure (#41 boundary)", () => {
   const alien = "go build ./..."; // succeeds in BOTH sessions, shares nothing with the failing check
   const ep = (s: string): LogRow[] => {
    const t = sess(s);
    return [...t(c.test, false, SCHEMA_ERR), ...t(alien, true, "built"), ...t(c.schema, true, "ok"), ...t(c.test, true, "PASS")];
   };
   const contents = mined([...ep("a"), ...ep("b")]);
   expect(contents.join("\n")).not.toContain(alien);
   expect(startup(contents).join("\n")).toContain(`Run first: \`${c.schema}\`. Then \`${c.test}\`.`);
  });

  test("sessions running the same steps in a different order name no procedure", () => {
   const t1 = sess("a");
   const t2 = sess("b");
   const contents = mined([
    ...t1(c.test, false, SCHEMA_ERR), ...t1(c.schema, true, "ok"), ...t1(c.config, true, "ok"), ...t1(c.test, true, "PASS"),
    ...t2(c.test, false, SCHEMA_ERR), ...t2(c.config, true, "ok"), ...t2(c.schema, true, "ok"), ...t2(c.test, true, "PASS"),
   ]);
   expect(contents.filter((x) => x.includes("Recovery procedure:"))).toEqual([]);
   expect(fixesFor(contents, schemaSig).filter((f) => f.includes(", then "))).toEqual([]);
   expect(startup(contents)).toEqual([]);
  });

  test("partial inversions keep the longest procedure supported by every session", () => {
   const ep = (s: string, steps: string[]): LogRow[] => {
    const t = sess(s);
    return [...t(c.test, false, SCHEMA_ERR), ...steps.flatMap((step) => t(step, true, "ok")), ...t(c.test, true, "PASS")];
   };
   const contents = mined([
    ...ep("a", [c.schema, c.config, c.other, c.rebuild]),
    ...ep("b", [c.config, c.schema, c.other, c.rebuild]),
    ...ep("c", [c.schema, c.other, c.config, c.rebuild]),
   ]);
   expect(fixesFor(contents, schemaSig)).toEqual([inOrder([c.schema, c.other, c.rebuild])]);
   expect(startup(contents)).toEqual([expect.stringContaining(`Run first: ${inOrder([c.schema, c.other, c.rebuild])}. Then \`${c.test}\`.`)]);
  });

  test("three shared steps in fully reversed order still name no procedure", () => {
   const ep = (s: string, steps: string[]): LogRow[] => {
    const t = sess(s);
    return [...t(c.test, false, SCHEMA_ERR), ...steps.flatMap((step) => t(step, true, "ok")), ...t(c.test, true, "PASS")];
   };
   const contents = mined([...ep("a", [c.schema, c.config, c.other]), ...ep("b", [c.other, c.config, c.schema])]);
   expect(contents.filter((x) => x.includes("Recovery procedure:"))).toEqual([]);
   expect(fixesFor(contents, schemaSig).filter((f) => f.includes(", then "))).toEqual([]);
   expect(startup(contents)).toEqual([]);
  });

  test("equally long procedures prefer the first session's earliest steps", () => {
   const ep = (s: string, steps: string[]): LogRow[] => {
    const t = sess(s);
    return [...t(c.test, false, SCHEMA_ERR), ...steps.flatMap((step) => t(step, true, "ok")), ...t(c.test, true, "PASS")];
   };
   const a = ep("a", [c.schema, c.config, c.other]);
   const b = ep("b", [c.config, c.schema, c.other]);
   // Ties break by earliest position in the first session.
   for (const [rows, steps] of [[[...a, ...b], [c.schema, c.other]], [[...b, ...a], [c.config, c.other]]] as [LogRow[], string[]][]) {
    const contents = mined(rows);
    expect(fixesFor(contents, schemaSig)).toEqual([inOrder(steps)]);
    expect(startup(contents)).toEqual([expect.stringContaining(`Run first: ${inOrder(steps)}. Then \`${c.test}\`.`)]);
   }
  });
 }
});
describe("learn (arg-delta) — §10.1 argument key-set deltas", () => {
 const S = "sess-1";
 /** one failing-then-recovered episode on an argument-carrying tool (no command/path lane can catch it) */
 const episode = (failArgs: string[], okArgs: string[], callBase: string, err: string): LogRow[] => [
  { ts: 1, kind: "tool", tool: "service", args: failArgs, call: `${callBase}-f`, session: S },
  { ts: 2, kind: "result", tool: "service", error: true, text: err, call: `${callBase}-f`, session: S },
  { ts: 3, kind: "tool", tool: "service", args: okArgs, call: `${callBase}-s`, session: S },
  { ts: 4, kind: "result", tool: "service", error: false, text: "started", call: `${callBase}-s`, session: S },
 ];
 const ERR = "Error: service start failed: name required";
 const rejections = (rows: LogRow[]) => {
  const got: { gate: string; body: string }[] = [];
  learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [], why: (r) => got.push({ gate: r.gate, body: r.body }) });
  return got;
 };

 test("same added key in two sessions → delta hint keyed on the error pattern", () => {
  const rows: LogRow[] = twice([...episode(["mode"], ["mode", "name"], "c1", ERR), ...episode(["mode"], ["mode", "name"], "c2", "Error: service start failed: name required again")]);
  const proposals = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  const p = proposals.find((x) => x.kind === "create" && x.content.includes("resolved by adding"));
  if (!p || p.kind !== "create") throw new Error("expected an argument-delta proposal");
  expect(p.content).toContain("This error was resolved by adding `name`.");
  expect(p.reason).toContain("argument delta in 2 sessions, 2 of 2 observable recoveries");
  const learned = parseReflex(p.content, p.path, "project");
  if ("message" in learned) throw new Error(learned.message);
  expect(evaluate([learned], { event: "result", fields: { tool: "service", text: "Error: service start failed: name required (x)" } }, DEFAULT_CONFIG).fired).toHaveLength(1);
 });

 test("a removed key mines the removing form; both sides name every key", () => {
  const rows: LogRow[] = twice(episode(["mode", "timeout"], ["mode"], "c1", ERR));
  const proposals = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
  const p = proposals.find((x) => x.kind === "create" && x.content.includes("resolved by removing"));
  if (!p || p.kind !== "create") throw new Error("expected a removing delta proposal");
  expect(p.content).toContain("This error was resolved by removing `timeout`.");
 });

 test("one session alone is rejected at the delta gate", () => {
  const got = rejections(episode(["mode"], ["mode", "name"], "c1", ERR));
  expect(got).toContainEqual({ gate: "delta", body: "This error was resolved by adding `name`." });
 });

 test("unchanged-key recoveries count against the delta (60% gate)", () => {
  // two sessions recover BY the delta, two recover with unchanged keys: 2/4 < 60%
  const rows: LogRow[] = [
   ...twice(episode(["mode"], ["mode", "name"], "c1", ERR)),
   ...twice(episode(["mode"], ["mode"], "c2", ERR)),
  ];
  const got = rejections(rows);
  expect(got).toContainEqual({ gate: "delta", body: "This error was resolved by adding `name`." });
 });

 test("a recovery whose success call lacks args is unobservable, never a no-key delta", () => {
  const rows: LogRow[] = twice([
   { ts: 1, kind: "tool", tool: "service", args: ["mode"], call: "f1", session: S },
   { ts: 2, kind: "result", tool: "service", error: true, text: ERR, call: "f1", session: S },
   { ts: 3, kind: "tool", tool: "service", call: "s1", session: S }, // legacy row: no args
   { ts: 4, kind: "result", tool: "service", error: false, text: "started", call: "s1", session: S },
  ]);
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] })).toEqual([]);
 });

 test('a comma inside a key never merges two distinct deltas (map-key collision)', () => {
  // ["a,b"] (one key containing a comma) and ["a","b"] (two keys) share the legacy
  // join(",") map key; each true delta was seen in only ONE session, so both are rejected.
  const rows: LogRow[] = [
   ...episode(["mode"], ["mode", "a,b"], "c1", ERR),
   ...episode(["mode"], ["mode", "a", "b"], "c2", ERR).map((r) => ({ ...r, session: "sess-2" })),
  ];
  const got = rejections(rows);
  expect(got).toContainEqual({ gate: "delta", body: "This error was resolved by adding `a,b`." });
  expect(got).toContainEqual({ gate: "delta", body: "This error was resolved by adding `a`, `b`." });
  expect(learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] }).filter((p) => p.kind === "create" && p.content.includes("resolved by"))).toEqual([]);
 });
});

describe("learn (command-token delta) — #74", () => {
 const S = "sess-1";
 /** one failing-then-recovered bash episode: identical argument keys, the recovery adds a flag inside the command */
 const episode = (fail: string, ok: string, base: string, err: string): LogRow[] => [
  { ts: 1, kind: "tool", tool: "bash", command: fail, args: ["command"], call: `${base}-f`, session: S },
  { ts: 2, kind: "result", tool: "bash", error: true, text: err, call: `${base}-f`, session: S },
  { ts: 3, kind: "tool", tool: "bash", command: ok, args: ["command"], call: `${base}-s`, session: S },
  { ts: 4, kind: "result", tool: "bash", error: false, text: "ok", call: `${base}-s`, session: S },
 ];
 const ERR = "Error: Missing required env: TEST_ENV";
 const inSession = (n: number) => (r: LogRow): LogRow => ("session" in r && r.session !== undefined ? { ...r, session: `sess-${n}` } : r);
 const rejections = (rows: LogRow[]) => {
  const got: { gate: string; body: string }[] = [];
  learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [], why: (r) => got.push({ gate: r.gate, body: r.body }) });
  return got;
 };
 const deltaCreates = (rows: LogRow[]) => learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] }).map(created).filter((p) => p.content.includes("resolved by"));

 test("same added flag in two sessions → command-delta hint keyed on the error pattern", () => {
  const rows = twice(episode("node test.cjs", "node test.cjs --env test", "c1", ERR));
  const got = deltaCreates(rows);
  expect(got).toHaveLength(1);
  expect(got[0]!.content).toContain("This error was resolved by adding `--env test`.");
  expect(got[0]!.reason).toContain("command delta in 2 sessions, 2 of 2 observable recoveries");
  const learned = parseReflex(got[0]!.content, got[0]!.path, "project");
  if ("message" in learned) throw new Error(learned.message);
  expect(evaluate([learned], { event: "result", fields: { tool: "bash", text: "Error: Missing required env: TEST_ENV again" } }, DEFAULT_CONFIG).fired).toHaveLength(1);
 });

 test("a valueless flag and a removed flag mine their own forms", () => {
  expect(deltaCreates(twice(episode("node a.cjs", "node a.cjs --verbose", "c1", ERR))).map((p) => p.content).some((c) => c.includes("This error was resolved by adding `--verbose`."))).toBe(true);
  expect(deltaCreates(twice(episode("node a.cjs --verbose", "node a.cjs", "c1", ERR))).map((p) => p.content).some((c) => c.includes("This error was resolved by removing `--verbose`."))).toBe(true);
 });

 test("one session alone is rejected at the delta gate", () => {
  expect(rejections(episode("node test.cjs", "node test.cjs --env test", "c1", ERR))).toContainEqual({ gate: "delta", body: "This error was resolved by adding `--env test`." });
 });

 test("boundary: 2 of 4 command-observable recoveries (50%) is rejected", () => {
  const rows = [...twice(episode("node test.cjs", "node test.cjs --env test", "c1", ERR)), ...twice(episode("node test.cjs", "node test.cjs", "c2", ERR))];
  expect(rejections(rows)).toContainEqual({ gate: "delta", body: "This error was resolved by adding `--env test`." });
  expect(deltaCreates(rows)).toEqual([]);
 });

 test("boundary: 3 of 4 command-observable recoveries (75%) is admitted", () => {
  const rows = [
   ...episode("node test.cjs", "node test.cjs --env test", "a", ERR),
   ...episode("node test.cjs", "node test.cjs --env test", "b", ERR).map(inSession(2)),
   ...episode("node test.cjs", "node test.cjs --env test", "c", ERR).map(inSession(3)),
   ...episode("node test.cjs", "node test.cjs", "d", ERR).map(inSession(4)),
  ];
  expect(deltaCreates(rows).map((p) => p.content).some((c) => c.includes("This error was resolved by adding `--env test`."))).toBe(true);
 });

 test("fail closed: a changed program or positional is never a command delta", () => {
  expect(deltaCreates(twice(episode("node test.cjs", "bun test.cjs", "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("node test.cjs", "node other.cjs", "c1", ERR)))).toEqual([]);
 });

 test("fail closed: reordered tokens are never a command delta", () => {
  expect(deltaCreates(twice(episode("node --env test a.cjs", "node a.cjs --env test", "c1", ERR)))).toEqual([]);
 });

 test("fail closed: structurally different pipes/redirections are never a command delta", () => {
  expect(deltaCreates(twice(episode("node test.cjs | jq .", "node test.cjs --env test", "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("node test.cjs", "node test.cjs --env test > out.log", "c1", ERR)))).toEqual([]);
 });

 test("fail closed: a recovery without `command` is unobservable, never a delta", () => {
  const rows = twice([
   { ts: 1, kind: "tool", tool: "bash", command: "node test.cjs", args: ["command"], call: "f1", session: S },
   { ts: 2, kind: "result", tool: "bash", error: true, text: ERR, call: "f1", session: S },
   { ts: 3, kind: "tool", tool: "bash", args: ["command"], call: "s1", session: S }, // legacy row: no command
   { ts: 4, kind: "result", tool: "bash", error: false, text: "ok", call: "s1", session: S },
  ]);
  expect(deltaCreates(rows)).toEqual([]);
 });

 test("privacy: secret-looking flags and session-bound handles are never emitted", () => {
  // GitGuardian: flag names are assembled at runtime and the values are obvious
  // placeholders, so no source line carries a literal flag+value credential pair.
  const sf = (...parts: string[]): string => ["--", ...parts].join("");
  expect(deltaCreates(twice(episode("node test.cjs", `node test.cjs ${sf("token")} example`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("node test.cjs", `node test.cjs ${sf("client", "-", "secret")} xyz`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("node test.cjs", `node test.cjs ${sf("db", "_", "password")} xyz`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("node test.cjs", `node test.cjs ${sf("user", "-", "password")} xyz`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("node test.cjs", `node test.cjs ${sf("secret", "-", "value")} xyz`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("node test.cjs", `node test.cjs ${sf("auth")} bearer`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("node test.cjs", `node test.cjs ${sf("api", "-", "key")} xyz`, "c1", ERR)))).toEqual([]);
  // F1 (#87): bare pass/authorization spellings are secret flags too
  expect(deltaCreates(twice(episode("node test.cjs", `node test.cjs ${sf("pass")} ${["hunt", "er2"].join("")}`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("node test.cjs", `node test.cjs ${sf("pass", "phrase")} ${["place", "holder"].join("")}`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("node test.cjs", `node test.cjs ${sf("author", "ization")} ${["abc", "123"].join("")}`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("node test.cjs", `node test.cjs ${sf("cookie")} ${["ses", "sion9"].join("")}`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("node test.cjs", `node test.cjs ${sf("secret", "key")} ${["s3", "cr3t"].join("")}`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("node test.cjs", "node test.cjs --from term_d42e1698", "c1", ERR)))).toEqual([]);
  // F1: credential-bearing values on ordinary flags (--header, -H, --user, --data) are screened
  expect(deltaCreates(twice(episode("curl api", `curl api --header ${["X-API", "Key:placeholder"].join("-")}`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("curl api", `curl api -H ${["X-Auth", "Token:placeholder"].join("-")}`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("curl api", `curl api --header ${["Authorization", "Bearer"].join(":")}`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("curl api", `curl api --user ${["admin", "placeholder"].join(":")}`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("curl api", `curl api --data ${["sk", "placeholder123456"].join("-")}`, "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("curl api", `curl api --header=${["X-API", "Key:placeholder"].join("-")}`, "c1", ERR)))).toEqual([]);
  // F3: --author is not a secret flag
  expect(deltaCreates(twice(episode("git commit", "git commit --author alice", "c1", ERR))).map((p) => p.content).some((c) => c.includes("adding `--author alice`"))).toBe(true);
 });

 test("privacy: a path-shaped or env-assignment value is never emitted", () => {
  expect(deltaCreates(twice(episode("node test.cjs", "node test.cjs --root /Users/alice", "c1", ERR)))).toEqual([]);
  expect(deltaCreates(twice(episode("node test.cjs", "node test.cjs --set FOO=bar", "c1", ERR)))).toEqual([]);
 });

 test("a flag VALUE change is a unit delta: removed `--env dev`, added `--env prod` (#87)", () => {
  expect(deltaCreates(twice(episode("node test.cjs --env dev", "node test.cjs --env prod", "c1", ERR))).map((p) => p.content).some((c) => c.includes("This error was resolved by adding `--env prod` and removing `--env dev`."))).toBe(true);
  // the cut must respect the unit even beside a common trailing flag
  expect(deltaCreates(twice(episode("node test.cjs --env dev --label x", "node test.cjs --env prod --label x", "c1", ERR))).map((p) => p.content).some((c) => c.includes("adding `--env prod` and removing `--env dev`"))).toBe(true);
 });
// #87 F2: a positional change after a value-less short flag must not be minted as a flag unit
test("fail closed: a positional after a short flag is never a flag-unit delta (#87 F2)", () => {
 expect(deltaCreates(twice(episode("python script.py -v input.txt", "python script.py -v data.txt", "c1", ERR)))).toEqual([]);
});

 test("the '=' and space spellings of one unit are one delta across sessions (#87)", () => {
  const rows = [
   ...episode("node test.cjs", "node test.cjs --env test", "a", ERR),
   ...episode("node test.cjs", "node test.cjs --env=test", "b", ERR).map(inSession(2)),
  ];
  expect(deltaCreates(rows).map((p) => p.content).some((c) => c.includes("This error was resolved by adding `--env test`."))).toBe(true);
 });

 test("fail closed: a pure reorder of flag units is never a command delta", () => {
  expect(deltaCreates(twice(episode("node a.cjs --verbose --env test", "node a.cjs --env test --verbose", "c1", ERR)))).toEqual([]);
 });

 test("a key delta wins when both could apply: the recovery is not also a command delta", () => {
  const ep = (base: string): LogRow[] => [
   { ts: 1, kind: "tool", tool: "bash", command: "node test.cjs", args: ["command"], call: `${base}-f`, session: S },
   { ts: 2, kind: "result", tool: "bash", error: true, text: ERR, call: `${base}-f`, session: S },
   { ts: 3, kind: "tool", tool: "bash", command: "node test.cjs --env test", args: ["command", "env"], call: `${base}-s`, session: S },
   { ts: 4, kind: "result", tool: "bash", error: false, text: "ok", call: `${base}-s`, session: S },
  ];
  const got = deltaCreates(twice(ep("c1")));
  expect(got.map((p) => p.content).some((c) => c.includes("This error was resolved by adding `env`."))).toBe(true);
  expect(got.map((p) => p.content).some((c) => c.includes("This error was resolved by adding `--env test`."))).toBe(false);
 });
});

describe("learn — secret scrubbing (#81)", () => {
  test("mined rules never contain tokens and carry a redaction placeholder in match regexes", () => {
    const rows: LogRow[] = [
      { ts: 1, kind: "tool", tool: "bash", command: "pnpm test", call: "c1", session: "s1", root: "/repo" },
      { ts: 2, kind: "result", tool: "bash", error: true, text: "Error: invalid token ghp_000000000001", call: "c1", session: "s1", root: "/repo" },
      { ts: 3, kind: "tool", tool: "bash", command: "pnpm test", call: "c2", session: "s1", root: "/repo" },
      { ts: 4, kind: "result", tool: "bash", error: true, text: "Error: invalid token ghp_000000000001", call: "c2", session: "s1", root: "/repo" },
      { ts: 5, kind: "tool", tool: "bash", command: "pnpm test --offline", call: "c3", session: "s1", root: "/repo" },
      { ts: 6, kind: "result", tool: "bash", error: false, text: "ok", call: "c3", session: "s1", root: "/repo" },
      { ts: 7, kind: "tool", tool: "bash", command: "pnpm test", call: "c4", session: "s2", root: "/repo" },
      { ts: 8, kind: "result", tool: "bash", error: true, text: "Error: invalid token ghp_000000000002", call: "c4", session: "s2", root: "/repo" },
      { ts: 9, kind: "tool", tool: "bash", command: "pnpm test", call: "c5", session: "s2", root: "/repo" },
      { ts: 10, kind: "result", tool: "bash", error: true, text: "Error: invalid token ghp_000000000002", call: "c5", session: "s2", root: "/repo" },
      { ts: 11, kind: "tool", tool: "bash", command: "pnpm test --offline", call: "c6", session: "s2", root: "/repo" },
      { ts: 12, kind: "result", tool: "bash", error: false, text: "ok", call: "c6", session: "s2", root: "/repo" },
    ];
    const proposals = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
    // #74: the --offline recovery is also command-delta evidence, so the fix candidate
    // mints beside the delta — both must stay secret-free and shape-preserving.
    expect(proposals).toHaveLength(2);
    for (const p of proposals) expect(p.kind === "create" ? p.content : "").not.toContain("ghp_");
    const contents = proposals.map((p) => (p.kind === "create" ? p.content : ""));
    expect(contents.some((c) => c.includes("match: text~^Error: invalid token \\S+"))).toBe(true);
    expect(contents.some((c) => c.includes("sig=error: invalid token [redacted]"))).toBe(true);
  });

  test("mined patterns fire on the raw error they were mined from (#102)", () => {
    const token = ["gh", "p_", "0000", "1122", "aabbccdd"].join(""); // runtime-built: never commit a whole secret-shaped literal
    const raw = `Error: invalid token ${token}`;
    const pattern = errorPattern(raw)!;
    expect(new RegExp(pattern, "i").test(raw)).toBe(true); // fires on the raw recurrence
    expect(new RegExp(pattern, "i").test("Error: invalid token [redacted]")).toBe(true); // and on the scrubbed log row
    const rows: LogRow[] = twice([
      { ts: 1, kind: "tool", tool: "bash", command: "pnpm test", call: "c1", session: "s1", root: "/repo" },
      { ts: 2, kind: "result", tool: "bash", error: true, text: raw, call: "c1", session: "s1", root: "/repo" },
      { ts: 3, kind: "tool", tool: "bash", command: "pnpm test", call: "c2", session: "s1", root: "/repo" },
      { ts: 4, kind: "result", tool: "bash", error: true, text: raw, call: "c2", session: "s1", root: "/repo" },
      { ts: 5, kind: "tool", tool: "bash", command: "pnpm test --offline", call: "c3", session: "s1", root: "/repo" },
      { ts: 6, kind: "result", tool: "bash", error: false, text: "ok", call: "c3", session: "s1", root: "/repo" },
    ]);
    const proposals = learn(rows, { root: "/repo", learnedDir: dir(), key: KEY, existing: [] });
    expect(proposals).toHaveLength(2); // #74: the fix candidate mints beside the command delta
    for (const p of proposals) {
      const parsed = parseReflex(created(p!).content, "learned.md", "project");
      if ("message" in parsed) throw new Error(parsed.message);
      if (parsed.match.kind !== "regex") throw new Error("expected mined regex");
      expect(parsed.match.regex.test(raw)).toBe(true); // the parsed-back learned matcher fires on the raw result text
      expect(parsed.match.regex.test("Error: invalid token [redacted]")).toBe(true); // and on the scrubbed log row
    }
  });
});
