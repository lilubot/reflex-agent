import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, expect, test } from "bun:test";

// Spawns the real script (the bun binary running the tests first, since the
// script is TypeScript; node as a fallback) against an empty temp sessions
// dir, so no real session store is ever read.
const script = resolve(dirname(import.meta.path), "..", "..", "scripts", "harvest.ts");
const dir = mkdtempSync(join(tmpdir(), "harvest-args-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(...flags: string[]) {
 for (const exe of [process.execPath, "node"]) {
  const r = spawnSync(exe, [script, "--dir", dir, ...flags], { encoding: "utf8", timeout: 120_000 });
  if (!r.error) return r;
 }
 throw new Error("no runtime found to spawn the harvest script");
}

test("harvest: --until rejects a malformed timestamp instead of filtering on NaN", () => {
 const r = run("--until", "garbage");
 expect(r.status).not.toBe(0);
 expect(r.stderr).toContain("--until");
});

test("harvest: --eval rejects an explicit zero share", () => {
 const r = run("--eval", "0");
 expect(r.status).not.toBe(0);
 expect(r.stderr).toContain("--eval");
});

test("harvest: --eval rejects shares outside the open interval (0, 1)", () => {
 for (const bad of ["1.5", "1"]) {
  const r = run("--eval", bad);
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain("--eval");
 }
});

test("harvest: invalid or missing numeric operands fail before reading history", () => {
 for (const flags of [["--limit"], ["--limit", "zero"], ["--limit", "0"], ["--limit", "1.5"],
 ["--since"], ["--since", "soon"], ["--since", "-1"], ["--since", "Infinity"]]) {
  const r = run(...flags);
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain(flags[0]!);
  expect(r.stdout).toBe("");
 }
});

test("harvest: valid --until and --eval invocations still succeed on an empty corpus", () => {
 for (const flags of [["--until", "2026-01-01T00:00:00Z"], ["--eval"], ["--eval", "0.5"], ["--eval", "--detail"]]) {
  const r = run(...flags);
  expect(r.status).toBe(0);
  expect(r.stderr).toBe("");
 }
 // The EVAL footer keeps printing the effective share: defaults stay 0.7.
 expect(run("--eval").stdout).toContain("train share 0.7");
 expect(run("--eval", "--detail").stdout).toContain("train share 0.7");
 expect(run("--eval", "0.5").stdout).toContain("train share 0.5");
});

test("harvest: a missing --answers file must fail before --emit can prune existing rules", () => {
 const emit = join(dir, "emit");
 mkdirSync(emit, { recursive: true });
 writeFileSync(join(emit, "distilled.md"), "---\non: result\nmatch: never\n---\npreviously emitted rule\n");
 const r = run("--eval", "--answers", join(dir, "no-such-answers.md"), "--emit", emit);
 expect(r.status).not.toBe(0); // missing input is an error, never a silent empty emit
 expect(r.stderr).toContain("--answers");
 expect(existsSync(join(emit, "distilled.md"))).toBe(true); // existing emitted output survives missing input
});

test("harvest: --answers naming a directory must fail before --emit can prune existing rules", () => {
 const emit = join(dir, "emit-dir-input");
 mkdirSync(emit, { recursive: true });
 writeFileSync(join(emit, "distilled.md"), "---\non: result\nmatch: never\n---\npreviously emitted rule\n");
 const answersDir = join(dir, "answers-as-dir");
 mkdirSync(answersDir, { recursive: true });
 // an empty history never reaches the in-loop readFileSync, so nothing but up-front validation can catch it
 const r = run("--eval", "--answers", answersDir, "--emit", emit);
 expect(r.status).not.toBe(0); // unreadable input is an error, never a silent empty emit
 expect(r.stderr).toContain("--answers");
 expect(existsSync(join(emit, "distilled.md"))).toBe(true); // existing emitted output survives
});

test("harvest: the retired --hermes option is refused before history is read or --emit can prune", () => {
 // The Hermes source was removed; an old invocation must fail loudly instead of
 // silently mining the OMP store and pruning rules emitted from a different corpus.
 const emit = join(dir, "emit-hermes");
 mkdirSync(emit, { recursive: true });
 writeFileSync(join(emit, "distilled.md"), "---\non: result\nmatch: never\n---\npreviously emitted rule\n");
 const answers = join(dir, "answers-hermes.json");
 writeFileSync(answers, "[]");
 const exportFile = join(dir, "old-export.jsonl");
 writeFileSync(exportFile, "");
 for (const flags of [["--hermes", exportFile], ["--hermes", exportFile, "--eval", "--answers", answers, "--emit", emit]]) {
  const r = run(...flags);
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain("--hermes");
  expect(r.stderr).toContain("--claude-code");
  expect(r.stdout).not.toContain("session files"); // never silently mine the OMP store
 }
 expect(existsSync(join(emit, "distilled.md"))).toBe(true); // emitted output survives
});

test("harvest: --work-pattern rejects an invalid pattern before reading history", () => {
 for (const flags of [["--work-pattern"], ["--work-pattern", "--full"], ["--work-pattern", "thr_[a-z]+"], ["--work-pattern", "text~(?<thread>x)"]]) {
  const r = run(...flags);
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain("--work-pattern");
  expect(r.stdout).not.toContain("session files");
 }
});

test("harvest: --work-pattern binds harvested sessions and reports how many", () => {
 const corpus = mkdtempSync(join(tmpdir(), "harvest-work-"));
 try {
  const at = "2026-10-18T00:00:00.000Z";
  const session = (id: string, text: string) => [
   JSON.stringify({ type: "session", id, cwd: corpus, timestamp: at }),
   JSON.stringify({ type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text }] } }),
  ].join("\n");
  writeFileSync(join(corpus, "a.jsonl"), session("a", "thr_abcdefgh go"));
  writeFileSync(join(corpus, "b.jsonl"), session("b", "no ledger id here"));
  const r = spawnSync(process.execPath, [script, "--dir", corpus, "--all", "--work-pattern", String.raw`\b(?<thread>thr_[a-z0-9]{8,})`], { encoding: "utf8", timeout: 120_000 });
  expect([r.status, r.stderr]).toEqual([0, ""]);
  expect(r.stdout).toContain("work: 1 of 2 sessions bound");
  const off = spawnSync(process.execPath, [script, "--dir", corpus, "--all"], { encoding: "utf8", timeout: 120_000 });
  expect(off.stdout).not.toContain("work:");
 } finally {
  rmSync(corpus, { recursive: true, force: true });
 }
});

test("harvest: --claude-code reads Claude Code transcripts that the OMP reader skips", () => {
 const corpus = mkdtempSync(join(tmpdir(), "harvest-cc-"));
 try {
  const at = "2026-11-08T00:00:00.000Z";
  const e = { sessionId: "s1", cwd: corpus, timestamp: at };
  mkdirSync(join(corpus, "proj"));
  writeFileSync(join(corpus, "proj", "s1.jsonl"), [
   JSON.stringify({ type: "user", ...e, message: { role: "user", content: "run the tests" } }),
   JSON.stringify({ type: "assistant", ...e, message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] } }),
   JSON.stringify({ type: "user", ...e, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "Error: boom", is_error: true }] } }),
  ].join("\n"));
  const cc = spawnSync(process.execPath, [script, "--dir", corpus, "--all", "--claude-code"], { encoding: "utf8", timeout: 120_000 });
  expect([cc.status, cc.stderr]).toEqual([0, ""]);
  expect(cc.stdout).toMatch(/sessions=1 .*errors=1/);
  const omp = spawnSync(process.execPath, [script, "--dir", corpus, "--all"], { encoding: "utf8", timeout: 120_000 });
  expect([omp.status, omp.stderr]).toEqual([0, ""]);
  expect(omp.stdout).not.toContain("sessions=1");
 } finally {
  rmSync(corpus, { recursive: true, force: true });
 }
});

test("harvest: a sessions root that does not exist is reported as --dir, not a raw ENOENT", () => {
 const r = spawnSync(process.execPath, [script, "--dir", join(dir, "absent")], { encoding: "utf8", timeout: 120_000 });
 expect(r.status).not.toBe(0);
 expect(r.stderr).toContain("--dir expects");
});

test("harvest: --dir with no operand is an error, not a run on the default root", () => {
 const home = join(dir, "home");
 mkdirSync(join(home, ".omp", "agent", "sessions"), { recursive: true }); // the default root exists, so only the missing operand can fail
 const r = spawnSync(process.execPath, [script, "--all", "--dir"], { encoding: "utf8", timeout: 120_000, env: { ...process.env, HOME: home } });
 expect(r.status).not.toBe(0);
 expect(r.stderr).toContain("--dir expects a sessions directory");
});
