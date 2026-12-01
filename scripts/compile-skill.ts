// Skill-to-Flow Compiler CLI wrapper (D1 Phase 2, SPEC §15).
// Re-exports pure deterministic compiler from src/compile/ and retains optional `claude -p` classifier for --model.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
 classifyPrompt,
 cmdRe,
 compileSkill as compileSkillCore,
 gate,
 IR_SCHEMA,
 lower,
 readIRFields,
 segment,
 serializeScrubbedIr,
 splitCommand,
 STATE_CHANGING,
 stepKeys,
 VERB_COMMANDS,
 writeCompiledMarkdown,
 type CompileOptions,
 type CompileOutput,
 type GateOptions,
 type GateResult,
 type IR,
 type Lowered,
 type LowerOptions,
 type Unit,
} from "../src/compile/compile.ts";
import { extractTracePrompt, type ReplayTraceEvent } from "../src/compile/shadow-safety.ts";
import type { ReflexState } from "../src/types.ts";

export {
 classifyPrompt,
 cmdRe,
 gate,
 lower,
 segment,
 splitCommand,
 STATE_CHANGING,
 stepKeys,
 VERB_COMMANDS,
 writeCompiledMarkdown,
 type CompileOptions,
 type CompileOutput,
 type GateOptions,
 type GateResult,
 type IR,
 type Lowered,
 type LowerOptions,
 type Unit,
};

function cleanEnv(): NodeJS.ProcessEnv {
 const env: NodeJS.ProcessEnv = { HOME: mkdtempSync(join(tmpdir(), "compile-skill-home-")) };
 for (const k of [
  "PATH", "LANG", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN",
  "USERPROFILE", "SystemRoot", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP",
 ]) if (process.env[k] !== undefined) env[k] = process.env[k];
 return env;
}

function classify(prompt: string, model: string): IR {
 const p = spawnSync("claude", ["-p", prompt, "--model", model, "--output-format", "json", "--json-schema", JSON.stringify(IR_SCHEMA), "--tools", "", "--setting-sources", ""], { encoding: "utf8", timeout: 300_000, maxBuffer: 1 << 26, env: cleanEnv(), windowsHide: true });
 if (p.status !== 0) throw new Error(`claude exited ${p.status}: ${(p.stderr || p.stdout).slice(0, 800)}`);
 const out = JSON.parse(p.stdout);
 const ir = out.structured_output ?? (typeof out.result === "string" ? JSON.parse(out.result.replace(/^```(?:json)?\s*|\s*```$/g, "")) : undefined);
 if (!ir) throw new Error("no structured output");
 return readIRFields(ir, IR_SCHEMA, "model output") as IR;
}

export function compileSkill(rawBytes: Buffer | string, srcLabel: string, options?: CompileOptions): CompileOutput {
 return compileSkillCore(rawBytes, srcLabel, {
  ...options,
  ...(options?.classifier ? {} : { classifier: classify }),
 });
}

if (import.meta.main) {
 const argv = process.argv.slice(2);
 const values = new Map<string, string>();
 const flags = new Set<string>();
 const valuedOptions = ["--out", "--ir", "--model", "--state", "--replay", "--pointer-budget", "--attempts"];
 let src: string | undefined;
 for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]!;
  if (valuedOptions.includes(arg) && argv[i + 1] && !argv[i + 1]!.startsWith("--")) values.set(arg, argv[++i]!);
  else if (arg === "--deterministic" || arg === "--json") flags.add(arg);
  else if (!arg.startsWith("--") && !src) src = arg;
  else {
   console.error(`unexpected argument or missing option value: ${arg}`);
   process.exit(64);
  }
 }
 const out = values.get("--out");
 if (!src || !out) {
  console.error("usage: compile-skill <SKILL.md> --out <dir> [--deterministic] [--model m] [--ir ir.json] [--state shadow|active] [--replay trace.jsonl] [--pointer-budget n] [--json]");
  process.exit(64);
 }
 const irPath = values.get("--ir");
 const modelOpt = values.get("--model");
 const deterministicFlag = flags.has("--deterministic");
 const state = (values.get("--state") ?? "shadow") as ReflexState;
 if (state !== "shadow" && state !== "active") {
  console.error(`invalid --state "${state}" (expected shadow or active)`);
  process.exit(64);
 }
 const budgetOpt = values.get("--pointer-budget");
 const pointerBudgetChars = budgetOpt !== undefined ? Number(budgetOpt) : undefined;
 if (pointerBudgetChars !== undefined && (!/^\d+$/.test(budgetOpt!) || !Number.isSafeInteger(pointerBudgetChars) || pointerBudgetChars < 1)) {
  console.error("invalid --pointer-budget (expected a positive integer)");
  process.exit(64);
 }
 const rawBytes = readFileSync(src);
 const replayPath = values.get("--replay");
 const replayTraces: ReplayTraceEvent[] = [];
 if (replayPath) {
  const lines = readFileSync(replayPath, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, any>);
  replayTraces.push({ prompt: extractTracePrompt(lines), events: lines });
 }
 let loadedIr: IR | undefined;
 if (irPath !== undefined) {
  try { loadedIr = JSON.parse(readFileSync(irPath, "utf8")) as IR; }
  catch {
   console.error("invalid --ir: expected a readable JSON file");
   process.exit(64);
  }
 }
 const res = compileSkill(rawBytes, basename(src), {
  mode: irPath !== undefined ? "ir" : (deterministicFlag || !modelOpt) ? "deterministic" : "model",
  model: modelOpt,
  ir: loadedIr,
  state,
  attempts: values.has("--attempts") ? Number(values.get("--attempts")) : undefined,
  pointerBudgetChars,
  replayTraces,
 });

 mkdirSync(out, { recursive: true });
 const irOut = join(out, "ir.json");
 const reportOut = join(out, "compile-report.json");
 if (res.report.admitted || !existsSync(irOut)) {
  writeFileSync(irOut, serializeScrubbedIr(res.ir));
 }
 if (res.report.admitted || !existsSync(reportOut)) {
  writeFileSync(reportOut, JSON.stringify(res.report, null, 2) + "\n");
 }
 writeCompiledMarkdown(out, res);

 if (flags.has("--json")) {
  console.log(JSON.stringify(res.report, null, 2));
 } else {
  const { report: rep } = res;
  console.log(`${rep.admitted ? "admitted" : "REFUSED"} (${rep.mode}, state=${rep.state}) after ${rep.attempts} draft(s): ${rep.files.length} files, ${res.ir.steps.length} steps, ${res.ir.blocks.length} blocks, ${res.ir.moments.length} moments; cited ${rep.coverage.cited}/${rep.coverage.lines} lines; step coverage ${rep.diagnostics.coveragePct}%`);
  for (const p of rep.problems) console.log(`  - ${p}`);
 }
 process.exit(res.report.admitted ? 0 : 1);
}
