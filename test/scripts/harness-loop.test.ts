import type { SpawnSyncReturns } from "node:child_process";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, expect, test } from "bun:test";
import { parseReflex } from "../../src/core/parse.ts";
import { clusters } from "../../src/loop/distill.ts";
import { identityDigest, learnedPath, renderLearned } from "../../src/loop/learn.ts";
import { openLog, readPool } from "../../src/loop/log.ts";
import { DEFAULT_FIELD, type LogRow } from "../../src/types.ts";

// Spawns the real loop CLI against temp homes only — the real ~/.reflex is never read or
// written, and the model step is injected through --answer-from, never by calling omp.
const script = resolve(dirname(import.meta.path), "..", "..", "scripts", "harness-loop.ts");
const root = mkdtempSync(join(tmpdir(), "harness-loop-"));
// Windows releases a killed tree's handles asynchronously: the dir is removable seconds later, not at once (EPERM).
afterAll(async () => {
 for (let tries = 1; ; tries++) {
  try {
   rmSync(root, { recursive: true, force: true });
   return;
  } catch (e) {
   if (tries >= 40) throw e;
   await Bun.sleep(250);
  }
 }
});

function run(...flags: string[]) {
 for (const exe of [process.execPath, "node"]) {
  const r = spawnSync(exe, [script, ...flags], { encoding: "utf8", timeout: 120_000 });
  if (!r.error) return r;
 }
 throw new Error("no runtime found to spawn the loop script");
}

const failure = (session: string, text: string, at: string): LogRow[] => [
 { ts: 1, kind: "tool", tool: "bash", command: "uv inspect.py", call: "same", session, root: at },
 { ts: 2, kind: "result", tool: "bash", text, error: true, call: "same", session, root: at },
];

/** Two projects × two sessions around one recurring error: one pooled cross-project cluster. */
const pooledHome = (): string => {
 const home = join(root, `home-${Math.random().toString(36).slice(2)}`);
 mkdirSync(home, { recursive: true });
 for (const project of ["alpha", "beta"]) {
  const log = openLog(home, project);
  for (const session of ["one", "two"]) for (const row of failure(session, "Error: missing api key", `/${project}`)) log.append(row);
 }
 return home;
};

/** 11 distinct recurring errors, each in both projects' two sessions: every cluster ties at 2 projects / 4 sessions / 4 failures, so the deterministic id order decides which ten go first. */
const crowdedHome = (): string => {
 const home = join(root, `home-${Math.random().toString(36).slice(2)}`);
 mkdirSync(home, { recursive: true });
 for (const project of ["alpha", "beta"]) {
  const log = openLog(home, project);
  for (const word of ["able", "baker", "charlie", "dog", "easy", "fox", "george", "how", "item", "jig", "king"]) for (const session of ["one", "two"]) for (const row of failure(session, `Error: missing key ${word}`, `/${project}`)) log.append(row);
 }
 return home;
};
const allClusterIds = (home: string): string[] => clusters(readPool(home).rows, { existing: [], max: Number.POSITIVE_INFINITY }).map((c) => c.id);
const clusterIds = (home: string): string[] => clusters(readPool(home).rows, { existing: [] }).map((c) => c.id);
const learned = (home: string): string[] => readdirSync(join(home, "learned", "_harness")).filter((f) => f.endsWith(".md")).sort();
const stub = (name: string, entries: unknown[]): string => {
 const path = join(root, `answer-${name}-${Math.random().toString(36).slice(2)}.json`);
 writeFileSync(path, JSON.stringify(entries));
 return path;
};

test("loop: refuses to run without an explicit --home (the real home is never implicit)", () => {
 const r = run("--dry-run");
 expect(r.status).not.toBe(0);
 expect(r.stdout).toContain("--home is required");
});

test("loop: dry run prints the brief for the expected pooled clusters and writes nothing", () => {
 const home = pooledHome();
 const [id] = clusterIds(home);
 expect(id).toBeString();
 const r = run("--home", home, "--dry-run");
 expect(r.status).toBe(0);
 expect(r.stdout).toContain(`## ${id}`);
 expect(r.stdout).toContain("Error: missing api key");
 expect(r.stdout).toContain("1 new cluster");
 expect(existsSync(join(home, "distill"))).toBe(false);
 expect(existsSync(join(home, "learned"))).toBe(false);
});

test("loop: a stub answer imports valid entries as shadow and rejects invalid ones", () => {
 const home = pooledHome();
 const [id] = clusterIds(home);
 const r = run("--home", home, "--answer-from", stub("mixed", [
  { cluster: id, on: "result", match: "Error: missing api key", body: "Set the API key before running the tool." },
  { cluster: id, on: "result", match: "will-not-match", body: "Misses every example." },
 ]));
 expect(r.status).toBe(0);
 expect(r.stdout).toContain("imported/rejected/problems: 1/1/1");
 expect(r.stdout).toContain("regex misses an example");
 expect(learned(home)).toHaveLength(1);
 const path = join(home, "learned", "_harness", learned(home)[0]!);
 const rule = parseReflex(readFileSync(path, "utf8"), path, "harness");
 expect(!("message" in rule) && rule.state === "shadow" && rule.once === "session" && rule.learnedLane === undefined).toBe(true);
 // the briefed cluster is recorded even though one entry was rejected
 const state = JSON.parse(readFileSync(join(home, "distill", "_harness.state.json"), "utf8")) as { briefed: string[] };
 expect(state.briefed).toEqual(clusterIds(home));
});

test("loop: a second run with no new clusters skips on state, not coverage", () => {
 const home = pooledHome();
 const [id] = clusterIds(home);
 const answer = stub("bad", [{ cluster: id, on: "result", match: "nope", body: "Never imports." }]);
 const first = run("--home", home, "--answer-from", answer);
 expect(first.status).toBe(0);
 expect(first.stdout).toContain("imported/rejected/problems: 0/1/1");
 expect(existsSync(join(home, "learned"))).toBe(false); // nothing imported: coverage unchanged
 const second = run("--home", home, "--answer-from", answer);
 expect(second.status).toBe(0);
 expect(second.stdout).toContain("no new clusters");
 expect(second.stdout).not.toContain("imported/rejected");
});

test("loop: the ten-cluster cap is applied after the briefed filter, so the eleventh cluster is reached on the next run", () => {
 const home = crowdedHome();
 const ids = allClusterIds(home);
 expect(ids).toHaveLength(11);
 const first = run("--home", home, "--answer-from", stub("crowded", ids.map((id) => ({ cluster: id, on: "result", match: "will-not-match", body: "Never imports." }))));
 expect(first.status).toBe(0);
 expect(first.stdout).toContain("imported/rejected/problems: 0/11/11");
 const state = JSON.parse(readFileSync(join(home, "distill", "_harness.state.json"), "utf8")) as { briefed: string[] };
 expect(state.briefed).toHaveLength(10); // the first run briefed exactly ten of the eleven eligible clusters
 const leftover = ids.find((id) => !state.briefed.includes(id))!;
 const second = run("--home", home, "--answer-from", stub("eleventh", [
  { cluster: leftover, on: "result", match: "Error: missing key", body: "Set the missing key before running the tool." },
 ]));
 expect(second.status).toBe(0);
 expect(second.stdout).toContain("imported/rejected/problems: 1/0/0");
 expect(learned(home)).toHaveLength(1);
 const final = JSON.parse(readFileSync(join(home, "distill", "_harness.state.json"), "utf8")) as { briefed: string[] };
 expect(final.briefed).toHaveLength(11);
});

test("loop: a failed publication is operational — exit 1 and the briefed state is not advanced", () => {
 const home = pooledHome();
 const [id] = clusterIds(home);
 // A 290-char single-word body makes the proposal's filename a 310-char path component:
 // every supported filesystem caps components at 255, so the exclusive create throws
 // (ENAMETOOLONG on POSIX, the Windows equivalent) — applyProposal reports `failed`.
 const r = run("--home", home, "--answer-from", stub("longbody", [
  { cluster: id, on: "result", match: "Error: missing api key", body: "b".repeat(290) },
 ]));
 expect(r.status).toBe(1);
 expect(r.stdout).toContain("publication failed");
 expect(existsSync(join(home, "distill", "_harness.state.json"))).toBe(false);
});

test("loop: a skipped publication conflict still advances state and exits 0", () => {
 const home = pooledHome();
 const [id] = clusterIds(home);
 const match = "Error: missing api key";
 const body = "Set the API key before running the tool.";
 // A different-identity rule already occupies the proposal's exact destination: the
 // exclusive create hits EEXIST — a `skipped` conflict, which still advances state.
 const dest = learnedPath(join(home, "learned", "_harness"), { on: "result", field: DEFAULT_FIELD.result, source: match, body });
 mkdirSync(dirname(dest), { recursive: true });
 writeFileSync(dest, renderLearned({ on: "result", field: DEFAULT_FIELD.result, source: "zzz-this-matches-nothing", body: "Occupies the destination path.", ts: 1, tool: "bash", sig: "error: placeholder" }, "_harness"));
 const r = run("--home", home, "--answer-from", stub("conflict", [{ cluster: id, on: "result", match, body }]));
 expect(r.status).toBe(0);
 expect(r.stdout).toContain("destination already has a file");
 const state = JSON.parse(readFileSync(join(home, "distill", "_harness.state.json"), "utf8")) as { briefed: string[] };
 expect(state.briefed).toEqual(clusterIds(home));
});

test("loop: a tombstoned identity is never re-imported", () => {
 const home = pooledHome();
 const [id] = clusterIds(home);
 const content = renderLearned({ on: "result", field: "text", source: "Error: missing api key", body: "Set the API key before running the tool.", ts: 1, tool: "bash", sig: "error: missing api key" }, "_harness");
 const rule = parseReflex(content, "candidate.md", "harness");
 if ("message" in rule) throw new Error(rule.message);
 openLog(home, "alpha").append({ ts: 3, kind: "verdict", reflex: "old-rule", hash: rule.hash, identity: identityDigest(rule), reason: "outcome: no benefit" });
 const r = run("--home", home, "--answer-from", stub("tombstoned", [
  { cluster: id, on: "result", match: "Error: missing api key", body: "Set the API key before running the tool." },
 ]));
 expect(r.status).toBe(0);
 expect(r.stdout).toContain("rejected by an earlier outcome verdict");
 expect(r.stdout).toContain("imported/rejected/problems: 0/1/1");
 expect(existsSync(join(home, "learned"))).toBe(false);
});
// Aggregate budget per fixture test, all finite: compile + run + (liveness wait + per-pid kill + wait)
// must fit inside TEST_MS with headroom, so a loaded Windows run fails on its own bound, not bun's 5 s default.
const COMPILE_MS = 30_000;
const RUN_MS = 45_000;
const KILL_MS = 5_000;
const WAIT_MS = 5_000;
// worst case: 30 + 45 + 5 + 2 x 5 + 5 = 95 s
const TEST_MS = 120_000;


/**
 * A stub OMP_BIN the loop can spawn directly. A real executable on every platform: Node/Bun refuse
 * to spawn a `.cmd` shim without a shell on Windows (EINVAL), and the loop spawns OMP_BIN directly.
 * The stub's behaviour is compiled in (the loop may strip the stub's environment), so no config
 * travels through env. Its source must not use `process.execPath` (that is the compiled stub itself).
 */
const launcher = (source: string): string => {
 const dir = join(root, `omp-${Math.random().toString(36).slice(2)}`);
 mkdirSync(dir, { recursive: true });
 const js = join(dir, "omp-stub.js");
 const exe = join(dir, process.platform === "win32" ? "omp.exe" : "omp");
 writeFileSync(js, source);
 const built = spawnSync(process.execPath, ["build", "--compile", js, "--outfile", exe], { encoding: "utf8", timeout: COMPILE_MS });
 if (built.status !== 0 || !existsSync(exe)) throw new Error(`could not compile the OMP stub: ${built.error?.message ?? ""} status=${built.status} ${built.stdout}${built.stderr}`);
 return exe;
};

/** Everything needed to tell a launch failure from a behaviour failure. */
const diagnose = (r: SpawnSyncReturns<string>): string =>
 `spawn error=${r.error?.message ?? "none"} status=${r.status} signal=${r.signal ?? "none"}\nstdout: ${String(r.stdout).slice(-2000)}\nstderr: ${String(r.stderr).slice(-2000)}`;

/** Minimal parent environment: OS/runtime plumbing only, never the operator's real credentials. */
const baseEnv = (): Record<string, string> => {
 const env: Record<string, string> = {};
 const seen = new Set<string>();
 for (const name of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE"]) {
  const value = process.env[name];
  if (value === undefined || seen.has(name.toLowerCase())) continue;
  seen.add(name.toLowerCase());
  env[name] = value;
 }
 return env;
};

/** Runs the loop with exactly `env` (plus the minimal base), not the caller's full environment. */
function runWith(env: Record<string, string>, timeoutMs: number, ...flags: string[]) {
 return spawnSync(process.execPath, [script, ...flags], { encoding: "utf8", timeout: timeoutMs, env: { ...baseEnv(), ...env } });
}

const SENTINELS = ["ZAI_API_KEY", "GITHUB_TOKEN", "DOPPLER_TOKEN", "UNRELATED_SECRET"];

test("loop: the model step is tool-free, runs in an isolated agent dir and sees only provider credentials", () => {
 const home = pooledHome();
 const capture = join(root, `capture-${Math.random().toString(36).slice(2)}.json`);
 const parentAgent = join(root, `parent-agent-${Math.random().toString(36).slice(2)}`);
 mkdirSync(join(parentAgent, "extensions"), { recursive: true });
 writeFileSync(join(parentAgent, "extensions", "reflex.js"), "// the operator's own extension");
 // the stub records only the fields under test, never its whole environment
 const omp = launcher([
  `const fs = require("node:fs");`,
  `const path = require("node:path");`,
  `const agent = process.env.PI_CODING_AGENT_DIR;`,
  `const ext = agent ? path.join(agent, "extensions") : "";`,
  `const env = {};`,
  `for (const name of ${JSON.stringify([...SENTINELS, "PI_CODING_AGENT_DIR"])}) env[name] = process.env[name];`,
  `fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ argv: process.argv.slice(2), env, extensions: ext && fs.existsSync(ext) ? fs.readdirSync(ext) : [] }));`,
  `console.log("[]");`,
 ].join("\n"));
 const r = runWith({
  OMP_BIN: omp,
  PI_CODING_AGENT_DIR: parentAgent,
  ZAI_API_KEY: "provider-sentinel",
  GITHUB_TOKEN: "gh-sentinel",
  DOPPLER_TOKEN: "doppler-sentinel",
  UNRELATED_SECRET: "other-sentinel",
 }, RUN_MS, "--home", home, "--model", "zai/glm-5.3");
 if (!existsSync(capture)) throw new Error(`the stub never ran: ${diagnose(r)}`);
 const seen = JSON.parse(readFileSync(capture, "utf8")) as { argv: string[]; env: Record<string, string | undefined>; extensions: string[] };
 for (const flag of ["--no-tools", "--no-extensions", "--no-skills", "--no-rules"]) expect(seen.argv).toContain(flag);
 expect(seen.env.ZAI_API_KEY).toBe("provider-sentinel");
 for (const name of ["GITHUB_TOKEN", "DOPPLER_TOKEN", "UNRELATED_SECRET"]) expect(seen.env[name]).toBeUndefined();
 expect(seen.env.PI_CODING_AGENT_DIR).toBeString();
 expect(seen.env.PI_CODING_AGENT_DIR).not.toBe(parentAgent);
 expect(seen.extensions).toEqual([]);
}, TEST_MS);

/** Terminates (whole tree) and waits for the fixture's own recorded processes, independent of the code under test. */
const reap = (pids: number[]): void => {
 for (const pid of pids) {
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", timeout: KILL_MS });
  else {
   try {
    process.kill(pid, "SIGKILL");
   } catch { }
  }
 }
};
const alive = (pid: number): boolean => {
 try {
  process.kill(pid, 0);
  return true;
 } catch {
  return false;
 }
};
/** Polls real OS process liveness (no fake clock can observe it), bounded. */
const waitDead = (pids: number[], ms: number): number[] => {
 const deadline = Date.now() + ms;
 let left = pids.filter(alive);
 while (left.length > 0 && Date.now() < deadline) {
  Bun.sleepSync(100);
  left = left.filter(alive);
 }
 return left;
};

// --timeout counts from the model-step spawn, so fixture startup cannot be separated from it: the
// deadline is generous (10 s), fixture start is asserted on its own (distinct failure) before any
// cleanup assertion, the outer spawn is bounded below the test deadline, and the fixture's own
// processes are always killed in finally.
test("loop: a model step that outlives --timeout is reported as a timeout, its whole process tree is killed and the state is not advanced", () => {
 const home = pooledHome();
 const pids = join(root, `pids-${Math.random().toString(36).slice(2)}`);
 mkdirSync(pids, { recursive: true });
 const recorded = (): number[] => readdirSync(pids).map((f) => Number(f.split(".")[1]));
 const omp = launcher([
  `const { spawn } = require("node:child_process");`,
  `const fs = require("node:fs");`,
  `const path = require("node:path");`,
  `fs.writeFileSync(path.join(${JSON.stringify(pids)}, "stub." + process.pid), "");`,
  `const child = spawn(${JSON.stringify(process.execPath)}, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
  `fs.writeFileSync(path.join(${JSON.stringify(pids)}, "child." + child.pid), "");`,
  `setInterval(() => {}, 1000);`,
 ].join("\n"));
 let passed = false;
 try {
  const r = runWith({ OMP_BIN: omp }, RUN_MS, "--home", home, "--timeout", "10");
  if (recorded().length !== 2) throw new Error(`fixture did not start (markers: ${recorded().length}); this is not a timeout-handling failure\n${diagnose(r)}`);
  expect(r.status).toBe(1);
  expect(r.stdout).toMatch(/timed out/i);
  expect(r.stdout).not.toMatch(/could not start|exit (null|undefined)/);
  expect(existsSync(join(home, "distill", "_harness.state.json"))).toBe(false);
  expect(waitDead(recorded(), WAIT_MS)).toEqual([]);
  passed = true;
 } finally {
  const all = recorded();
  reap(all);
  const survivors = waitDead(all, WAIT_MS);
  if (survivors.length > 0) {
   const note = `fixture processes still alive after bounded cleanup: ${survivors.join(", ")}`;
   // never replace the assertion that is already failing: report the survivors beside it instead
   if (passed) throw new Error(note);
   console.error(note);
  }
 }
}, TEST_MS);

test("loop: a code-0 model step whose cleanup could not be verified is rejected before any answer or state write", () => {
 // The runner's job kernel can end a natural-looking step (code 0, no error, no timeout) with
 // cleanupVerified false when its job query/terminate fails — a state the old natural-close never
 // produced. The consumer seam below redirects only the spawned loop's runProcess import (a
 // --preload plugin) to resolve exactly that result; the brief may exist, but nothing downstream.
 const home = pooledHome();
 const preload = join(root, `stub-runner-${Math.random().toString(36).slice(2)}.ts`);
 writeFileSync(preload, [
  `Bun.plugin({`,
  ` name: "unverified-runner",`,
  ` target: "bun",`,
  ` setup(build) {`,
  `  build.onLoad({ filter: /smoke-process\\.mjs$/ }, () => ({ contents: "export function runProcess() { return Promise.resolve({ code: 0, stdout: '[]', stderr: '', timedOut: false, cleanupVerified: false }); }", loader: "js" }));`,
  ` },`,
  `});`,
 ].join("\n"));
 const r = spawnSync(process.execPath, ["--preload", preload, script, "--home", home, "--timeout", "10"], { encoding: "utf8", timeout: RUN_MS, env: baseEnv() });
 expect(r.status).toBe(1);
 expect(r.stdout).toMatch(/without verified cleanup/i);
 expect(existsSync(join(home, "distill", "_harness.json"))).toBe(false); // the answer was never written
 expect(existsSync(join(home, "distill", "_harness.state.json"))).toBe(false); // the briefed state was not advanced
 expect(existsSync(join(home, "learned"))).toBe(false); // and nothing was imported
}, TEST_MS);

/**
 * A stub model that records its own and a child's pid (so the test can reap them independent of
 * the code under test), then runs `behaviour`. Both processes self-exit after 40 s, so a failed
 * cleanup can never outlive the suite by much even if the test's own reaping also fails.
 */
const trackedStub = (pids: string, behaviour: string): string =>
 [
  `const { spawn } = require("node:child_process");`,
  `const fs = require("node:fs");`,
  `const path = require("node:path");`,
  `fs.writeFileSync(path.join(${JSON.stringify(pids)}, "stub." + process.pid), "");`,
  `const child = spawn(${JSON.stringify(process.execPath)}, ["-e", "setTimeout(() => {}, 40000)"], { stdio: "ignore" });`,
  `fs.writeFileSync(path.join(${JSON.stringify(pids)}, "child." + child.pid), "");`,
  `setTimeout(() => process.exit(0), 40000);`,
  behaviour,
 ].join("\n");

/** Runs `fn`, then always terminates and waits for the processes recorded in `pids` (never masking an assertion already failing). */
const withReaped = (pids: string, fn: (recorded: () => number[]) => void): void => {
 const recorded = (): number[] => readdirSync(pids).map((f) => Number(f.split(".")[1]));
 let passed = false;
 try {
  fn(recorded);
  passed = true;
 } finally {
  const all = recorded();
  reap(all);
  const survivors = waitDead(all, WAIT_MS);
  if (survivors.length > 0) {
   const note = `fixture processes still alive after bounded cleanup: ${survivors.join(", ")}`;
   if (passed) throw new Error(note);
   console.error(note);
  }
 }
};

// Capture-time output budgets: the 64 MiB flood is itself bounded (the fixture stops writing, then
// idles), so an implementation without a budget accumulates a finite amount and is merely reported
// as a timeout 10 s later — the assertion is on WHY the run failed, not on memory.
test.each(["stdout", "stderr"] as const)("loop: a model step that floods %s is stopped at a capture-time byte budget, its tree is killed and the state is not advanced", (stream) => {
 const home = pooledHome();
 const pids = join(root, `pids-${Math.random().toString(36).slice(2)}`);
 mkdirSync(pids, { recursive: true });
 const omp = launcher(trackedStub(pids, [
  `const stream = process.${stream};`,
  `const chunk = "x".repeat(65536);`,
  `let sent = 0;`,
  `const pump = () => {`,
  ` while (sent < 64 * 1024 * 1024) {`,
  `  sent += chunk.length;`,
  `  if (!stream.write(chunk)) return void stream.once("drain", pump);`,
  ` }`,
  `};`,
  `pump();`,
 ].join("\n")));
 withReaped(pids, (recorded) => {
  const r = runWith({ OMP_BIN: omp }, RUN_MS, "--home", home, "--timeout", "10");
  if (recorded().length !== 2) throw new Error(`fixture did not start (markers: ${recorded().length}); this is not an output-budget failure\n${diagnose(r)}`);
  expect(r.status).toBe(1);
  expect(r.stdout).toMatch(/output.*(limit|exceed|budget)|(limit|exceed|budget).*output/i);
  expect(r.stdout).not.toMatch(/timed out|could not start/i);
  expect(existsSync(join(home, "distill", "_harness.state.json"))).toBe(false);
  expect(waitDead(recorded(), WAIT_MS)).toEqual([]);
 });
}, TEST_MS);

test("loop: a UTF-8 character split across stdout chunks round-trips into the authoritative answer", () => {
 const home = pooledHome();
 const [id] = clusterIds(home);
 const body = "Définir la clé API avant d'exécuter l'outil, à la française.";
 const reply = JSON.stringify([{ cluster: id, on: "result", match: "Error: missing api key", body }]);
 const split = Buffer.from(reply, "utf8").findIndex((b) => b >= 0x80) + 1; // between the two bytes of the first accented letter
 const omp = launcher([
  `const buf = Buffer.from(${JSON.stringify(reply)}, "utf8");`,
  `process.stdout.write(buf.subarray(0, ${split}));`,
  `setTimeout(() => process.stdout.write(buf.subarray(${split})), 400);`,
 ].join("\n"));
 const r = runWith({ OMP_BIN: omp }, RUN_MS, "--home", home);
 if (r.status !== 0) throw new Error(`loop failed: ${diagnose(r)}`);
 expect(r.stdout).toContain("imported/rejected/problems: 1/0/0");
 const answer = JSON.parse(readFileSync(join(home, "distill", "_harness.json"), "utf8")) as { body: string }[];
 expect(answer[0]!.body).toBe(body);
 const rule = readFileSync(join(home, "learned", "_harness", learned(home)[0]!), "utf8");
 expect(rule).toContain(body);
 expect(rule).not.toContain("\uFFFD");
}, TEST_MS);
