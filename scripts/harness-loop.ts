// bun scripts/harness-loop.ts --home <home> [--dry-run] [--model <model>] [--timeout <seconds>] [--answer-from <file>]
//
// Scheduled harness distill loop (SPEC §10.3, roadmap Phase 3): pooled clusters -> brief -> one
// headless OMP run (the live agent IS the model; the runtime never calls a model API) ->
// distilled() validation against the pooled rows -> shadow import through the same validated
// path scripts/seed-harness.ts uses. Live admission is shadow + holdout + outcome verdicts only;
// the harvest `--admit` time split stays the offline regression check.
//
// - Cluster ids already briefed live in <home>/distill/_harness.state.json and are never re-briefed.
// - Hard bounds: exactly one model run per invocation, a timeout, and the 256 KiB answer cap.
// - The model step is a tool-free text generator: `omp -p --no-tools --no-extensions --no-skills
//   --no-rules` with a fresh empty PI_CODING_AGENT_DIR (removed afterwards) and an environment of
//   OS plumbing plus only the selected provider's variables (`<PROVIDER>_*`, e.g. ZAI_API_KEY for
//   zai/*) and any `--provider-env NAME` (repeatable; e.g. AWS_* for bedrock). The scheduler's other
//   secrets (GitHub, Doppler, ...) never reach it. Set OMP_BIN when `omp` is not on the task's PATH.
// - Because the model has no tools it cannot write the answer file: it replies with the JSON array
//   on stdout and this process (trusted) parses it and writes <home>/distill/_harness.json itself.
// - `--timeout` exceeded: reported as a timeout, the whole process tree is killed, exit 1, state
//   untouched. `--answer-from <file>` is a test seam that replaces the omp run with a stub answer file.
// - Exit codes: 1 for operational failures (bad args, incomplete pool, unreadable harness rules,
//   model step failure/timeout/no JSON reply, missing/oversize answer, failed rule publication — the
//   briefed state is not advanced so the run is retried); rejections inside a processed answer are
//   printed as problems and still exit 0, and the briefed state advances.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { runProcess } from "./smoke-process.mjs";
import { harnessProblem, parseReflex } from "../src/core/parse.ts";
import { createRuleReader } from "./harness-rules.ts";
import { clusters, brief, distilled } from "../src/loop/distill.ts";
import { identityDigest, rejectedIdentities } from "../src/loop/learn.ts";
import { applyProposal } from "../src/loop/lifecycle.ts";
import { readPool } from "../src/loop/log.ts";
import type { Reflex } from "../src/types.ts";

const argv = process.argv.slice(2);
const opt = (name: string): string | undefined => {
 const i = argv.indexOf(name);
 if (i < 0) return undefined;
 const value = argv[i + 1];
 if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
 return value;
};
const ANSWER_CAP = 256 * 1024;
/** Diagnostic stderr only; a chatty-but-sane model run stays far below this. */
const STDERR_CAP = 1024 * 1024;
// Same ten-cluster bound as MAX_CLUSTERS in src/loop/distill.ts (not exported for import):
// applied AFTER the briefed filter so eligible clusters beyond the first ten are reached later.
const MAX_BRIEF = 10;
const tail = (s: string): string => { const t = s.trim(); return t.length <= 2000 ? t : `…${t.slice(-2000)}`; };

/** Every value of a repeatable flag. */
const opts = (name: string): string[] =>
 argv.flatMap((a, i) => {
  if (a !== name) return [];
  const value = argv[i + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return [value];
 });

/** Parent-environment names the model step needs from the OS/runtime (never credentials). Matched case-insensitively. */
const OS_ENV = new Set(["PATH", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]);
/** Credential-name prefixes some providers use besides their own name (omp reads GEMINI_API_KEY for `google/*`). */
const PROVIDER_ALIASES: Record<string, string[]> = { google: ["GEMINI"], zai: ["Z_AI"] };

/**
 * The model step's whole environment: OS plumbing, the selected provider's own variables (`<PROVIDER>_*`)
 * and any `--provider-env` names, with `PI_CODING_AGENT_DIR` pointing at an isolated empty dir.
 * Everything else the scheduler injected (GitHub/Doppler tokens, unrelated secrets, a parent
 * PI_CODING_AGENT_DIR, REFLEX_HOME) is dropped.
 */
function modelEnv(model: string, extra: string[], agentDir: string): NodeJS.ProcessEnv {
 const provider = model.includes("/") ? model.slice(0, model.indexOf("/")) : "";
 const norm = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]/g, "_");
 const prefixes = provider ? [provider, ...(PROVIDER_ALIASES[provider.toLowerCase()] ?? [])].map((p) => `${norm(p)}_`) : [];
 const names = new Set(extra.map((n) => n.toUpperCase()));
 const env: NodeJS.ProcessEnv = {};
 for (const [key, value] of Object.entries(process.env)) {
  const up = key.toUpperCase();
  if (value === undefined || up === "PI_CODING_AGENT_DIR") continue;
  if (OS_ENV.has(up) || names.has(up) || prefixes.some((p) => up.startsWith(p))) env[key] = value;
 }
 env.PI_CODING_AGENT_DIR = agentDir;
 return env;
}

/** The JSON array in a model reply: the whole reply, a fenced block, or the outermost bracket span. */
function replyArray(stdout: string): unknown[] {
 const t = stdout.trim();
 const candidates = [t];
 const fenced = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/.exec(t)?.[1];
 if (fenced !== undefined) candidates.push(fenced);
 const open = t.indexOf("[");
 const close = t.lastIndexOf("]");
 if (open >= 0 && close > open) candidates.push(t.slice(open, close + 1));
 for (const candidate of candidates) {
  try {
   const value: unknown = JSON.parse(candidate);
   if (Array.isArray(value)) return value;
  } catch {
   // try the next shape
  }
 }
 throw new Error(`model step produced no JSON array answer (briefed state not advanced): ${tail(stdout)}`);
}

async function main(): Promise<void> {
 const homeArg = opt("--home");
 if (!homeArg) throw new Error("--home is required; this loop never defaults to the real Reflex home");
 const home = resolve(homeArg);
 const dry = argv.includes("--dry-run");
 const model = opt("--model") ?? "zai/glm-5.3";
 const answerFrom = opt("--answer-from");
 const providerEnv = opts("--provider-env");
 for (const name of providerEnv) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`--provider-env needs an environment variable name, got "${name}"`);
 const timeout = Number(opt("--timeout") ?? 900);
 if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("--timeout must be positive seconds");
 const harnessDir = join(home, "learned", "_harness");
 for (const dir of [join(home, "learned"), harnessDir]) {
  if (existsSync(dir) && (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory())) throw new Error(`refused linked or non-directory harness destination: ${dir}`);
 }

 const pool = readPool(home);
 if (pool.errors.length) throw new Error(`incomplete pooled evidence: ${pool.errors.join("; ")}`);

 // Existing harness rules under the loader bounds (same contract as scripts/seed-harness.ts, one shared reader):
 // an unreadable rule file fails the run rather than computing coverage from a partial scan.
 const existing: Reflex[] = existsSync(harnessDir)
  ? createRuleReader({ noun: "harness rule", named: true }).scan(harnessDir).map((f) => f.rule)
  : [];

 const statePath = join(home, "distill", "_harness.state.json");
 const briefed = new Set<string>();
 if (existsSync(statePath)) {
  try {
   const state = JSON.parse(readFileSync(statePath, "utf8")) as { briefed?: unknown };
   if (Array.isArray(state.briefed)) for (const id of state.briefed) if (typeof id === "string") briefed.add(id);
  } catch {
   console.log("harness-loop: state file unreadable; treating every current cluster as new");
  }
 }
 const list = clusters(pool.rows, { existing, max: Number.POSITIVE_INFINITY }); // uncapped: the cap must not hide un-briefed clusters
 const fresh = list.filter((c) => !briefed.has(c.id)).slice(0, MAX_BRIEF);
 if (fresh.length === 0) {
  console.log(`harness-loop: no new clusters (${list.length} current, all already briefed); nothing to do`);
  return;
 }

 const answerPath = answerFrom ?? join(home, "distill", "_harness.json");
 const text = brief(fresh, answerPath, true, "stdout");
 if (dry) {
  console.log(text);
  console.log(`harness-loop: dry run — ${fresh.length} new cluster(s) of ${list.length} current; model not invoked, state unchanged`);
  return;
 }

 const briefPath = join(home, "distill", "_harness.brief.md");
 mkdirSync(dirname(briefPath), { recursive: true });
 writeFileSync(briefPath, text);
 if (!answerFrom) {
  rmSync(answerPath, { force: true }); // never import a stale answer left by an earlier run
  const exe = process.env.OMP_BIN ?? "omp";
  const agentDir = mkdtempSync(join(tmpdir(), "reflex-harness-agent-"));
  try {
   // The model is a tool-free text generator in an empty agent dir: no tools, extensions, skills or
   // rules, so nothing it reads (cluster evidence is attacker-influenced log text) can act on the
   // host. cwd = the distill dir, never the scheduler's working directory (the installer uses the repo).
   const run = await runProcess(exe, ["-p", "--no-title", "--no-lsp", "--no-tools", "--no-extensions", "--no-skills", "--no-rules", "--model", model, `@${briefPath}`], {
    cwd: dirname(briefPath),
    env: modelEnv(model, providerEnv, agentDir),
    timeoutMs: timeout * 1000,
    maxStdoutBytes: ANSWER_CAP, // the answer budget, enforced while capturing rather than after
    maxStderrBytes: STDERR_CAP,
   });
   // Capture-time budgets and the timeout both kill the owned process tree (runProcess) and throw
   // before any state is written. Never claim a kill the runner could not verify.
   const cleanup = run.cleanupVerified ? "its process tree was killed and verified gone" : "WARNING: its process tree could not be confirmed gone";
   if (run.outputLimit) throw new Error(`model step output exceeded the ${run.outputLimit} limit of ${run.outputLimit === "stdout" ? ANSWER_CAP : STDERR_CAP} bytes (${exe}); ${cleanup}; the briefed state was not advanced`);
   if (run.timedOut) throw new Error(`model step timed out after ${timeout}s (${exe}); ${cleanup}; the briefed state was not advanced`);
   if (run.error !== undefined) throw new Error(`model step could not start (${exe}): ${run.error}; set OMP_BIN to the omp executable`);
   if (run.code !== 0) throw new Error(`model step failed (${exe} exit ${run.code}): ${tail(`${run.stderr}${run.stdout}`)}`);
   // A natural-looking exit (code 0, no error, no timeout) whose cleanup the runner could not
   // verify is not a result to build on: survivors may still hold the answer pipeline. Timeout,
   // output-budget, launch and exit-code failures keep their specific messages above.
   if (!run.cleanupVerified) throw new Error(`model step ended without verified cleanup (${exe}); the briefed state was not advanced`);
   // Trusted-parent handling: the model cannot write files. The parent parses its reply and records
   // its own serialization of the JSON array (exclusive create) — never the model's bytes.
   writeFileSync(answerPath, JSON.stringify(replyArray(run.stdout)), { flag: "wx" });
  } finally {
   try { rmSync(agentDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {
    // a temp dir that cannot be removed is not an operational failure of the run
   }
  }
 }
 if (!existsSync(answerPath)) throw new Error(`no answer at ${answerPath}`);
 if (statSync(answerPath).size > ANSWER_CAP) throw new Error("distill answer exceeds 256 KiB");

 const answer = distilled(readFileSync(answerPath, "utf8"), fresh, { learnedDir: harnessDir, key: "_harness", existing, rows: pool.rows });
 const problems = [...answer.problems];
 const rejected = rejectedIdentities(pool.rows);
 const seen = new Set(existing.map(identityDigest));
 let imported = 0;
 let failed = false;
 if (answer.proposals.length) mkdirSync(harnessDir, { recursive: true });
 for (const p of answer.proposals) {
  if (p.kind !== "create") { problems.push(`${basename(p.path)}: only create proposals can be imported (got ${p.kind})`); continue; }
  const r = parseReflex(p.content, p.path, "harness");
  if ("message" in r) { problems.push(`${basename(p.path)}: ${r.message}`); continue; }
  const problem = harnessProblem(r);
  if (problem) { problems.push(`${basename(p.path)}: ${problem}`); continue; }
  if (r.state !== "shadow") { problems.push(`${basename(p.path)}: new harness files must start shadow`); continue; }
  const id = identityDigest(r);
  if (rejected.has(id)) { problems.push(`${basename(p.path)}: identity was rejected by an earlier outcome verdict`); continue; }
  if (seen.has(id)) continue; // already present: nothing to report
  const outcome = applyProposal(p, { root: process.cwd(), harnessDir });
  if (outcome.status === "failed") { problems.push(`${basename(p.path)}: publication failed (operational, will retry): ${outcome.reason}`); failed = true; continue; }
  if (outcome.status !== "applied") { problems.push(`${basename(p.path)}: publication refused: ${outcome.reason}`); continue; }
  seen.add(id);
  imported++;
 }
 // The clusters were briefed and answered: record them even when every entry was rejected. A failed
 // publication is operational: withholding the whole state write is retry-safe (rules that did land
 // are re-detected as existing on the next run) and makes the scheduled task report the failure.
 if (failed) process.exitCode = 1;
 else {
  for (const c of fresh) briefed.add(c.id);
  writeFileSync(statePath, `${JSON.stringify({ briefed: [...briefed].sort() }, null, 2)}\n`);
 }
 console.log(`imported/rejected/problems: ${imported}/${answer.problems.length}/${problems.length}`);
 for (const problem of problems) console.log(`  problem: ${problem}`);
}

main().catch((e: unknown) => {
 console.log(`harness-loop: ${e instanceof Error ? e.message : String(e)}`);
 process.exitCode = 1;
});
