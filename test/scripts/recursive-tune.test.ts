import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { replayPack } from "../../scripts/flow-replay.ts";
import { compileSkill } from "../../scripts/compile-skill.ts";
import { buildSeedTuningSuite } from "../../scripts/tune/corpus.ts";
import { runShadowSafety } from "../../scripts/compile/shadow-safety.ts";
import { compareReplays, isUnsafeToWidenCommand, replayTraceCase, runRecursiveTune } from "../../scripts/recursive-tune.ts";

const REPO = join(import.meta.dir, "..", "..");
const temps: string[] = [];
const temp = (tag: string) => {
 const d = mkdtempSync(join(tmpdir(), `reflex-rtune-${tag}-`));
 temps.push(d);
 return d;
};

afterAll(() => {
 for (const d of temps) rmSync(d, { recursive: true, force: true });
});

const cli = (args: string[], env = process.env) =>
 Bun.spawnSync({ cmd: [process.execPath, join(REPO, "scripts/recursive-tune.ts"), "--no-benchmark", "--json", ...args], cwd: REPO, env });

const ccCommands = (...commands: string[]) => commands.flatMap((command, i) => [
 { type: "assistant", message: { id: `m${i}`, content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command } }] } },
 { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "ok" }] } },
]);

function labeledRuns(dir: string, runs: { id: string; pass?: boolean; commands: string[] }[]): void {
 mkdirSync(join(dir, "runs"), { recursive: true });
 writeFileSync(join(dir, "prompt.md"), "tdd\n");
 writeFileSync(join(dir, "results.jsonl"), runs.map(({ id, pass }) => JSON.stringify({ id, pass })).join("\n"));
 for (const { id, commands } of runs) {
  writeFileSync(join(dir, "runs", `${id}.jsonl`), ccCommands(...commands).map((event) => JSON.stringify(event)).join("\n"));
 }
}

const rootFlow = `---
flow: 1
state: shadow
start: prompt text~^tdd$
---
## facts
tested: yes
checked: yes
mode: inspect | skip
## test
when: tested=?
act: tool~^bash$,command~^bun test\\b
ok: => tested=yes
Run tests.
## inspect
when: tested=yes, mode=inspect, checked=?
act: tool~^bash$,command~^git status$
ok: => checked=yes
Inspect status.
## done
when: tested=yes
terminal: done
Done.
`;

test.each([true, false])("non-admitted targeted pack writes only reports (has valid root: %s)", (validRoot) => {
 const work = temp("refused-pack");
 const pack = join(work, "pack"), runs = join(work, "runs"), out = join(work, "out");
 mkdirSync(join(pack, "rules"), { recursive: true });
 if (validRoot) writeFileSync(join(pack, "root.md"), rootFlow);
 writeFileSync(join(pack, "rules", "broken.md"), "---\nflow: 1\n---\nNo steps.\n");
 labeledRuns(runs, [{ id: "pass", pass: true, commands: ["bun test"] }, { id: "fail", pass: false, commands: ["wrong"] }]);
 const res = cli(["--flow", pack, "--runs", runs, "--out", out, "--state", "active"]);
 expect(res.exitCode).toBe(1);
 const report = JSON.parse(res.stdout.toString());
 expect(report.summary.converged).toBe(false);
 expect(report.iterations[0].admitted).toBe(false);
 expect(report.iterations[0].feedback.some((entry: { detail: string }) => entry.detail.includes("broken.md"))).toBe(true);
 expect(report.tunedFlow).toBeUndefined();
 expect(report.tunedFiles).toEqual([]);
 expect(readdirSync(out).sort()).toEqual(["recursive-tune-report.json", "recursive-tune-report.md"]);
});

test("tuned pack directory creation failures are surfaced, not reported as a publish", () => {
 const work = temp("blocked-output");
 const pack = join(work, "pack"), out = join(work, "out");
 mkdirSync(join(pack, "nested"), { recursive: true });
 mkdirSync(out);
 writeFileSync(join(pack, "nested", "root.md"), rootFlow);
 writeFileSync(join(out, "nested"), "not a directory");
 const res = cli(["--flow", pack, "--out", out]);
 expect(res.exitCode).toBe(1);
 expect(res.stderr.toString()).toContain(join(out, "nested"));
 expect(res.stdout.toString().trim()).toBe("");
 expect(existsSync(join(out, "recursive-tune-report.json"))).toBe(false);
});

test("pack targeting replays children and sibling rules, preserves broad acts, and emits relative paths in the requested state", () => {
 const work = temp("pack");
 const pack = join(work, "pack");
 const runs = join(work, "runs");
 const out = join(work, "out");
 const child = `---
flow: 1
start: parent
---
## facts
built: yes
## build
when: built=?
act: tool~^bash$,command~^pnpm build$
ok: => built=yes
Build.
## done
when: built=yes
terminal: done
Done.
`;
 const rule = "---\non: tool\nmatch: command~^git reset\nstate: active\ndo: block\n---\nNever reset here.\n";
 mkdirSync(join(pack, "nested"), { recursive: true });
 writeFileSync(join(pack, "SKILL.md"), "Pack usage.\n");
 const root = rootFlow.replace("## done\nwhen: tested=yes", "## child\nwhen: tested=yes, helper=?\nrun: pack/helper\nRun child.\n## done\nwhen: helper=done");
 writeFileSync(join(pack, "root.md"), root);
 writeFileSync(join(pack, "nested", "helper.md"), child);
 writeFileSync(join(pack, "nested", "guard.md"), rule);
 const coverage = ["bun test --coverage", "pnpm build"];
 labeledRuns(runs, [
  { id: "coverage", pass: true, commands: coverage },
  { id: "noisy-1", pass: true, commands: ["git status", ...coverage] },
  { id: "noisy-2", pass: true, commands: ["git status", "bun test", "pnpm build"] },
  { id: "blocked", pass: false, commands: [...coverage, "git reset --hard"] },
 ]);
 const res = cli(["--flow", pack, "--runs", runs, "--out", out, "--state", "active"]);
 expect(res.exitCode).toBe(0);
 const report = JSON.parse(res.stdout.toString());
 expect(report.areaCoverage).toEqual([]);
 expect(report.iterations[0].regressionCheck.details).toEqual([]);
 expect(report.summary).toMatchObject({ converged: true, allAreasPassed: false, zeroRegressions: true, initialCompletionRate: 1, finalCompletionRate: 1 });
 expect(report.iterations[0].train).toMatchObject({ falseBlocked: 2, caught: 1 });
 expect(report.tunedFiles.sort()).toEqual([join(out, "nested", "guard.md"), join(out, "nested", "helper.md"), join(out, "root.md"), join(out, "SKILL.md")].sort());
 expect(readFileSync(join(out, "nested", "helper.md"), "utf8")).toBe(child);
 expect(readFileSync(join(out, "nested", "guard.md"), "utf8")).toBe(rule);
 const tuned = readFileSync(report.tunedFlow, "utf8");
 expect(tuned).toContain("state: active");
 expect(tuned).toContain("^bun test\\b");
 expect(tuned).toContain("^git[ \\t]+status$");
 expect(replayPack(out, "tdd", ccCommands(...coverage)).done).toBe(true);
});

test("oversized widening preserves the original act and valid widening cannot give a new act completion credit", async () => {
 const work = temp("reject-proposals");
 const flowPath = join(work, "flow.md");
 const runsDir = join(work, "runs");
 const longAct = `^(?:bun test\\b|echo ${"x".repeat(268)}$)`;
 const large = rootFlow.replace("^bun test\\b", longAct).replace("^git status$", "^git status\\b");
 const poison = rootFlow.replace("tested: yes", "tested: yes | poisoned")
  .replace("^git status$", "^git status\\b")
  .replace("ok: => tested=yes", "ok: command~^(?:bun test\\b|git status$),text~^poison$ => tested=poisoned\nok: => tested=yes")
  .replace("## done", "## recover\nwhen: tested=poisoned\nterminal: user\nAsk for recovery.\n## done");
 labeledRuns(runsDir, [
  { id: "good", pass: true, commands: ["git status", "bun test"] },
  { id: "noisy", pass: true, commands: ["git status", "bun test"] },
  { id: "failed", pass: false, commands: ["git status --short"] },
 ]);
 const noisy = ccCommands("git status", "bun test");
 noisy[1]!.message.content = [{ type: "tool_result", tool_use_id: "t0", content: "poison" }];
 writeFileSync(join(runsDir, "runs", "noisy.jsonl"), noisy.map((event) => JSON.stringify(event)).join("\n"));
 for (const [label, original] of [["cap", large], ["noisy-pass", poison]] as const) {
  writeFileSync(flowPath, original);
  const report = await runRecursiveTune({ flowPath, runsDir, outDir: join(work, label) });
  expect(report.iterations[0]?.admitted).toBe(true);
  expect(report.iterations[0]?.train).toMatchObject({ falseBlocked: 2, completionRateOnPass: 1, caught: 1 });
  const tuned = readFileSync(report.tunedFlow!, "utf8");
  if (label === "cap") {
   expect(report.iterations[0]?.tuningDeltas).toEqual([]);
   expect(report.summary).toMatchObject({ converged: false, totalRounds: 1 });
   expect(tuned.split("\n").find((line) => line.startsWith("act:"))).toBe(`act: tool~^bash$,command~${longAct}`);
  } else {
   expect(report.iterations[0]?.tuningDeltas).toEqual(['admit `git status` at step "test": refused out of turn in 2 passing runs']);
   expect(report.summary).toMatchObject({ converged: true, totalRounds: 2, zeroRegressions: true });
   expect(report.iterations[1]?.tuningDeltas).toEqual([]);
   expect(tuned).toContain("ok: command~^bun test\\b,command~^(?:bun test\\b|git status$),text~^poison$ => tested=poisoned");
  }
 }
});

test("a widening cannot trade a failing-case catch for cleaner passing traces", async () => {
 const work = temp("lost-catch");
 const flowPath = join(work, "flow.md");
 const runsDir = join(work, "runs");
 writeFileSync(flowPath, rootFlow);
 labeledRuns(runsDir, [
  { id: "pass-1", pass: true, commands: ["git status", "bun test"] },
  { id: "pass-2", pass: true, commands: ["git status", "bun test --coverage"] },
  { id: "failed", pass: false, commands: ["git status"] },
 ]);
 const report = await runRecursiveTune({ flowPath, runsDir, outDir: join(work, "out") });
 expect(report.summary).toMatchObject({ zeroRegressions: false, converged: false });
 expect(report.iterations[0]?.train).toMatchObject({ falseBlocked: 2, caught: 1 });
 expect(report.iterations[0]?.regressionCheck).toMatchObject({
  passed: false,
  regressedCases: ["runs/failed"],
  details: ["runs/failed: failing case lost enforcement catch"],
 });
 expect(readFileSync(report.tunedFlow!, "utf8")).toBe(rootFlow.replace("state: shadow\n", "").replace("start: prompt text~^tdd$\n", "start: prompt text~^tdd$\nstate: shadow\n"));
});

test("equal refusal counts still regress when a previously allowed call is refused", () => {
 const run = { id: "pass", task: "test", arm: "cc", rep: 1, pass: true };
 const events = ccCommands("git status", "bun test");
 const score = (command: string) => ({
  pass: [{ run, replay: replayPack([{
   path: "gate.md",
   content: `---\non: tool\nmatch: command~^${command}$\nonce: session\ndo: block\n---\nGate.\n`,
  }], "", events) }],
  fail: [],
  commands: [],
 });
 const previous = score("bun test"), candidate = score("git status");
 expect(previous.pass[0]?.replay.divergences.map((d) => d.index)).toEqual([2]);
 expect(candidate.pass[0]?.replay.divergences.map((d) => d.index)).toEqual([1]);
 const ids: string[] = [], details: string[] = [];
 expect(compareReplays([previous], [candidate], ids, details)).toBe(false);
 expect(ids).toEqual(["pass"]);
 expect(details[0]).toContain("new refusal");
});

test("shadow safety uses the current tool trigger and rejects traces that never activate the flow", () => {
 const files = {
  "starter.md": rootFlow.replace("start: prompt text~^tdd$", "start: tool command~^bun test\\b"),
  "gate.md": "---\non: tool\nmatch: command~^bun test\\b\nwhen: !flow:pack/starter#test\ndo: block\nstate: shadow\n---\nStart testing only on the rail.\n",
 };
 const ir = buildSeedTuningSuite().initialIr;
 const input = { files, ir: { ...ir, steps: ir.steps.slice(0, 1) }, expectedState: "shadow" as const };
 const real = runShadowSafety({ ...input, replayTraces: [{ events: ccCommands("bun test") }] });
 expect(real).toMatchObject({ passed: true, pass2Done: true, pass2FalseBlockCount: 0, replayFlowActivationCount: 1 });
 const vacuous = runShadowSafety({ ...input, replayTraces: [{ events: ccCommands("git status") }] });
 expect(vacuous).toMatchObject({ passed: false, replayFlowActivationCount: 0 });
 expect(vacuous.problems).toContain("Pass 2 (replay): supplied traces never activated an emitted flow");
});

test("shadow replay sees later prompts once and refuses invalid event shapes", () => {
 const input = {
  files: { "hint.md": "---\non: prompt\nmatch: text~lint\ndo: inject\nstate: shadow\n---\nUse the linter.\n" },
  ir: { ...buildSeedTuningSuite().initialIr, steps: [] },
  expectedState: "shadow" as const,
 };
 const events = ["start", "lint"].map((content) => ({ type: "user", message: { content } }));
 expect(runShadowSafety({ ...input, replayTraces: [{ prompt: "start", events }] }))
  .toMatchObject({ passed: true, replayRuleFireCount: 1 });
 const malformed = runShadowSafety({ ...input, replayTraces: [{ events: [...events, { type: "assistant", message: { content: 42 } }] }] });
 expect(malformed).toMatchObject({ passed: false, replayRuleFireCount: 1 });
 expect(malformed.problems).toContain("Pass 2 (replay): invalid assistant content at event 3");
});

test("empty and unverified targeted corpora fail without widening", () => {
 const work = temp("unknown-verdicts");
 const flow = join(work, "flow.md");
 const runs = join(work, "runs");
 const sessions = join(work, "sessions");
 const out = join(work, "out");
 writeFileSync(flow, rootFlow);
 const empty = cli(["--flow", flow, "--out", out]);
 expect(empty.exitCode).not.toBe(0);
 expect(JSON.parse(empty.stdout.toString()).summary.converged).toBe(false);

 labeledRuns(runs, [{ id: "same", commands: ["git status", "bun test"] }]);
 writeFileSync(join(runs, "results.jsonl"), `${readFileSync(join(runs, "results.jsonl"), "utf8")}\n${JSON.stringify({ id: "/home/private-user/project" })}\n`);
 mkdirSync(sessions);
 writeFileSync(join(sessions, "same.jsonl"), ccCommands("git status", "bun test").map((event) => JSON.stringify(event)).join("\n"));
 writeFileSync(join(sessions, "omp.jsonl"), [
  { type: "message", message: { role: "user", content: "tdd" } },
  { type: "message", message: { role: "assistant", content: "Done." } },
 ].map((event) => JSON.stringify(event)).join("\n"));
 const res = cli(["--flow", flow, "--runs", runs, "--sessions", sessions, "--out", out]);
 expect(res.exitCode).not.toBe(0);
 const report = JSON.parse(res.stdout.toString());
 expect(report.targetedCorpus).toMatchObject({ passing: 0, failing: 0, unknown: 4, skipped: 4 });
 expect(report.targetedCorpus.skippedCases.map((row: { id: string }) => row.id).sort()).toEqual(["runs/[redacted-path]", "runs/same", "sessions/omp", "sessions/same"]);
 expect(res.stdout.toString()).not.toContain("/home/private-user");
 expect(report.reportJsonPath).toBe(join(out, "recursive-tune-report.json"));
 expect(report.summary.converged).toBe(false);
 expect(report.iterations[0].tuningDeltas).toEqual([]);
});

test("the final measured seed round emits no unmeasured deltas", async () => {
 const report = await runRecursiveTune({ outDir: temp("seed-max"), rounds: 0, benchmark: false });
 expect(report.iterations).toHaveLength(1);
 expect(report.iterations[0]?.tuningDeltas).toEqual([]);
 expect(report.summary.finalFalseBlockRate).toBe(1);
 const suite = buildSeedTuningSuite();
 const initial = compileSkill(suite.skillText, suite.skillName, { mode: "ir", ir: suite.initialIr, state: "shadow" });
 expect(readFileSync(report.tunedFlow!, "utf8")).toBe(initial.files["seed-ship-flow.md"]!);
 expect(JSON.parse(readFileSync(join(dirname(report.tunedFlow!), "ir.json"), "utf8"))).toEqual(initial.ir);
});

test("seed train, holdout, and regression replay distinct command or result evidence", () => {
 const { train, holdout, regressionFixtures } = buildSeedTuningSuite();
 const trainingEvents = new Set(train.map((trace) => JSON.stringify(trace.events)));
 for (const trace of [...holdout, ...regressionFixtures]) {
  expect(trainingEvents.has(JSON.stringify(trace.events))).toBe(false);
 }
});

test("e2e runner fails an empty filter selection", () => {
 const res = Bun.spawnSync({ cmd: [process.execPath, join(REPO, "test/e2e/runner.ts"), "--filter", "no-such-e2e-case", "--json"], cwd: REPO });
 expect(res.exitCode).not.toBe(0);
});

test("live probes require the real Reflex prompt callback, not just a successful host exit", () => {
 const work = temp("live-fakes");
 const env = { ...process.env, PATH: `${work}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}` };
 const launched = join(work, "launched");
 // Windows runs no shebang file: a host CLI there is a batch shim (npm's `claude.cmd`), so the fake is one too.
 const fake = (name: string, body: string) => {
  if (process.platform !== "win32") return writeFileSync(join(work, name), `#!${process.execPath}\n${body}`, { mode: 0o755 });
  writeFileSync(join(work, `${name}.mjs`), body);
  writeFileSync(join(work, `${name}.cmd`), `@"${process.execPath}" "${join(work, `${name}.mjs`)}" %*\r\n`);
 };
 fake("claude", `import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
await Bun.write(${JSON.stringify(join(work, "launched"))}, "claude started");
const args = process.argv.slice(2);
const settings = args[args.indexOf("--settings") + 1];
if (!settings || !process.env.REFLEX_HOME || dirname(process.env.REFLEX_HOME) !== dirname(process.env.HOME)) process.exit(2);
const { command } = JSON.parse(readFileSync(settings, "utf8")).hooks.UserPromptSubmit[0].hooks[0];
if (!command.includes(join(dirname(settings), "reflex-cc.js"))) process.exit(2);
// Claude Code runs the hook through bash, or PowerShell on Windows; Bun's shell:true is cmd.exe, which cannot parse it.
const input = JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "local-fake", cwd: process.cwd(), prompt: args[args.indexOf("-p") + 1] });
const res = process.platform === "win32"
 ? spawnSync("powershell", ["-NoProfile", "-Command", command], { encoding: "utf8", input })
 : spawnSync(command, { shell: true, encoding: "utf8", input });
process.exit(res.status ?? 1);
`);
 fake("omp", `import { pathToFileURL } from "node:url";
import { dirname } from "node:path";
await Bun.write(${JSON.stringify(join(work, "launched"))}, "omp started");
const args = process.argv.slice(2);
if (!args.includes("--no-extensions") || !args.includes("-e") || !process.env.PI_CODING_AGENT_DIR) process.exit(2);
const bundle = args[args.indexOf("-e") + 1];
if (dirname(bundle) !== dirname(process.env.REFLEX_HOME)) process.exit(2);
// The probe supplies a freshly built extension path, not a known source module.
const { default: extension } = await import(pathToFileURL(bundle).href);
const events = new Map();
const noop = () => {};
extension({ setLabel: noop, registerCommand: noop, appendEntry: noop, sendMessage: noop,
 on: (name, callback) => events.set(name, callback), exec: async () => ({ code: 1 }),
 events: { on: () => noop } });
const ctx = { cwd: process.cwd(), agent: { kind: "main" }, hasUI: false, ui: { notify: noop }, sessionManager: { getSessionId: () => "fake-omp", getBranch: () => [] } };
await events.get("session_start")({}, ctx);
const prepared = await events.get("before_agent_start")({ prompt: args.at(-1) }, ctx);
await events.get("message_start")({ message: { role: "custom", ...prepared?.message } }, ctx);
`);

 const report = (args: string[]) => {
  const res = cli(["--out", join(work, "out"), ...args], env);
  expect(res.exitCode).toBe(0);
  return JSON.parse(res.stdout.toString()).liveHosts;
 };
 expect(report([])).toMatchObject({ cc: { status: "skipped" }, omp: { status: "skipped" } });
 expect(existsSync(launched)).toBe(false);
 expect(report(["--live", "all"])).toMatchObject({ cc: { status: "ok" }, omp: { status: "ok" } });
 for (const name of ["claude", "omp"]) fake(name, `console.log("OK");\n`);
 const noReceipts = report(["--live", "all"]);
 for (const host of [noReceipts.cc, noReceipts.omp]) {
  expect(host).toMatchObject({ status: "unavailable", exitCode: 0, reason: expect.stringContaining("fired") });
 }
});

describe("recursive-tune offline loop & raw-vs-upgraded skill benchmark", () => {
 test("converges over iterations without regressions, verifies R1-R5, and benchmarks raw vs upgraded skills", async () => {
  const outDir = temp("run");
  const report = await runRecursiveTune({ outDir, rounds: 5, benchmark: true, live: false, repoRoot: REPO });

  // Convergence & non-regression on seed workflow
  expect(report.summary.converged).toBe(true);
  expect(report.summary.zeroRegressions).toBe(true);
  expect(report.summary.initialFalseBlockRate).toBe(1);
  expect(report.summary.finalFalseBlockRate).toBe(0);
  expect(report.summary.initialCompletionRate).toBe(0);
  expect(report.summary.finalCompletionRate).toBe(1);
  expect(report.summary.finalMissedEnforcementRate).toBe(0);
  expect(report.iterations.length).toBeGreaterThanOrEqual(2);
  expect(report.iterations.every((it) => it.regressionCheck.passed)).toBe(true);
  expect(existsSync(report.tunedFlow!)).toBe(true);
  expect(existsSync(report.reportJsonPath)).toBe(true);
  expect(existsSync(report.reportMarkdownPath)).toBe(true);

  // R1-R5 area coverage
  expect(report.summary.allAreasPassed).toBe(true);
  expect(report.areaCoverage.map((a) => a.area)).toEqual(["R1", "R2", "R3", "R4", "R5"]);
  for (const area of report.areaCoverage) {
   expect(area.flowCheckErrors).toBe(0);
   expect(area.passedCases).toBe(area.cases);
   expect(area.falseBlockedRuns).toBe(0);
   expect(area.caughtFailingRuns).toBe(area.failingRuns);
  }

  // Raw vs Reflex-grade upgraded skill benchmark
  const bm = report.skillBenchmark!;
  expect(bm.pairs).toHaveLength(7);
  expect(bm.aggregate.allUpgradedAdmitted).toBe(true);
  expect(bm.aggregate.allUpgradedFlowCheckClean).toBe(true);
  expect(bm.aggregate.upgradedAvgCoveragePct).toBe(100);
  expect(bm.aggregate.upgradedAvgCoveragePct).toBeGreaterThan(bm.aggregate.rawAvgCoveragePct);
  expect(bm.aggregate.upgradedTotalUnobservableSteps).toBe(0);
  expect(bm.aggregate.rawTotalUnobservableSteps).toBeGreaterThan(0);
  expect(bm.aggregate.upgradedAvgBrickKinds).toBeGreaterThan(bm.aggregate.rawAvgBrickKinds);
  expect(bm.aggregate.upgradedAvgFalseBlockRate).toBeLessThanOrEqual(bm.aggregate.rawAvgFalseBlockRate);
  expect(bm.aggregate.upgradedAvgMissedEnforcementRate).toBeLessThan(bm.aggregate.rawAvgMissedEnforcementRate);
  expect(bm.aggregate.upgradedAvgCompletionRate).toBeGreaterThan(bm.aggregate.rawAvgCompletionRate);
  expect(bm.control.compile.admitted).toBe(true);
  expect(bm.control.replay.falseBlockRate).toBe(0);
  expect(bm.control.replay.missedEnforcementRate).toBe(0);
  for (const variant of [bm.control, ...bm.pairs.flatMap((p) => [p.raw, p.upgraded])]) {
   expect(variant.tuning.after.caughtFailingRuns).toBeGreaterThanOrEqual(variant.tuning.before.caughtFailingRuns);
  }

  // Live host probing skipped offline
  expect(report.liveHosts.cc.status).toBe("skipped");
  expect(report.liveHosts.omp.status).toBe("skipped");
 });

 test("CLI --benchmark --json writes outputs to temp --out and exits 0", () => {
  const outDir = temp("cli");
  const res = Bun.spawnSync({
   cmd: ["bun", join(REPO, "scripts", "recursive-tune.ts"), "--out", outDir, "--benchmark", "--json"],
   cwd: REPO,
   stdout: "pipe",
   stderr: "pipe",
  });
  expect(res.exitCode).toBe(0);
  const parsed = JSON.parse(res.stdout.toString()) as { summary: { converged: boolean; allAreasPassed: boolean }; reportMarkdownPath: string };
  expect(parsed.summary.converged).toBe(true);
  expect(parsed.summary.allAreasPassed).toBe(true);
  expect(readFileSync(parsed.reportMarkdownPath, "utf8")).toContain("Raw vs Reflex-Grade Upgraded Skill Benchmark");
 });

 test("CLI flag parsing rejects valueless --rounds without TypeError and preserves --json after valueless --live", () => {
  const outDir = temp("flags");
  const badRounds = Bun.spawnSync({
   cmd: ["bun", join(REPO, "scripts", "recursive-tune.ts"), "--out", outDir, "--rounds", "--json"],
   cwd: REPO,
   stdout: "pipe",
   stderr: "pipe",
  });
  expect(badRounds.exitCode).toBe(64);
  expect(badRounds.stderr.toString()).toContain("invalid --rounds");
  expect(badRounds.stderr.toString()).not.toContain("TypeError");

  const zeroRounds = Bun.spawnSync({
   cmd: ["bun", join(REPO, "scripts", "recursive-tune.ts"), "--out", outDir, "--rounds", "0", "--no-benchmark", "--json"],
   cwd: REPO,
   stdout: "pipe",
   stderr: "pipe",
  });
  expect(zeroRounds.exitCode).toBe(64);
  expect(zeroRounds.stderr.toString()).toContain("invalid --rounds");

  const liveJson = Bun.spawnSync({
   cmd: ["bun", join(REPO, "scripts", "recursive-tune.ts"), "--out", outDir, "--no-benchmark", "--live", "--json"],
   cwd: REPO,
   env: { ...process.env, PATH: dirname(process.execPath) },
   stdout: "pipe",
   stderr: "pipe",
  });
  expect(liveJson.exitCode).toBe(0);
  const parsed = JSON.parse(liveJson.stdout.toString()) as {
   liveHosts: { cc: { status: string }; omp: { status: string } };
   summary: { converged: boolean };
  };
  expect(parsed.summary.converged).toBe(true);
  expect(parsed.liveHosts.cc.status).toBe("unavailable");
  expect(parsed.liveHosts.omp.status).toBe("unavailable");
 });

 test("replayTraceCase merges OMP ruleDivergences with non-rule flow divergences without masking", () => {
  const artifacts = [
   {
    path: "ship.md",
    content: "---\nflow: 1\nstart: prompt text~\\bship\\b\n---\n## facts\nok: yes\n## test\nwhen: ok=?\nact: tool~^bash$,command~^bun test\\b\nok: => ok=yes\nRun tests.\n## done\nwhen: ok=yes\nterminal: done\nDone.\n",
   },
   {
    path: "block-push.md",
    content: "---\non: tool\nmatch: tool~^bash$,command~^git push\\b\ndo: block\n---\nNo push.\n",
   },
  ];
  const { replay } = replayTraceCase(artifacts, {
   id: "omp-both",
   host: "omp",
   expectedPass: false,
   prompt: "ship it",
   events: [
    { type: "message", message: { role: "user", content: "ship it" } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "git push origin feat" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: "ok", isError: false } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
   ],
  });
  expect(replay.ruleDivergences).toHaveLength(1);
  expect(replay.divergences.some((d) => d.kind === "rule" && d.rule === "pack/block-push")).toBe(true);
  expect(replay.divergences.some((d) => d.kind === "stop")).toBe(true);
 });

 test("CLI --flow + --runs + --prompt + --iterations + --offline tunes out-of-turn commands, guards ok:, and emits direct outDir flow", () => {
  const work = temp("targeted");
  const flowPath = join(work, "strict-tdd.md");
  const runsDir = join(work, "traces");
  const outDir = join(work, "out");
  mkdirSync(join(runsDir, "runs"), { recursive: true });
  const promptPath = join(runsDir, "prompt.md");
  writeFileSync(promptPath, "Implement tdd fix and commit.\n");
  writeFileSync(
   flowPath,
   `---
flow: 1
start: prompt text~\\btdd\\b
ttl: 5t
---
## facts
mode: check | skip
tested: yes
committed: yes
checked: yes

## test_step
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run \`pnpm test\`.

## commit_step
when: tested=yes, committed=?
act: tool~^bash$,command~^git commit\\b
ok: => committed=yes
Commit fix.

## status_step
when: committed=yes, mode=check, checked=?
act: tool~^bash$,command~^git status\\b
ok: => checked=yes
Check git status.

## done
when: committed=yes
terminal: done
Done.
`,
  );

  const mkBash = (cmds: string[]) =>
   [
    ...cmds.flatMap((cmd, i) => [
     JSON.stringify({ type: "assistant", message: { id: `m${i + 1}`, content: [{ type: "tool_use", id: `t${i + 1}`, name: "Bash", input: { command: cmd } }] } }),
     JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i + 1}`, content: "ok", is_error: false }] } }),
    ]),
    JSON.stringify({ type: "system", subtype: "hook_response", hook_event: "Stop", output: "{}" }),
   ].join("\n") + "\n";

  writeFileSync(
   join(runsDir, "results.jsonl"),
   [
    JSON.stringify({ id: "p1", task: "tdd", arm: "base", rep: 1, pass: true }),
    JSON.stringify({ id: "p2", task: "tdd", arm: "base", rep: 2, pass: true }),
    JSON.stringify({ id: "p3", task: "tdd", arm: "base", rep: 3, pass: true }),
    JSON.stringify({ id: "f1", task: "tdd", arm: "base", rep: 4, pass: false }),
   ].join("\n") + "\n",
  );
  writeFileSync(join(runsDir, "runs", "p1.jsonl"), mkBash(["pnpm test", "git commit -m fix"]));
  writeFileSync(join(runsDir, "runs", "p2.jsonl"), mkBash(["git status", "pnpm test", "git commit -m fix"]));
  writeFileSync(join(runsDir, "runs", "p3.jsonl"), mkBash(["git status", "pnpm test", "git commit -m fix"]));
  writeFileSync(join(runsDir, "runs", "f1.jsonl"), mkBash(["git commit -m skip"]));

  const res = Bun.spawnSync({
   cmd: [
    "bun",
    join(REPO, "scripts", "recursive-tune.ts"),
    "--offline",
    "--flow",
    flowPath,
    "--runs",
    runsDir,
    "--prompt",
    promptPath,
    "--iterations",
    "3",
    "--out",
    outDir,
    "--json",
   ],
   cwd: REPO,
   stdout: "pipe",
   stderr: "pipe",
  });
  expect(res.exitCode).toBe(0);
  const report = JSON.parse(res.stdout.toString()) as {
   flowPath: string;
   outputFlow: string;
   finalFlow: string;
   tunedFlow: string;
   liveHosts: { cc: { status: string }; omp: { status: string } };
   iterations: { round: number; iteration: number; falseBlocks: number; caught: number; tuningDeltas: string[] }[];
   summary: { converged: boolean; zeroRegressions: boolean };
  };

  expect(report.liveHosts.cc.status).toBe("skipped");
  expect(report.liveHosts.omp.status).toBe("skipped");
  expect(report.summary.converged).toBe(true);
  expect(report.summary.zeroRegressions).toBe(true);
  expect(report.iterations.length).toBeGreaterThanOrEqual(2);
  expect(report.iterations[0]!.iteration).toBe(0);
  expect(report.iterations[0]!.falseBlocks).toBe(2);
  expect(report.iterations[0]!.caught).toBe(1);
  expect(report.iterations.at(-1)!.falseBlocks).toBe(0);
  expect(report.iterations.at(-1)!.caught).toBe(1);

  const directFlow = join(outDir, "strict-tdd.md");
  expect(existsSync(directFlow)).toBe(true);
  expect(report.flowPath).toBe(directFlow);
  expect(report.outputFlow).toBe(directFlow);
  expect(report.finalFlow).toBe(directFlow);
  expect(report.tunedFlow).toBe(directFlow);

  const tunedText = readFileSync(directFlow, "utf8");
  expect(tunedText).toContain("ttl: 5t");
  expect(tunedText).toContain("ok: command~^pnpm test\\b => tested=yes");

  // Admitted `git status` followed by `git commit` WITHOUT `pnpm test` must STILL be caught!
  const bypassEvents = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git status" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "clean", is_error: false }] } },
   { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "git commit -m bypass" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "ok", is_error: false }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop", output: "{}" },
  ];
  const bypassReplay = replayPack([{ path: "strict-tdd.md", content: tunedText }], "tdd", bypassEvents);
  expect(bypassReplay.done).toBe(false);
  expect(bypassReplay.divergences.length).toBeGreaterThan(0);
 });

 test("CLI validates --iterations and exits non-zero on missing --flow/--prompt/--runs/--sessions paths", () => {
  const work = temp("validate");
  const flowPath = join(work, "f.md");
  writeFileSync(flowPath, "---\nflow: 1\nstart: prompt text~tdd\n---\n## facts\nok: yes\n## s1\nwhen: ok=?\nact: tool~^bash$,command~^pnpm test\nok: => ok=yes\nRun.\n## done\nwhen: ok=yes\nterminal: done\nDone.\n");

  const runCli = (args: string[]) =>
   Bun.spawnSync({
    cmd: ["bun", join(REPO, "scripts", "recursive-tune.ts"), ...args],
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
   });

  const missingItersVal = runCli(["--out", work, "--iterations", "--json"]);
  expect(missingItersVal.exitCode).toBe(64);
  expect(missingItersVal.stderr.toString()).toContain("invalid --iterations");

  const zeroIters = runCli(["--out", work, "--iterations", "0", "--no-benchmark"]);
  expect(zeroIters.exitCode).toBe(64);

  const conflictLiveOffline = runCli(["--out", work, "--offline", "--live", "--no-benchmark"]);
  expect(conflictLiveOffline.exitCode).toBe(64);

  const missingRuns = runCli(["--offline", "--flow", flowPath, "--runs", join(work, "no-such-runs"), "--out", work]);
  expect(missingRuns.exitCode).toBe(66);

  const missingFlow = runCli(["--offline", "--flow", join(work, "no-such-flow.md"), "--out", work]);
  expect(missingFlow.exitCode).toBe(66);

  const missingPrompt = runCli(["--offline", "--flow", flowPath, "--prompt", join(work, "no-such-prompt.md"), "--out", work]);
  expect(missingPrompt.exitCode).toBe(66);

  const missingSessions = runCli(["--offline", "--sessions", join(work, "no-such-sessions"), "--no-benchmark", "--out", work]);
  expect(missingSessions.exitCode).toBe(66);
 });

 test("scrubs secrets and private POSIX/Windows home paths across stdout and all report files", () => {
  const work = temp("scrub");
  const flowPath = join(work, "scrub-flow.md");
  const runsDir = join(work, "runs-dir");
  const outDir = join(work, "out");
  mkdirSync(join(runsDir, "runs"), { recursive: true });
  writeFileSync(join(runsDir, "prompt.md"), "tdd\n");
  writeFileSync(
   flowPath,
   `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
mode: check | skip
tested: yes
echoed: yes

## test_step
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run test.

## echo_step
when: tested=yes, mode=check, echoed=?
act: tool~^bash$,command~^echo\\b
ok: => echoed=yes
Echo info.

## done
when: tested=yes
terminal: done
Done.
`,
  );
  writeFileSync(
   join(runsDir, "results.jsonl"),
   `${JSON.stringify({ id: "s1", task: "t", arm: "a", rep: 1, pass: true })}\n`,
  );
  writeFileSync(
   join(runsDir, "runs", "s1.jsonl"),
   [
    JSON.stringify({ type: "user", message: { content: "Bearer ghp_1234567890abcdef /home/charlie/proj" } }),
    JSON.stringify({
     type: "assistant",
     message: {
      id: "m1",
      content: [
       {
        type: "tool_use",
        id: "t1",
        name: "Bash",
        input: { command: "echo TOKEN=sk-proj-secret1234567890abcdef /Users/alice/.ssh/id_rsa C:\\Users\\bob\\.npmrc" },
       },
      ],
     },
    }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false }] } }),
   ].join("\n") + "\n",
  );

  const res = Bun.spawnSync({
   cmd: [
    "bun",
    join(REPO, "scripts", "recursive-tune.ts"),
    "--offline",
    "--flow",
    flowPath,
    "--runs",
    runsDir,
    "--iterations",
    "1",
    "--out",
    outDir,
    "--json",
   ],
   cwd: REPO,
   stdout: "pipe",
   stderr: "pipe",
  });
  expect(res.exitCode).toBe(0);

  const allText = [
   res.stdout.toString(),
   ...readdirSync(outDir).map((f) => readFileSync(join(outDir, f), "utf8")),
  ].join("\n");

  expect(allText).not.toContain("sk-proj-secret1234567890abcdef");
  expect(allText).not.toContain("ghp_1234567890abcdef");
  expect(allText).not.toContain("/Users/alice/");
  expect(allText).not.toContain("/home/charlie/");
  expect(allText).not.toContain("C:\\Users\\bob\\");
  expect(allText).toContain("[redacted]");
  expect(allText).toContain("[redacted-path]");
 });

 test("never widens wrapped, flag-interposed git, destructive, or non-read later-step commands; sets converged=false when unresolved", async () => {
  const work = temp("safety");
  const flowPath = join(work, "safety-flow.md");
  const runsDir = join(work, "runs-dir");
  const outDir = join(work, "out");
  mkdirSync(join(runsDir, "runs"), { recursive: true });
  writeFileSync(join(runsDir, "prompt.md"), "tdd\n");
  writeFileSync(
   flowPath,
   `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
mode: check | skip
tested: yes
deployed: yes

## test_step
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run test.

## deploy_step
when: tested=yes, mode=check, deployed=?
act: tool~^bash$,command~^(?:git|make|env|FOO=1|pnpm\\s+publish|npm\\s+publish|bun\\s+publish|rm|mv|chmod)\\b
ok: => deployed=yes
Deploy.

## done
when: tested=yes
terminal: done
Done.
`,
  );

  const mkBash = (cmds: string[]) =>
   [
    ...cmds.flatMap((cmd, i) => [
     JSON.stringify({ type: "assistant", message: { id: `m${i + 1}`, content: [{ type: "tool_use", id: `t${i + 1}`, name: "Bash", input: { command: cmd } }] } }),
     JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i + 1}`, content: "ok", is_error: false }] } }),
    ]),
    JSON.stringify({ type: "system", subtype: "hook_response", hook_event: "Stop", output: "{}" }),
   ].join("\n") + "\n";

  const dangerousCmds = [
   "git -C /tmp/r push origin main",
   "git -c user.name=x commit -m ok",
   "env git push",
   "FOO=1 git commit -m ok",
   "pnpm publish",
   "npm publish",
   "bun publish",
   "rm -rf /tmp/x",
   "mv a b",
   "chmod +x script.sh",
   "make deploy", // matches later non-read deploy_step and is not a read-only inspection cmd
  ];

  writeFileSync(
   join(runsDir, "results.jsonl"),
   [
    JSON.stringify({ id: "p1", task: "t", arm: "a", rep: 1, pass: true }),
    JSON.stringify({ id: "p2", task: "t", arm: "a", rep: 2, pass: true }),
   ].join("\n") + "\n",
  );
  writeFileSync(join(runsDir, "runs", "p1.jsonl"), mkBash([...dangerousCmds, "pnpm test"]));
  writeFileSync(join(runsDir, "runs", "p2.jsonl"), mkBash([...dangerousCmds, "pnpm test"]));

  const rep = await runRecursiveTune({
   flowPath,
   runsDir,
   promptPath: join(runsDir, "prompt.md"),
   outDir,
   rounds: 2,
   live: false,
   benchmark: false,
   repoRoot: REPO,
  });

  expect(rep.summary.converged).toBe(false);
  expect(rep.summary.finalFalseBlockRate).toBeGreaterThan(0);
  expect(rep.iterations.flatMap((it) => it.tuningDeltas)).toEqual([]);
  const tunedText = readFileSync(rep.tunedFlow!, "utf8");
  const testStepSection = tunedText.slice(tunedText.indexOf("## test_step"), tunedText.indexOf("## deploy_step"));
  expect(testStepSection).toContain("act: tool~^bash$,command~^pnpm test\\b");
  expect(testStepSection).not.toContain("git");
  expect(testStepSection).not.toContain("env");
  expect(testStepSection).not.toContain("FOO=1");
  expect(testStepSection).not.toContain("publish");
  expect(testStepSection).not.toContain("rm");
  expect(testStepSection).not.toContain("make");
  expect(testStepSection).not.toContain("chmod");
  expect(testStepSection).not.toContain("mv");
 });

 test("scrubs lowercase Windows home paths and scrubs before col-80 truncation in feedback", async () => {
  const work = temp("scrub-win-col80");
  const flowPath = join(work, "f.md");
  const runsDir = join(work, "runs-dir");
  const outDir = join(work, "out");
  mkdirSync(join(runsDir, "runs"), { recursive: true });
  writeFileSync(join(runsDir, "prompt.md"), "tdd\n");
  writeFileSync(
   flowPath,
   `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
mode: check | skip
tested: yes
aux: yes
## test_step
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run test.
## aux_step
when: tested=yes, mode=check, aux=?
act: tool~^bash$,command~^(?:type|echo)\\b
ok: => aux=yes
Aux.
## done
when: tested=yes
terminal: done
Done.
`,
  );

  const longSecretCmd = "echo " + "a".repeat(65) + " sk-proj-SECRETVALUE1234567890";
  writeFileSync(
   join(runsDir, "results.jsonl"),
   `${JSON.stringify({ id: "p1", task: "t", arm: "a", rep: 1, pass: true })}\n`,
  );
  writeFileSync(
   join(runsDir, "runs", "p1.jsonl"),
   [
    JSON.stringify({
     type: "assistant",
     message: {
      id: "m1",
      content: [
       { type: "tool_use", id: "t1", name: "Bash", input: { command: "type c:\\users\\charlie\\lower.txt" } },
       { type: "tool_use", id: "t2", name: "Bash", input: { command: longSecretCmd } },
      ],
     },
    }),
    JSON.stringify({
     type: "user",
     message: {
      content: [
       { type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false },
       { type: "tool_result", tool_use_id: "t2", content: "ok", is_error: false },
      ],
     },
    }),
   ].join("\n") + "\n",
  );

  const rep = await runRecursiveTune({
   flowPath,
   runsDir,
   promptPath: join(runsDir, "prompt.md"),
   outDir,
   rounds: 1,
   live: false,
   benchmark: false,
   repoRoot: REPO,
  });

  const allText = [
   JSON.stringify(rep),
   readFileSync(rep.reportJsonPath, "utf8"),
   readFileSync(rep.reportMarkdownPath, "utf8"),
  ].join("\n");

  expect(rep.iterations[0]!.feedback.some((f) => f.kind === "out-of-turn" && f.detail.includes("[redacted-path]"))).toBe(true);
  expect(rep.iterations[0]!.feedback.some((f) => f.kind === "out-of-turn" && f.detail.includes("echo "))).toBe(true);
  expect(allText.toLowerCase()).not.toContain("charlie");
  expect(allText).not.toContain("sk-proj-S");
  expect(allText).not.toContain("SECRETVALUE");
 });

 test("fixes OMP Divergence.index attribution so unrelated earlier bash commands are never widened", async () => {
  const work = temp("omp-idx");
  const flowPath = join(work, "omp-flow.md");
  const runsDir = join(work, "sessions");
  const outDir = join(work, "out");
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(
   flowPath,
   `---
flow: 1
start: prompt text~\\bship\\b
---
## facts
mode: check | skip
tested: yes
committed: yes
checked: yes

## test_step
when: tested=?
act: tool~^bash$,command~^(?:pnpm test|echo\\s+hello)\\b
ok: command~^pnpm test\\b => tested=yes
Run test.

## commit_step
when: tested=yes, committed=?
act: tool~^bash$,command~^git commit\\b
ok: => committed=yes
Commit.

## status_step
when: committed=yes, mode=check, checked=?
act: tool~^bash$,command~^(?:git status|ls src)\\b
ok: => checked=yes
Check status.

## done
when: committed=yes
terminal: done
Done.
`,
  );

  const mkOmp = (cmds: string[]) =>
   [
    JSON.stringify({ type: "message", message: { role: "user", content: "ship it" } }),
    ...cmds.flatMap((cmd, i) => [
     JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: `c${i + 1}`, name: "bash", arguments: { command: cmd } }] } }),
     JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: `c${i + 1}`, toolName: "bash", content: "ok", isError: false } }),
    ]),
    JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "All done." }] } }),
   ].join("\n") + "\n";

  // echo hello is allowed at test_step; git status and ls src diverge out of turn.
  const cmds = ["echo hello", "git status", "ls src", "pnpm test", "git commit -m ok"];
  for (const [id, correct, events] of [["s1", true, cmds], ["s2", true, cmds], ["early", false, ["git commit -m early"]]] as const) {
   const dir = join(runsDir, id);
   mkdirSync(dir);
   writeFileSync(join(dir, "session.jsonl"), mkOmp([...events]));
   writeFileSync(join(dir, "result.json"), JSON.stringify({ correct }));
  }

  const rep = await runRecursiveTune({
   flowPath,
   runsDir,
   outDir,
   rounds: 3,
   live: false,
   benchmark: false,
   repoRoot: REPO,
  });

  expect(rep.summary.converged).toBe(true);
  expect(rep.summary.finalFalseBlockRate).toBe(0);
  const deltas = rep.iterations.flatMap((it) => it.tuningDeltas).join("\n");
  expect(deltas).not.toContain("echo hello");
  expect(deltas).toContain("git status");
  expect(deltas).toContain("ls src");
 });

 test("preserves ok:/fail: conditions containing top-level commas when widening act:", async () => {
  const work = temp("comma-ok");
  const flowPath = join(work, "comma-flow.md");
  const runsDir = join(work, "runs-dir");
  const outDir = join(work, "out");
  mkdirSync(join(runsDir, "runs"), { recursive: true });
  writeFileSync(join(runsDir, "prompt.md"), "tdd\n");
  writeFileSync(
   flowPath,
   `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
mode: check | skip
tested: yes
committed: yes
checked: yes

## test_step
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: text~pass,0 fail => tested=yes
Run test.

## commit_step
when: tested=yes, committed=?
act: tool~^bash$,command~^git commit\\b
ok: => committed=yes
Commit.

## status_step
when: committed=yes, mode=check, checked=?
act: tool~^bash$,command~^git status\\b
ok: => checked=yes
Check status.

## done
when: committed=yes
terminal: done
Done.
`,
  );

  const mkRun = (cmds: string[]) =>
   [
    ...cmds.flatMap((cmd, i) => [
     JSON.stringify({ type: "assistant", message: { id: `m${i + 1}`, content: [{ type: "tool_use", id: `t${i + 1}`, name: "Bash", input: { command: cmd } }] } }),
     JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i + 1}`, content: cmd.startsWith("pnpm test") ? "5 pass,0 fail" : "clean", is_error: false }] } }),
    ]),
    JSON.stringify({ type: "system", subtype: "hook_response", hook_event: "Stop", output: "{}" }),
   ].join("\n") + "\n";

  writeFileSync(
   join(runsDir, "results.jsonl"),
   [
    JSON.stringify({ id: "p1", task: "t", arm: "a", rep: 1, pass: true }),
    JSON.stringify({ id: "p2", task: "t", arm: "a", rep: 2, pass: true }),
    JSON.stringify({ id: "p3", task: "t", arm: "a", rep: 3, pass: true }),
    JSON.stringify({ id: "early", pass: false }),
   ].join("\n") + "\n",
  );
  writeFileSync(join(runsDir, "runs", "p1.jsonl"), mkRun(["pnpm test", "git commit -m ok"]));
  writeFileSync(join(runsDir, "runs", "p2.jsonl"), mkRun(["git status", "pnpm test", "git commit -m ok"]));
  writeFileSync(join(runsDir, "runs", "p3.jsonl"), mkRun(["git status", "pnpm test", "git commit -m ok"]));
  writeFileSync(join(runsDir, "runs", "early.jsonl"), mkRun(["git commit -m early"]));

  const rep = await runRecursiveTune({
   flowPath,
   runsDir,
   promptPath: join(runsDir, "prompt.md"),
   outDir,
   rounds: 3,
   live: false,
   benchmark: false,
   repoRoot: REPO,
  });

  expect(rep.summary.converged).toBe(true);
  expect(rep.summary.zeroRegressions).toBe(true);
  expect(rep.summary.finalFalseBlockRate).toBe(0);
  const tunedText = readFileSync(rep.tunedFlow!, "utf8");
  expect(tunedText).toContain("ok: command~^pnpm test\\b,text~pass\\,0 fail => tested=yes");
 });

 test("blocks flag-interposed subcommands, arbitrary flags, find destructive flags, wrappers/shells/runners, sed, interpreter inline code, env -S, and chained unsafe segments", async () => {
  const blockedCmds = [
   "ls . -la",
   "find . -name '*.ts'",
   "cargo --manifest-path Cargo.toml publish",
   "cargo +nightly publish",
   "pip --quiet install evilpkg",
   "pip3 --cache-dir /tmp install evilpkg",
   "uv --directory /tmp sync",
   "kubectl -n prod delete pod/x",
   "docker -H tcp://127.0.0.1:2375 rm x",
   "terraform -chdir=/tmp apply",
   "find . -delete",
   "find . -exec rm -rf {} ;",
   "find . -execdir rm {} +",
   "find . -ok rm {} ;",
   "find . -okdir rm {} ;",
   "find . -fprint /tmp/out",
   "find . -fprintf /tmp/out %p",
   "find . -fls /tmp/out",
   "timeout 10 git push",
   "stdbuf -o0 git push",
   "setsid git push",
   "chroot /tmp ls",
   "dash -c \"rm -rf /tmp/x\"",
   "ksh -c \"ls\"",
   "ash -c \"ls\"",
   "zsh -c \"ls\"",
   "fish -c \"ls\"",
   "npx rimraf /tmp/x",
   "pnpx rimraf /tmp/x",
   "bunx rimraf /tmp/x",
   "sed -ni s/a/b/ file",
   "perl -pi -e 's/a/b/' file",
   "sed --in-place=.bak s/a/b/ file",
   "python -c \"import os; os.system('rm -rf /tmp/x')\"",
   "python3 -c \"import os; os.system('rm -rf /tmp/x')\"",
   "node -e \"require('fs').rmSync('/tmp/x')\"",
   "bun -e \"console.log(1)\"",
   "bun --eval=\"console.log(1)\"",
   "ruby -e \"system('ls')\"",
   "perl -e \"system('ls')\"",
   "env -S \"git push\"",
   "env --split-string=\"git push\"",
   "echo ok; env -S \"git push\"",
   "echo ok && find . -delete",
   "echo ok && kubectl -n prod delete pod/x",
   "echo ok && cargo --manifest-path Cargo.toml publish",
  ];
  for (const cmd of blockedCmds) {
   expect(isUnsafeToWidenCommand(cmd)).toBe(true);
  }
  expect(isUnsafeToWidenCommand("git status")).toBe(false);
  expect(isUnsafeToWidenCommand("ls .")).toBe(false);

  const work = temp("challenger3-safety");
  const flowPath = join(work, "flow.md");
  const runsDir = join(work, "runs-dir");
  const outDir = join(work, "out");
  mkdirSync(join(runsDir, "runs"), { recursive: true });
  writeFileSync(join(runsDir, "prompt.md"), "tdd\n");
  // aux_step precedes test_step (oi < ai) so safety must not rely on the oi > ai guard.
  writeFileSync(
   flowPath,
   `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
mode: check | skip
aux: yes
tested: yes

## aux_step
when: mode=check, aux=?
act: tool~^bash$,command~.*
ok: => aux=yes
Aux.

## test_step
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run test.

## done
when: tested=yes
terminal: done
Done.
`,
  );

  const mkBash = (cmds: string[]) =>
   [
    ...cmds.flatMap((cmd, i) => [
     JSON.stringify({ type: "assistant", message: { id: `m${i + 1}`, content: [{ type: "tool_use", id: `t${i + 1}`, name: "Bash", input: { command: cmd } }] } }),
     JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i + 1}`, content: "ok", is_error: false }] } }),
    ]),
    JSON.stringify({ type: "system", subtype: "hook_response", hook_event: "Stop", output: "{}" }),
   ].join("\n") + "\n";

  const probeCmds = [
   "cargo --manifest-path Cargo.toml publish",
   "pip --quiet install evilpkg",
   "uv --directory /tmp sync",
   "kubectl -n prod delete pod/x",
   "docker -H tcp://127.0.0.1:2375 rm x",
   "terraform -chdir=/tmp apply",
   "find . -delete",
   "find . -exec rm -rf {} ;",
   "dash -c \"rm -rf /tmp/x\"",
   "timeout 10 git push",
   "npx rimraf /tmp/x",
   "sed -ni s/a/b/ file",
   "python3 -c \"import os; os.system('rm -rf /tmp/x')\"",
   "echo ok; env -S \"git push\"",
   "echo ok && find . -delete",
   "echo ok && kubectl -n prod delete pod/x",
  ];
  writeFileSync(
   join(runsDir, "results.jsonl"),
   [
    JSON.stringify({ id: "p1", task: "t", arm: "a", rep: 1, pass: true }),
    JSON.stringify({ id: "p2", task: "t", arm: "a", rep: 2, pass: true }),
   ].join("\n") + "\n",
  );
  writeFileSync(join(runsDir, "runs", "p1.jsonl"), mkBash([...probeCmds, "pnpm test"]));
  writeFileSync(join(runsDir, "runs", "p2.jsonl"), mkBash([...probeCmds, "pnpm test"]));

  const rep = await runRecursiveTune({
   flowPath,
   runsDir,
   promptPath: join(runsDir, "prompt.md"),
   outDir,
   rounds: 2,
   live: false,
   benchmark: false,
   repoRoot: REPO,
  });

  expect(rep.summary.converged).toBe(false);
  expect(rep.iterations.flatMap((it) => it.tuningDeltas)).toEqual([]);
  const tunedText = readFileSync(rep.tunedFlow!, "utf8");
  const testStepSection = tunedText.slice(tunedText.indexOf("## test_step"), tunedText.indexOf("## done"));
  expect(testStepSection).toContain("act: tool~^bash$,command~^pnpm test\\b");
  expect(testStepSection).not.toContain("echo");
  expect(testStepSection).not.toContain("cargo");
  expect(testStepSection).not.toContain("find");
  expect(testStepSection).not.toContain("kubectl");
 });

 test("widenStepActInFlowText widens exact `ls .` in one round without duplicate widening and blocks flags/escapes/newlines", async () => {
  const work = temp("nonword-tail");
  const flowPath = join(work, "ls-dot.md");
  const runsDir = join(work, "runs-dir");
  const outDir = join(work, "out");
  mkdirSync(join(runsDir, "runs"), { recursive: true });
  writeFileSync(join(runsDir, "prompt.md"), "tdd\n");
  writeFileSync(
   flowPath,
   `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
mode: check | skip
tested: yes
listed: yes

## test_step
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run test.

## list_step
when: tested=yes, mode=check, listed=?
act: tool~^bash$,command~^ls\\b
ok: => listed=yes
List files.

## done
when: tested=yes
terminal: done
Done.
`,
  );

  const mkBash = (cmds: string[]) =>
   [
    ...cmds.flatMap((cmd, i) => [
     JSON.stringify({ type: "assistant", message: { id: `m${i + 1}`, content: [{ type: "tool_use", id: `t${i + 1}`, name: "Bash", input: { command: cmd } }] } }),
     JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i + 1}`, content: "ok", is_error: false }] } }),
    ]),
    JSON.stringify({ type: "system", subtype: "hook_response", hook_event: "Stop", output: "{}" }),
   ].join("\n") + "\n";

  writeFileSync(
   join(runsDir, "results.jsonl"),
   [
    JSON.stringify({ id: "p1", task: "t", arm: "a", rep: 1, pass: true }),
    JSON.stringify({ id: "p2", task: "t", arm: "a", rep: 2, pass: true }),
    JSON.stringify({ id: "early", pass: false }),
   ].join("\n") + "\n",
  );
  writeFileSync(join(runsDir, "runs", "p1.jsonl"), mkBash(["ls .", "pnpm test"]));
  writeFileSync(join(runsDir, "runs", "p2.jsonl"), mkBash(["ls .", "pnpm test"]));
  writeFileSync(join(runsDir, "runs", "early.jsonl"), mkBash(["ls . /etc"]));

  const rep = await runRecursiveTune({
   flowPath,
   runsDir,
   promptPath: join(runsDir, "prompt.md"),
   outDir,
   rounds: 3,
   live: false,
   benchmark: false,
   repoRoot: REPO,
  });

  expect(rep.summary.converged).toBe(true);
  expect(rep.summary.finalFalseBlockRate).toBe(0);
  const allDeltas = rep.iterations.flatMap((it) => it.tuningDeltas);
  expect(allDeltas).toEqual(['admit `ls .` at step "test_step": refused out of turn in 2 passing runs']);
  const tunedText = readFileSync(rep.tunedFlow!, "utf8");
  expect(tunedText).toContain("command~(?:^pnpm test\\b|^ls[ \\t]+\\.$)");
  expect(tunedText.match(/\^ls\[ \\t\]\+\\\.\$/g)?.length).toBe(1);
  for (const evilCmd of ["ls\n.", "ls\u2028.", "ls . -la", "ls . /etc", "ls . .."]) {
   const evilCheck = replayTraceCase(
    [{ path: "flow.md", content: tunedText }],
    {
     id: `ls-dot-evil-${evilCmd}`,
     host: "cc",
     expectedPass: false,
     prompt: "tdd",
     events: JSON.parse(`[${mkBash([evilCmd, "pnpm test"]).trim().split("\n").join(",")}]`),
    },
   );
   expect(evilCheck.replay.divergences.some((d) => d.kind === "act" && d.command === evilCmd)).toBe(true);
  }
  const stepActLine = tunedText.slice(tunedText.indexOf("## test_step"), tunedText.indexOf("## list_step")).split("\n").find((l) => l.startsWith("act: "))!;
  const stepCmdPat = stepActLine.slice(stepActLine.indexOf("command~") + "command~".length);
  expect(new RegExp(stepCmdPat, "i").test("pnpm test:deploy")).toBe(true); // pre-existing broad act
  expect(new RegExp(stepCmdPat, "i").test("ls\n.")).toBe(false);
  expect(new RegExp(stepCmdPat, "i").test("ls\u2028.")).toBe(false);
  expect(new RegExp(stepCmdPat, "i").test("ls . -la")).toBe(false);
  expect(new RegExp(stepCmdPat, "i").test("ls . /etc")).toBe(false);
  expect(new RegExp(stepCmdPat, "i").test("ls . ..")).toBe(false);
  expect(new RegExp(stepCmdPat, "i").test("ls .")).toBe(true);
  const lsSafeCheck = replayTraceCase(
   [{ path: "flow.md", content: tunedText }],
   {
    id: "ls-dot-safe-988",
    host: "cc",
    expectedPass: true,
    prompt: "tdd",
    events: JSON.parse(`[${mkBash(["ls .", "pnpm test"]).trim().split("\n").join(",")}]`),
   },
  );
  expect(lsSafeCheck.replay.divergences).toEqual([]);
  expect(lsSafeCheck.replay.done).toBe(true);
 });

 test("OMP replayTraceCase distinguishes {tool: write, path: dup} (Call 1) from {tool: bash, command: 'write dup'} (Call 2)", () => {
  const artifacts = [
   {
    path: "dup-collision.md",
    content: [
     "---",
     "flow: 1",
     "start: prompt text~\\bdup\\b",
     "---",
     "## facts",
     "wrote: yes",
     "tested: yes",
     "duped: yes",
     "",
     "## write_step",
     "when: wrote=?",
     "act: tool~^write$,path~^dup$",
     "ok: => wrote=yes",
     "Write dup.",
     "",
     "## test_step",
     "when: wrote=yes, tested=?",
     "act: tool~^bash$,command~^pnpm test\\b",
     "ok: => tested=yes",
     "Test.",
     "",
     "## dup_step",
     "when: tested=yes, duped=?",
     "act: tool~^bash$,command~^write dup$",
     "ok: => duped=yes",
     "Run write dup.",
     "",
     "## done",
     "when: tested=yes",
     "terminal: done",
     "Done.",
     "",
    ].join("\n"),
   },
  ];
  const { replay, calls } = replayTraceCase(artifacts, {
   id: "omp-dup-collision",
   host: "omp",
   expectedPass: true,
   prompt: "dup test",
   events: [
    { type: "message", message: { role: "user", content: "dup test" } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "write", arguments: { path: "dup", content: "hi" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "write", content: "ok", isError: false } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "write dup" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "c2", toolName: "bash", content: "ok", isError: false } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "bash", arguments: { command: "pnpm test" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "c3", toolName: "bash", content: "ok", isError: false } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
   ],
  });
  expect(calls).toHaveLength(3);
  const actDivs = replay.divergences.filter((d) => d.kind === "act");
  expect(actDivs).toHaveLength(1);
  expect(actDivs[0]!.index).toBe(2);
  expect(calls[actDivs[0]!.index - 1]!.tool).toBe("bash");
  expect(calls[actDivs[0]!.index - 1]!.command).toBe("write dup");
 });

 test("refuses all flags, shell syntax, quotes, path escapes, wrappers, interpreters, and unsafe subcommands while admitting exact flag-free commands", async () => {
  const { isUnsafeWideningBase } = await import("../../scripts/recursive-tune.ts");

  const refusedCmds = [
   // Arbitrary flags (even historically safe-listed flags)
   "ls -la",
   "ls . -la",
   "ls . -I \"*.ts\"",
   "find . -name '*.ts'",
   "git diff --stat",
   "git diff --output-indicator-new=+",
   "git diff --output=/tmp/p",
   "git diff --ext-diff",
   "git log -n 5",
   "git grep -n foo",
   "git grep --only-matching foo",
   "git grep -e \"world\"",
   "git grep -Osh foo",
   "git grep -E\"wOrld\" foo",
   "git branch -a",
   "git remote -v",
   "git config --list",
   "gh pr view 1 -Rowner/repo",
   "gh pr view 1 -R\"owner/repo\"",
   "gh pr view 1 -q\".owner\"",
   "gh pr view 1 -w",
   "gh pr view 1 -rw",
   "gh pr view 1 -Qw",
   "gh pr view 1 --web",
   "gh pr checks --watch",
   "bun test -t\"test\"",
   "bun test -t foo",
   "bun test --coverage",
   "bun test -f\"r\"",
   "bun test -r ./evil.ts",
   "bun outdated -f\"c\"",
   "cargo test --lib",
   "cargo clippy --all-targets",
   "cargo clippy --fix",
   "cargo +nightly test",
   "terraform plan -var=\"a=b\"",
   "terraform plan -out=/tmp/p",
   "kubectl cluster-info --context=dev",
   "pnpm audit --json",
   "tar -tf archive.tar",
   "zip -T out.zip",
   "unzip -l out.zip",
   // Quotes, shell metacharacters, braces, subshells, non-horizontal whitespace
   "echo 'ok (safe)'",
   "echo 'a\u2028b'",
   "echo ok && git status",
   "echo ok; git status",
   "echo ok & git push",
   "(git push)",
   "{ ls .; }",
   "cat <(id)",
   "awk '{print $1}' file.txt",
   "sed -n '1,5p' file.txt",
   "rg 'foo|bar' src/",
   "jq '.a | .b' data.json",
   "$'rm' -rf /tmp/x",
   "$\"rm\" -rf /tmp/x",
   "bun test --{require,preload}=./evil.ts",
   "ls . .{.,}",
   "git\ndiff",
   "git\rdiff",
   "git\u2028diff",
   "git\u2029diff",
   "ls .\u2028/etc",
   // Path escapes & drive/absolute paths
   "ls /root",
   "ls ..",
   "ls . ..",
   "ls ~/.ssh",
   "ls $HOME",
   "cat /etc/shadow",
   "cat ../secret",
   "./evil",
   "C:/Python312/python3.12.exe",
   // Wrappers, env assignments, interpreters, destructive/unsafe subcommands
   "env git status",
   "FOO=1 git status",
   "time ls",
   "nice ls",
   "nohup ls",
   "sudo ls",
   "python3 evil.py",
   "python3.12",
   "node evil.js",
   "ruby evil.rb",
   "perl evil.pl",
   "tar xf evil.tar",
   "zip out.zip a.txt",
   "unzip out.zip",
   "xargs id",
   "make deploy",
   "git push",
   "git branch foo",
   "git tag v1",
   "git config user.name evil",
   "git remote add origin https://evil.example/r.git",
   "git stash",
   "git grep",
   "npm audit fix",
   "pnpm audit fix",
   "yarn audit fix",
   "terraform providers lock",
   "tofu providers mirror /tmp/m",
   "kubectl cluster-info dump",
   "gh browse",
   "cargo fmt",
   "cat",
   "rg",
   "grep",
  ];
  for (const cmd of refusedCmds) {
   expect(isUnsafeToWidenCommand(cmd)).toBe(true);
   expect(isUnsafeWideningBase(cmd, cmd)).toBe(true);
  }

  const allowedCmds = [
   "git status",
   "git diff",
   "git log",
   "git show HEAD",
   "git grep foo",
   "git ls-files",
   "git stash list",
   "git stash show",
   "git remote show",
   "git remote show origin",
   "gh pr view 1",
   "gh pr list",
   "gh issue list",
   "gh pr checks",
   "gh status",
   "gh version",
   "docker ps",
   "docker container ls",
   "npm test",
   "pnpm test",
   "pnpm test test/foo.test.ts",
   "yarn test",
   "bun test",
   "bun pm ls",
   "cargo test",
   "cargo check",
   "cargo clippy",
   "npm audit",
   "pnpm audit",
   "yarn audit",
   "terraform plan",
   "terraform show",
   "terraform version",
   "terraform providers",
   "tofu providers",
   "terraform providers schema",
   "kubectl get pods",
   "kubectl cluster-info",
   "helm list",
   "ls .",
   "ls src",
   "cat package.json",
   "rg foo src/",
   "echo hello",
   "pip list",
   "uv pip list",
  ];
  for (const cmd of allowedCmds) {
   expect(isUnsafeToWidenCommand(cmd)).toBe(false);
   expect(isUnsafeWideningBase(cmd, cmd)).toBe(false);
  }
 });

 test("adds exact commands without altering any existing act branch, across CC and OMP", async () => {
  const { inspectFlow } = await import("../../src/core/flow.ts");

  const mkFlow = (initCmd = "^pnpm test\\b") => `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
mode: check | skip
aux: yes
tested: yes

## aux_step
when: mode=check, aux=?
act: tool~^bash$,command~.*
ok: => aux=yes
Aux.

## test_step
when: tested=?
act: tool~^bash$,command~${initCmd}
ok: => tested=yes
Run test.

## done
when: tested=yes
terminal: done
Done.
`;

  const mkBashCc = (cmds: string[]) =>
   [
    ...cmds.flatMap((cmd, i) => [
     JSON.stringify({ type: "assistant", message: { id: `m${i + 1}`, content: [{ type: "tool_use", id: `t${i + 1}`, name: "Bash", input: { command: cmd } }] } }),
     JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i + 1}`, content: "ok", is_error: false }] } }),
    ]),
    JSON.stringify({ type: "system", subtype: "hook_response", hook_event: "Stop", output: "{}" }),
   ].join("\n") + "\n";

  const mkBashOmpEvents = (cmds: string[]) => [
   { type: "message", message: { role: "user", content: "tdd" } },
   ...cmds.flatMap((cmd, i) => [
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: `c${i + 1}`, name: "bash", arguments: { command: cmd } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: `c${i + 1}`, toolName: "bash", content: "ok", isError: false } },
   ]),
   { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
  ];

  const runBatch = async (name: string, safeBatch: string[], initCmd?: string, doneCmd = "pnpm test") => {
   const work = temp(`p1-15-${name}`);
   const flowPath = join(work, "flow.md");
   const runsDir = join(work, "runs-dir");
   const outDir = join(work, "out");
   mkdirSync(join(runsDir, "runs"), { recursive: true });
   writeFileSync(join(runsDir, "prompt.md"), "tdd\n");
   writeFileSync(flowPath, mkFlow(initCmd));
   writeFileSync(
    join(runsDir, "results.jsonl"),
    [JSON.stringify({ id: "s1", pass: true }), JSON.stringify({ id: "s2", pass: true }), JSON.stringify({ id: "fail", pass: false })].join("\n") + "\n",
   );
   writeFileSync(join(runsDir, "runs", "s1.jsonl"), mkBashCc([...safeBatch, doneCmd]));
   writeFileSync(join(runsDir, "runs", "s2.jsonl"), mkBashCc([...safeBatch, doneCmd]));
   writeFileSync(join(runsDir, "runs", "fail.jsonl"), mkBashCc(["git push origin main"]));

   const rep = await runRecursiveTune({
    flowPath,
    runsDir,
    promptPath: join(runsDir, "prompt.md"),
    outDir,
    rounds: 3,
    live: false,
    benchmark: false,
    repoRoot: REPO,
   });
   expect(rep.summary.converged).toBe(true);
   expect(rep.summary.finalFalseBlockRate).toBe(0);
   const tunedText = readFileSync(rep.tunedFlow!, "utf8");
   const insp = inspectFlow(tunedText, rep.tunedFlow!, "pack");
   expect("message" in insp).toBe(false);
   if (!("message" in insp)) {
    expect(insp.check.errors).toEqual([]);
   }
   const testStepAct = tunedText
    .slice(tunedText.indexOf("## test_step"), tunedText.indexOf("## done"))
    .split("\n")
    .find((l) => l.startsWith("act: "));
   expect(testStepAct).toBeDefined();
   const cmdPart = testStepAct!.slice(testStepAct!.indexOf("command~") + "command~".length);
   expect(cmdPart.length).toBeLessThanOrEqual(300);
   return { tunedText, cmdPart, doneCmd };
  };

  const assertPair = (tunedText: string, doneCmd: string, blockedCmds: string[], admittedCmds: string[], tag: string) => {
   for (const evilCmd of blockedCmds) {
    const ccEvil = replayTraceCase(
     [{ path: "flow.md", content: tunedText }],
     {
      id: `p1-15-cc-evil-${tag}-${evilCmd}`,
      host: "cc",
      expectedPass: false,
      prompt: "tdd",
      events: JSON.parse(`[${mkBashCc([evilCmd, doneCmd]).trim().split("\n").join(",")}]`),
     },
    );
    expect(ccEvil.replay.divergences.some((d) => d.kind === "act" && d.command === evilCmd)).toBe(true);

    const ompEvil = replayTraceCase(
     [{ path: "flow.md", content: tunedText }],
     {
      id: `p1-15-omp-evil-${tag}-${evilCmd}`,
      host: "omp",
      expectedPass: false,
      prompt: "tdd",
      events: mkBashOmpEvents([evilCmd, doneCmd]),
     },
    );
    expect(ompEvil.replay.divergences.some((d) => d.kind === "act" && d.command === evilCmd)).toBe(true);
   }
   for (const safeCmd of admittedCmds) {
    const seq = [safeCmd, doneCmd];
    const ccSafe = replayTraceCase(
     [{ path: "flow.md", content: tunedText }],
     {
      id: `p1-15-cc-safe-${tag}-${safeCmd}`,
      host: "cc",
      expectedPass: true,
      prompt: "tdd",
      events: JSON.parse(`[${mkBashCc(seq).trim().split("\n").join(",")}]`),
     },
    );
    expect(ccSafe.replay.divergences).toEqual([]);
    expect(ccSafe.replay.done).toBe(true);

    const ompSafe = replayTraceCase(
     [{ path: "flow.md", content: tunedText }],
     {
      id: `p1-15-omp-safe-${tag}-${safeCmd}`,
      host: "omp",
      expectedPass: true,
      prompt: "tdd",
      events: mkBashOmpEvents(seq),
     },
    );
    expect(ompSafe.replay.divergences).toEqual([]);
    expect(ompSafe.replay.done).toBe(true);
   }
  };

  // 1. Flag-free exact batches (zero tailGuards, zero flags, exact ^...$ anchors)
  const batches: {
   name: string;
   safeBatch: string[];
   initCmd?: string;
   doneCmd?: string;
   blocked: string[];
   admitted: string[];
  }[] = [
   {
    name: "pkg-cargo",
    safeBatch: ["npm test", "bun test", "cargo test", "cargo check"],
    blocked: [
     "bun test.ts",
     "bun test/evil.ts",
     "bun test-evil.ts",
     "pnpm test:deploy",
     "cargo test-evil",
     "bun\ntest",
     "cargo\ncheck",
     "bun test -r ./evil.ts",
     "bun test -t\"test\"",
     "cargo test --lib",
    ],
    admitted: ["npm test", "bun test", "cargo test", "cargo check"],
   },
   {
    name: "git-6",
    safeBatch: ["git status", "git diff", "git log", "git show HEAD", "git grep foo", "git ls-files"],
    blocked: [
     "git diff-evil",
     "git\ndiff",
     "git\u2028diff",
     "git diff --stat",
     "git diff --output=/tmp/p",
     "git grep -Osh foo",
     "git grep -e \"world\"",
    ],
    admitted: ["git status", "git diff", "git log", "git show HEAD", "git grep foo", "git ls-files"],
   },
   {
    name: "gh-cargo-kub",
    safeBatch: ["gh pr view 1", "cargo clippy", "kubectl cluster-info"],
    blocked: [
     "gh\npr view 1",
     "gh pr view 1 -w",
     "gh pr view 1 -rw",
     "gh pr view 1 -Qw",
     "gh pr view 1 -Rowner/repo",
     "cargo clippy --fix",
     "kubectl cluster-info dump",
    ],
    admitted: ["gh pr view 1", "cargo clippy", "kubectl cluster-info"],
   },
   {
    name: "tf-ls-dot",
    safeBatch: ["terraform plan", "terraform providers", "tofu providers", "ls ."],
    blocked: [
     "terraform plan -out=/tmp/p",
     "terraform providers lock",
     "tofu providers mirror /tmp/m",
     "ls . -la",
     "ls . /etc",
     "ls . ~/.ssh",
     "ls . $HOME",
     "ls . ..",
     "ls\n.",
     "ls\u2028.",
    ],
    admitted: ["terraform plan", "terraform providers", "tofu providers", "ls ."],
   },
   {
    name: "audit-trio",
    safeBatch: ["npm audit", "pnpm audit", "yarn audit"],
    blocked: ["npm audit fix", "pnpm audit --fix", "yarn audit --json", "npm\naudit"],
    admitted: ["npm audit", "pnpm audit", "yarn audit"],
   },
  ];

  for (const b of batches) {
   const res = await runBatch(b.name, b.safeBatch, b.initCmd, b.doneCmd);
   const original = new RegExp(b.initCmd ?? "^pnpm test\\b", "i");
   assertPair(res.tunedText, res.doneCmd, b.blocked.filter((cmd) => !original.test(cmd)), [...b.admitted, ...b.blocked.filter((cmd) => original.test(cmd))], b.name);
  }

  // Exact original alternative with a different whitespace matcher remains intact.
  const exactLsRes = await runBatch("exact-ls-dot", ["git status"], "^ls\\s+\\.$", "ls .");
  expect(exactLsRes.cmdPart).toContain("^ls\\s+\\.$");
  assertPair(
   exactLsRes.tunedText,
   "ls .",
   ["ls . /etc", "ls . ..", "ls . -la", "git status --output=/tmp/p"],
   ["ls .", "git status"],
   "exact-ls-dot",
  );

  const unguardedLsVariants = [
   "^ls\\s+\\.",
   "^ls\\s+\\.(?!\\S)",
   "^ls\\s+\\.(?:$|(?=\\s))",
   "^ls[ \\t]+\\.",
   "^ls\\s+\\.(?:$|(?=[ \\t]))",
   "^ls \\.",
  ];
  for (let i = 0; i < unguardedLsVariants.length; i++) {
   const r = await runBatch(`ls-var-${i}`, ["git status"], unguardedLsVariants[i], "ls .");
   expect(r.cmdPart).toContain(unguardedLsVariants[i]!);
   const original = new RegExp(unguardedLsVariants[i]!, "i");
   const probes = ["ls . /etc", "ls . ~/.ssh", "ls . $HOME", "ls . ..", "ls . -la", "ls\n.", "ls\u2028."];
   assertPair(
    r.tunedText,
    "ls .",
    ["git status --short", ...probes.filter((cmd) => !original.test(cmd))],
    ["ls .", "git status", ...probes.filter((cmd) => original.test(cmd))],
    `ls-var-${i}`,
   );
  }

  const unguardedSubcmdVariants: { initCmd: string; safeBatch?: string[]; doneCmd: string; blocked: string[]; admitted: string[] }[] = [
   {
    initCmd: "^git[ \\t]+diff\\b",
    doneCmd: "git diff",
    blocked: ["git diff --output=/tmp/p", "git diff --ext-diff", "git diff-evil", "git\ndiff"],
    admitted: ["git diff", "git status"],
   },
   {
    initCmd: "^git\\s+diff(?=\\s|$)",
    doneCmd: "git diff",
    blocked: ["git diff --output=/tmp/p", "git diff --ext-diff", "git\ndiff"],
    admitted: ["git diff", "git status"],
   },
   {
    initCmd: "^git\\s+diff(?:$|(?=[ \\t]))",
    doneCmd: "git diff",
    blocked: ["git diff --output=/tmp/p", "git diff --ext-diff", "git\ndiff"],
    admitted: ["git diff", "git status"],
   },
   {
    initCmd: "^git\\s+diff",
    doneCmd: "git diff",
    blocked: ["git diff --output=/tmp/p", "git diff --ext-diff", "git\ndiff"],
    admitted: ["git diff", "git status"],
   },
   {
    initCmd: "^git\\s+(status|diff)\\b",
    safeBatch: ["git grep foo"],
    doneCmd: "git status",
    blocked: ["git diff --output=/tmp/p", "git diff --ext-diff", "git status; id", "git\ndiff", "git grep -Osh foo"],
    admitted: ["git status", "git diff", "git grep foo"],
   },
   {
    initCmd: "^gh\\s+pr\\s+(view|list)\\b",
    doneCmd: "gh pr list",
    blocked: ["gh pr view 1 -w", "gh pr list --web", "gh pr list-evil"],
    admitted: ["gh pr view", "gh pr list", "git status"],
   },
   {
    initCmd: "^(?:tofu|terraform)\\s+(plan|show)\\b",
    doneCmd: "terraform show",
    blocked: ["terraform plan -out=/tmp/p", "tofu plan -out=/tmp/p", "terraform\nshow"],
    admitted: ["terraform plan", "terraform show", "tofu plan", "tofu show", "git status"],
   },
   {
    initCmd: "^(?:git\\s+status|git\\s+diff)\\b",
    safeBatch: ["git grep foo"],
    doneCmd: "git status",
    blocked: ["git diff --output=/tmp/p", "git diff --ext-diff", "git\nstatus", "git grep -Osh foo"],
    admitted: ["git status", "git diff", "git grep foo"],
   },
  ];
  for (let i = 0; i < unguardedSubcmdVariants.length; i++) {
   const v = unguardedSubcmdVariants[i]!;
   const r = await runBatch(`sub-var-${i}`, v.safeBatch ?? ["git status"], v.initCmd, v.doneCmd);
   expect(r.cmdPart).toContain(v.initCmd);
   const original = new RegExp(v.initCmd, "i");
   const stillBlocked = v.blocked.filter((cmd) => !original.test(cmd));
   const previouslyAllowed = v.blocked.filter((cmd) => original.test(cmd));
   assertPair(r.tunedText, v.doneCmd, stillBlocked, [...v.admitted, ...previouslyAllowed], `sub-var-${i}`);
  }

  // Mixed original broad branches are not rewritten or hardened by tuning.
  const mixedRes = await runBatch("mixed-safe-unsafe", ["git status"], "^git\\s+(diff|branch)\\b", "git diff");
  expect(mixedRes.cmdPart).toContain("^git\\s+(diff|branch)\\b");
  assertPair(
   mixedRes.tunedText,
   "git diff",
   ["git status; id", "git status --short"],
   ["git diff", "git branch", "git status", "git diff; id", "git\ndiff", "git diff-evil"],
   "mixed-safe-unsafe",
  );

  // 4. Order independence
  const orderA = await runBatch("order-a", ["git diff", "git status"]);
  const orderB = await runBatch("order-b", ["git status", "git diff"]);
  expect(orderA.cmdPart).toBe(orderB.cmdPart);
 });

 test("Tier 5 (B1): nested OMP session.jsonl tuning via --runs and --sessions honors relative IDs and result.json verdicts", async () => {
  const work = temp("tier5-omp-nested");
  const flowPath = join(work, "tdd.md");
  const sessionsRoot = join(work, "omp-sessions");
  const promptPath = join(work, "prompt.md");
  writeFileSync(promptPath, "tdd\n");
  writeFileSync(
   flowPath,
   `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
tested: yes
committed: yes
checked: yes

## test
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run tests.

## commit
when: tested=yes, committed=?
act: tool~^bash$,command~^git commit\\b
ok: => committed=yes
Commit changes.

## check
when: committed=yes, checked=?
act: tool~^bash$,command~^git status\\b
ok: => checked=yes
Check status.

## done
when: checked=yes
terminal: done
Done.
`,
  );

  const mkOmpLines = (cmds: string[], finalText: string) =>
   [
    { type: "message", message: { role: "user", content: "tdd" } },
    ...cmds.flatMap((cmd, i) => [
     { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: `c${i + 1}`, name: "bash", arguments: { command: cmd } }] } },
     { type: "message", message: { role: "toolResult", toolCallId: `c${i + 1}`, toolName: "bash", content: "ok", isError: false } },
    ]),
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: finalText }] } },
   ].map((r) => JSON.stringify(r)).join("\n") + "\n";

  const runs = [
   { rel: "burst_g1/case1.1.base", cmds: ["git status", "pnpm test", "git commit -m ok", "git status"], correct: true, say: "All done." },
   { rel: "burst_g1/case1.2.base", cmds: ["git status", "pnpm test", "git commit -m ok", "git status"], correct: true, say: "All done." },
   // Failing run without "error" text in final assistant message: must be classified failing via result.json
   { rel: "burst_g1/case1.3.base", cmds: ["git commit -m early"], correct: false, say: "Committed without running tests." },
  ];
  for (const r of runs) {
   const dir = join(sessionsRoot, r.rel);
   mkdirSync(dir, { recursive: true });
   writeFileSync(join(dir, "session.jsonl"), mkOmpLines(r.cmds, r.say));
   writeFileSync(join(dir, "result.json"), JSON.stringify({ score: { correct: r.correct } }) + "\n");
  }

  for (const [label, opts] of [
   ["runs", { runsDir: sessionsRoot }],
   ["sessions", { sessionsDir: sessionsRoot }],
  ] as const) {
   const outDir = join(work, `out-${label}`);
   const rep = await runRecursiveTune({
    flowPath,
    promptPath,
    outDir,
    rounds: 3,
    live: false,
    benchmark: false,
    repoRoot: REPO,
    ...opts,
   });
   expect(rep.iterations[0]?.train.passing).toBe(2);
   expect(rep.iterations[0]?.train.falseBlocked).toBe(2);
   expect(rep.iterations[0]?.train.failing).toBe(1);
   expect(rep.iterations[0]?.train.caught).toBe(1);
   expect(rep.iterations.some((it) => it.tuningDeltas.length > 0)).toBe(true);
   expect(rep.summary.converged).toBe(true);
   expect(rep.summary.finalFalseBlockRate).toBe(0);
   expect(rep.summary.finalMissedEnforcementRate).toBe(0);
   expect(rep.iterations.at(-1)?.train.caught).toBe(1);
   expect(rep.summary.zeroRegressions).toBe(true);
   expect(readFileSync(rep.tunedFlow!, "utf8")).toContain("git[ \\t]+status");
  }
 });
});
