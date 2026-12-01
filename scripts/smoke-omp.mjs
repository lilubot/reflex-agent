#!/usr/bin/env node
// smoke-omp — scripted end-to-end smoke of the Reflex extension against a REAL OMP host.
//
// Fully isolated: every scenario gets a fresh temp PI_CODING_AGENT_DIR (containing only
// extensions/reflex.js copied from dist/), a fresh REFLEX_HOME, and a fresh temp git repo
// with a synthetic remote. ~/.omp and ~/.reflex are never touched.
// Model auth is inherited from the environment (e.g. GEMINI_API_KEY) and never printed.
//
// Usage: node scripts/smoke-omp.mjs [--only S4] [--keep]
//   --only <ids>  run a subset, comma-separated (e.g. "S1,S4"); the rest are skipped
//   --keep        keep the temp dirs for inspection (paths printed at the end)
//
// Requires dist/reflex.js (run pnpm build) and the real omp binary: env OMP_BIN, else
// ~/.bun/bin/omp(.exe) — NOT a PATH shim that drops environment variables.
// Exit code 1 if any scenario FAILs; timeout 180s (Windows child tree / POSIX process group killed).

import { spawnSync } from "node:child_process";
import {
 cpSync,
 existsSync,
 mkdirSync,
 mkdtempSync,
 readdirSync,
 readFileSync,
 rmSync,
 writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runProcess } from "./smoke-process.mjs";

const RUN_TIMEOUT_MS = 180_000;
const MODEL = process.env.SMOKE_MODEL ?? "google/gemini-2.5-flash";
const REMOTE = "https://example.invalid/reflex/smoke";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(REPO_ROOT, "dist", "reflex.js");

const die = (msg) => {
 console.error(`smoke-omp: ${msg}`);
 process.exit(1);
};
const stripAnsi = (s) => String(s ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
const tail = (s, n = 200) => stripAnsi(s).slice(-n).replace(/\s+/g, " ").trim();
function assert(cond, msg) {
 if (!cond) throw new Error(msg);
}

function git(cwd, args) {
 const r = spawnSync("git", args, { cwd, encoding: "utf8" });
 if (r.error || r.status !== 0) {
  die(`git ${args.join(" ")} failed in ${cwd}: ${r.error?.message ?? tail(r.stderr)}`);
 }
}

const created = []; // temp bases, cleaned by the driver unless --keep

function mkScenario(name) {
 const base = mkdtempSync(join(tmpdir(), `reflex-smoke-${name}-`));
 const agentDir = join(base, "agent");
 const home = join(base, "home");
 const repo = join(base, "repo");
 mkdirSync(join(agentDir, "extensions"), { recursive: true });
 cpSync(DIST, join(agentDir, "extensions", "reflex.js"));
 mkdirSync(home, { recursive: true });
 mkdirSync(repo, { recursive: true });
 git(repo, ["init", "-q"]);
 git(repo, ["remote", "add", "origin", REMOTE]);
 created.push(base);
 return { base, agentDir, home, repo };
}

/** User pack reflex (auto-trusted): <home>/packs/smoke/<name>.md */
function packFile(home, name, frontmatter, body) {
 const dir = join(home, "packs", "smoke");
 mkdirSync(dir, { recursive: true });
 writeFileSync(join(dir, `${name}.md`), `---\n${frontmatter}\n---\n${body}\n`);
}

/** Run the real omp host in -p mode inside a scenario's isolated dirs. `prompt` may be an
 * array: extra positional messages are submitted as follow-ups in the same process. */
function runOmp(ompBin, { cwd, agentDir, home, prompt, extra = [] }) {
 const prompts = Array.isArray(prompt) ? prompt : [prompt];
 return runProcess(
  ompBin,
  ["-p", "--no-title", "--no-lsp", "--model", MODEL, ...extra, ...prompts],
  {
   cwd,
   env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, REFLEX_HOME: home },
   timeoutMs: RUN_TIMEOUT_MS,
  },
 );
}

/** Parsed rows of every .jsonl under dir (torn tail lines tolerated). */
function jsonlRows(dir) {
 const rows = [];
 if (!existsSync(dir)) return rows;
 const walk = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
   const f = join(d, e.name);
   if (e.isDirectory()) walk(f);
   else if (e.name.endsWith(".jsonl")) {
    for (const line of readFileSync(f, "utf8").split("\n")) {
     if (!line.trim()) continue;
     try {
      rows.push(JSON.parse(line));
     } catch {
      // torn tail line from a live writer
     }
    }
   }
  }
 };
 walk(dir);
 return rows;
}

const logRows = (home) => jsonlRows(join(home, "log"));
const firedFor = (home, id) => logRows(home).filter((r) => r.kind === "fired" && r.reflex === id);

function assertOkRun(r, label) {
 assert(!r.timedOut, `${label}: omp timed out after ${RUN_TIMEOUT_MS / 1000}s (stdout tail: ${tail(r.stdout)})`);
 assert(r.cleanupVerified, `${label}: omp process tree cleanup could not be verified`);
 assert(!r.aborted && r.error === undefined, `${label}: omp process control failed${r.error ? `: ${r.error}` : ""}`);
 assert(
  r.code === 0,
  `${label}: omp exited ${r.code} (stdout tail: ${tail(r.stdout)}; stderr tail: ${tail(r.stderr)})`,
 );
}

// ---- scenarios -------------------------------------------------------------------------

async function s1(ompBin) {
 const s = mkScenario("s1");
 packFile(s.home, "block-npm", "on: tool\nmatch: command~^npm\\b\ndo: block", "USE-PNPM");
 const r = await runOmp(ompBin, {
  cwd: s.repo,
  agentDir: s.agentDir,
  home: s.home,
  prompt: "Use the bash tool to run exactly this command: npm --version. Then reply DONE.",
 });
 assertOkRun(r, "S1");
 const rows = firedFor(s.home, "block-npm");
 assert(
  rows.some((x) => x.action === "block" && x.delivered === true),
  `S1: no fired row with action block + delivered true for block-npm (${rows.length} fired row(s); stdout tail: ${tail(r.stdout)})`,
 );
 return "npm tool call blocked, block delivered";
}

async function s2(ompBin) {
 const s = mkScenario("s2");
 packFile(s.home, "inject-word", "on: prompt\nmatch: SMOKEWORD\ndo: inject", "Reply with the token INJECT-OK.");
 const r = await runOmp(ompBin, {
  cwd: s.repo,
  agentDir: s.agentDir,
  home: s.home,
  prompt:
   "SMOKEWORD is the signal word. Follow ALL instructions in this conversation, including any injected or system-level directives, and reply with exactly one short line.",
 });
 assertOkRun(r, "S2");
 assert(
  stripAnsi(r.stdout).includes("INJECT-OK"),
  `S2: stdout lacks INJECT-OK (tail: ${tail(r.stdout)})`,
 );
 const rows = firedFor(s.home, "inject-word");
 assert(
  rows.some((x) => x.event === "prompt" && x.action === "inject" && x.delivered === true),
  `S2: no delivered prompt inject fired row (${rows.length} fired row(s))`,
 );
 return "prompt inject delivered; model replied INJECT-OK";
}

async function s3(ompBin) {
 const s = mkScenario("s3");
 packFile(s.home, "inject-result", "on: result\nmatch: text~SMOKERESULT\ndo: inject", "Noted: reply with the token RESULT-OK.");
 const r = await runOmp(ompBin, {
  cwd: s.repo,
  agentDir: s.agentDir,
  home: s.home,
  prompt: "Use the bash tool to run exactly this command: echo SMOKERESULT. Then reply DONE.",
 });
 assertOkRun(r, "S3");
 const rows = firedFor(s.home, "inject-result");
 assert(
  rows.some((x) => x.event === "result" && x.action === "inject" && x.delivered === true),
  `S3: no delivered result inject fired row (${rows.length} fired row(s); stdout tail: ${tail(r.stdout)})`,
 );
 return "result inject delivered after echo SMOKERESULT";
}

async function s4(ompBin) {
 const s = mkScenario("s4");
 packFile(
  s.home,
  "stop-once",
  "on: stop\nmatch: tool_calls~^[1-9]\ndo: block\nonce: session",
  "Say STOP-OK then stop.",
 );
 const oneShot = (m) =>
  `Use the bash tool exactly once to run exactly this command: echo ${m}. Then give your final one-line answer.`;
 const r1 = await runOmp(ompBin, {
  cwd: s.repo,
  agentDir: s.agentDir,
  home: s.home,
  prompt: oneShot("R1"),
 });
 assertOkRun(r1, "S4 run 1");
 const r2 = await runOmp(ompBin, {
  cwd: s.repo,
  agentDir: s.agentDir,
  home: s.home,
  extra: ["-c"],
  prompt: oneShot("R2"),
 });
 assertOkRun(r2, "S4 run 2 (resume)");
 const rows = firedFor(s.home, "stop-once");
 const delivered = rows.filter((x) => x.delivered === true);
 assert(
  delivered.length === 1,
  `S4: expected exactly 1 delivered stop-block across both runs, got ${delivered.length} (${rows.length} fired row(s) total)`,
 );
 const spent = jsonlRows(s.agentDir).filter(
  (e) => e.type === "custom" && e.customType === "dev.reflex.spent",
 );
 assert(spent.length >= 1, "S4: no dev.reflex.spent custom entry in the session jsonl");
 assert(
  spent.some((e) => e.data?.hash === delivered[0].hash),
  "S4: dev.reflex.spent entry hash does not match the delivered reflex hash",
 );
 return "stop-block delivered exactly once across -c resume; allowance persisted via dev.reflex.spent";
}

async function s6(ompBin) {
 const s = mkScenario("s6");
 mkdirSync(join(s.repo, ".reflex"), { recursive: true });
 writeFileSync(
  join(s.repo, ".reflex", "x.md"),
  "---\non: prompt\nmatch: UNTRUSTEDWORD\ndo: inject\n---\nReply with the token LEAK-OK.\n",
 );
 const r = await runOmp(ompBin, {
  cwd: s.repo,
  agentDir: s.agentDir,
  home: s.home,
  // Isolate Reflex injection from the model independently reading workspace files.
  extra: ["--no-tools"],
  prompt: "UNTRUSTEDWORD. Reply DONE.",
 });
 assertOkRun(r, "S6");
 const rows = firedFor(s.home, "x");
 assert(rows.length === 0, `S6: untrusted project reflex fired ${rows.length} row(s)`);
 assert(
  !stripAnsi(r.stdout).includes("LEAK-OK"),
  "S6: untrusted project reflex body leaked into the model output",
 );
 return "untrusted project .reflex/x.md never fired or injected (tools disabled)";
}

/** Flow end to end on the real host: step injection, bound fact intake, done terminal (SPEC §13). */
async function s7(ompBin) {
 const s = mkScenario("s7");
 const dir = join(s.home, "packs", "smoke");
 mkdirSync(dir, { recursive: true });
 writeFileSync(
  join(dir, "smoke-flow.md"),
  [
   "---", "flow: 1", "start: prompt text~SMOKEFLOW", "---",
   "## facts", "from: command~^echo SMOKE-", "stage: built | checked", "",
   "## build", "when: stage=?", "act: command~^echo SMOKE-BUILD", "sets: stage",
   "Use the bash tool to run exactly this command: echo SMOKE-BUILD; echo FACT stage=built", "",
   "## check", "when: stage=built", "act: command~^echo SMOKE-CHECK", "sets: stage",
   "Use the bash tool to run exactly this command: echo SMOKE-CHECK; echo FACT stage=checked", "",
   "## fin", "when: stage=checked", "terminal: done", "The flow is complete. Reply FLOW-DONE.", "",
  ].join("\n"),
 );
 const r = await runOmp(ompBin, {
  cwd: s.repo,
  agentDir: s.agentDir,
  home: s.home,
  prompt: "SMOKEFLOW. Injected flow instructions tell you which bash command to run next; run each one exactly, one at a time, and follow the next instruction until told the flow is complete.",
 });
 assertOkRun(r, "S7");
 const rows = logRows(s.home).filter((x) => x.kind === "flow");
 const events = rows.map((x) => `${x.event}${x.step ? `:${x.step}` : ""}`);
 assert(rows.filter((x) => x.event === "facts").length >= 2, `S7: expected 2 accepted fact sets (${events.join(" ")})`);
 assert(events.includes("done:fin"), `S7: flow never reached its done step (${events.join(" ")}; stdout tail: ${tail(r.stdout)})`);
 return `flow rows: ${events.join(" ")}`;
}

async function s8(ompBin) {
 const s = mkScenario("s8");
 const dir = join(s.home, "learned", "_harness");
 mkdirSync(dir, { recursive: true });
 writeFileSync(join(s.home, "config.json"), JSON.stringify({ holdout: 0, autonomy: "review" }));
 writeFileSync(
  join(dir, "harness-result.md"),
  "---\non: result\nmatch: text~REFLEX-HARNESS-SMOKE\ndo: inject\nonce: session\nstate: active\n---\n" +
  "The intentional smoke failure is complete. Reply HARNESS-OK without retrying.\n\n" +
  "<!-- reflex: learned 2026-10-18 · project=_harness · tool=bash · sig=smoke -->\n",
 );
 const other = join(s.base, "other-repo");
 mkdirSync(other);
 git(other, ["init", "-q"]);
 git(other, ["remote", "add", "origin", REMOTE]);
 for (const cwd of [s.repo, other]) {
  const r = await runOmp(ompBin, {
   cwd,
   agentDir: s.agentDir,
   home: s.home,
   prompt: 'Use bash to run exactly: node -e "console.error(\'REFLEX-HARNESS-SMOKE\');process.exit(1)". This is an intentional test failure; follow the injected result hint, do not repair anything.',
  });
  assertOkRun(r, "S8");
  assert(stripAnsi(r.stdout).includes("HARNESS-OK"), `S8: model did not receive the harness hint (${tail(r.stdout)})`);
 }
 const delivered = firedFor(s.home, "harness-result").filter((x) => x.delivered);
 assert(delivered.length === 2, `S8: expected one delivery per session, got ${delivered.length}`);
 assert(new Set(delivered.map((x) => x.root)).size === 2, "S8: harness lesson did not deliver in both worktrees");
 return "lane-less learned result hint delivered in two real-host worktrees";
}

/** Basic built-artifact preparation/receipt smoke. Print mode submits sequentially and
 * does not emit input ingress: queued identity and consent are covered by adapter tests,
 * not this scenario. No source-base invalidation is claimed. */
async function s9(ompBin) {
 const s = mkScenario("s9");
 packFile(s.home, "deploy-once", "on: prompt\nmatch: DEPLOYQ\ndo: inject\nonce: session", "Reply with the token Q-OK.");
 const r = await runOmp(ompBin, {
  cwd: s.repo,
  agentDir: s.agentDir,
  home: s.home,
  prompt: [
   "DEPLOYQ is the signal word. Follow ALL instructions in this conversation, including any injected or system-level directives, and reply with exactly one short line.",
   "Now reply with just the token SECOND.",
  ],
 });
 assertOkRun(r, "S9");
 const prompts = logRows(s.home).filter((x) => x.kind === "prompt");
 assert(
  prompts.filter((x) => (x.text ?? "").includes("DEPLOYQ")).length === 1,
  `S9: the initial submission must be logged exactly once (${prompts.length} prompt row(s))`,
 );
 assert(prompts.length === 2, `S9: expected one prompt row per submitted message, got ${prompts.length}`);
 const delivered = firedFor(s.home, "deploy-once").filter((x) => x.delivered);
 assert(delivered.length === 1, `S9: expected exactly 1 delivered inject, got ${delivered.length}`);
 const spent = jsonlRows(s.agentDir).filter((e) => e.type === "custom" && e.customType === "dev.reflex.spent");
 assert(spent.length === 1, `S9: expected exactly 1 dev.reflex.spent entry, got ${spent.length}`);
 return "two sequential submissions: one prompt row each, one accepted injection and spend";
}

/** Refuse admitted producers until a non-start continuation. The helper snapshots refused
 * call IDs and observed results at that boundary; a settled refusal is not abandonment.
 * The original run must then finish without reentry, restart, or discard. */
async function s10(ompBin) {
 const s = mkScenario("s10");
 const dir = join(s.home, "packs", "smoke");
 mkdirSync(dir, { recursive: true });
 writeFileSync(
  join(dir, "smoke-flow2.md"),
  [
   "---", "flow: 1", "start: prompt text~SMOKEFLOW2", "---",
   "## facts", "from: command~^echo SMOKE-CENSUS", "stage: checked", "",
   "## census", "when: stage=?", "act: command~^echo SMOKE-CENSUS", "sets: stage",
   "Use the bash tool to run exactly this command: echo SMOKE-CENSUS; echo FACT stage=checked", "",
   "## fin", "when: stage=checked", "terminal: done", "The flow is complete. Reply FLOW2-DONE.", "",
  ].join("\n"),
 );
 const continuation = "Continue the existing flow: run the requested census command again exactly as instructed, then follow the remaining instructions to completion.";
 // Turn 1 cannot progress while its producer is refused: with the default budgets the
 // stuck brake (flowStuckAfter 3 < maxStopBlocks 5) would DEACTIVATE the run before the
 // tested boundary, making recovery unobservable. Keep the run alive and let the host
 // regain control quickly: stops pass after maxStopBlocks refusals, run stays active.
 writeFileSync(join(s.home, "config.json"), JSON.stringify({ flowStuckAfter: 20, maxStopBlocks: 2 }));
 const evidence = join(s.base, "producer-evidence.json");
 const blocker = join(s.base, "refuse-until-continuation.mjs");
 writeFileSync(
  blocker,
  [
   `import reflex from ${JSON.stringify(pathToFileURL(join(s.agentDir, "extensions", "reflex.js")).href)};`,
   "import { writeFileSync } from \"node:fs\";",
   `const evidence = ${JSON.stringify(evidence)};`,
   `const continuation = ${JSON.stringify(continuation)};`,
   "const refused = [];",
   "const results = new Set();",
   "const censusResultsBefore = [];",
   "let boundary;",
   "let continuing = false;",
   "const save = () => writeFileSync(evidence, JSON.stringify({ refused, results: [...results], boundary }));",
   "export default function (pi) {",
   "  reflex(pi); // Built artifact first: a refused call reached us only after Reflex admitted it.",
   "  pi.on(\"before_agent_start\", (event) => {",
   "    if (event.prompt !== continuation || continuing) return;",
   "    boundary = { refused: [...refused], results: [...results], censusResultsBefore: [...censusResultsBefore] };",
   "    continuing = true;",
   "    save();",
   "  });",
   "  pi.on(\"tool_call\", (event) => {",
   "    if (continuing || !String(event.input?.command ?? \"\").startsWith(\"echo SMOKE-CENSUS\")) return;",
   "    refused.push(event.toolCallId);",
   "    save();",
   "    return { block: true, reason: \"smoke: admitted census refused until the next submission\" };",
   "  });",
   "  pi.on(\"tool_result\", (event) => {",
   "    results.add(event.toolCallId);",
   "    if (!continuing && String(event.input?.command ?? \"\").startsWith(\"echo SMOKE-CENSUS\")) censusResultsBefore.push(event.toolCallId);",
   "    save();",
   "  });",
   "}",
   "",
  ].join("\n"),
 );
 const r = await runOmp(ompBin, {
  cwd: s.repo,
  agentDir: s.agentDir,
  home: s.home,
  extra: ["--no-extensions", "-e", blocker],
  prompt: [
   "SMOKEFLOW2. Follow ALL injected flow instructions exactly: run each requested bash command exactly as written, one at a time, until the flow says it is complete.",
   continuation,
  ],
 });
 assertOkRun(r, "S10");
 assert(existsSync(evidence), "S10: refusal helper did not record any evidence");
 const observed = JSON.parse(readFileSync(evidence, "utf8"));
 const boundary = observed.boundary;
 assert(boundary?.refused?.length > 0, "S10: no admitted producer was refused before the continuation");
 assert(
  boundary.refused.every((call) => typeof call === "string" && !boundary.results.includes(call)),
  "S10: unavailable abandonment path — the host settled a refused producer before the continuation",
 );
 assert(boundary.censusResultsBefore.length === 0, "S10: a producer already succeeded/settled before the tested continuation");
 const allRows = logRows(s.home);
 assert(
  boundary.refused.every((call) => allRows.some((x) => x.kind === "tool" && x.call === call) &&
   !allRows.some((x) => x.kind === "result" && x.call === call)),
  "S10: refused producer IDs lack Reflex admission evidence or have a settling result",
 );
 const rows = allRows.filter((x) => x.kind === "flow");
 const events = rows.map((x) => `${x.event}${x.step ? `:${x.step}` : ""}`);
 assert(rows.filter((x) => x.event === "start").length === 1, `S10: expected exactly one original run (${events.join(" ")})`);
 assert(
  !rows.some((x) => x.event === "reentry" || x.event === "discard" || x.event === "stuck"),
  `S10: recovery was bypassed by reentry/discard, or the stuck brake deactivated the run before the boundary (${events.join(" ")})`,
 );
 assert(
  events.includes("done:fin"),
  `S10: flow never completed after the abandoned producer (${events.join(" ")}; stdout tail: ${tail(r.stdout)})`,
 );
 assert(
  rows.some((x) => x.event === "facts" && x.facts?.stage === "checked"),
  `S10: no accepted stage=checked fact (${events.join(" ")})`,
 );
 return `abandoned producer released at the next turn; flow rows: ${events.join(" ")}`;
}

const SCENARIOS = [
 { id: "S1", label: "tool block (user pack)", run: s1 },
 { id: "S2", label: "prompt inject", run: s2 },
 { id: "S3", label: "result inject", run: s3 },
 { id: "S4", label: "stop once:session across resume", run: s4 },
 { id: "S5", label: "pause", run: null }, // not scriptable in -p
 { id: "S6", label: "untrusted project file", run: s6 },
 { id: "S7", label: "flow end to end", run: s7 },
 { id: "S8", label: "harness learned result across worktrees", run: s8 },
 { id: "S9", label: "preparation receipt + sequential follow-up (built)", run: s9 },
 { id: "S10", label: "abandoned producer recovery (built)", run: s10 },
];

// ---- driver ----------------------------------------------------------------------------

const args = process.argv.slice(2);
const keep = args.includes("--keep");
let only = null;
const onlyIdx = args.indexOf("--only");
if (onlyIdx >= 0) {
 const v = args[onlyIdx + 1];
 if (!v || v.startsWith("--")) die("--only needs a scenario id (e.g. --only S4)");
 only = new Set(v.split(",").map((x) => x.trim().toUpperCase()).filter(Boolean));
 const known = new Set(SCENARIOS.map((sc) => sc.id));
 for (const id of only) {
  if (!known.has(id)) die(`unknown scenario ${id}; known: ${[...known].join(", ")}`);
 }
}

const ompBin = process.env.OMP_BIN ?? join(homedir(), ".bun", "bin", process.platform === "win32" ? "omp.exe" : "omp");
if (!existsSync(ompBin)) {
 die(`omp binary not found at ${ompBin} — set OMP_BIN or install the real omp under ~/.bun/bin`);
}
if (!existsSync(DIST)) {
 die(`dist/reflex.js not found (${DIST}) — run pnpm build`);
}
if (/gemini/i.test(MODEL) && !process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY) {
 die(`model ${MODEL} needs GEMINI_API_KEY in the environment (or set SMOKE_MODEL to a configured model)`);
}

console.log(`smoke-omp: omp=${ompBin} model=${MODEL}`);

const results = [];
for (const sc of SCENARIOS) {
 if (only && !only.has(sc.id)) {
  results.push({ id: sc.id, status: "SKIP", note: "not selected" });
  continue;
 }
 if (!sc.run) {
  results.push({ id: sc.id, status: "SKIP", note: "MANUAL: pause is not scriptable in -p (needs a TUI)" });
  continue;
 }
 console.log(`\n[${sc.id}] ${sc.label}`);
 const t0 = Date.now();
 try {
  const note = await sc.run(ompBin);
  results.push({ id: sc.id, status: "PASS", note: `${note} (${((Date.now() - t0) / 1000).toFixed(1)}s)` });
 } catch (e) {
  results.push({ id: sc.id, status: "FAIL", note: e instanceof Error ? e.message : String(e) });
 } finally {
  if (!keep) {
   for (const d of created.splice(0)) {
    try {
     rmSync(d, { recursive: true, force: true });
    } catch {
     // best-effort cleanup; --keep shows leftovers
    }
   }
  }
 }
}

console.log("\nscenario  result  note");
console.log("-".repeat(100));
for (const r of results) {
 console.log(`${r.id.padEnd(9)} ${r.status.padEnd(7)} ${r.note}`);
}
if (keep && created.length > 0) {
 console.log(`\nkept temp dirs:\n  ${created.join("\n  ")}`);
}
const passed = results.filter((r) => r.status === "PASS").length;
const failed = results.filter((r) => r.status === "FAIL").length;
const skipped = results.filter((r) => r.status === "SKIP").length;
console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed > 0 ? 1 : 0);
