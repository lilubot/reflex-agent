// `reflex compile <SKILL.md>` — pure deterministic skill-to-flow compiler (zero LLM calls).
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
 compileSkill,
 serializeScrubbedIr,
 writeCompiledMarkdown,
 type IR,
} from "../compile/compile.ts";
import { extractTracePrompt, type ReplayTraceEvent } from "../compile/shadow-safety.ts";
import { buildFlowGraph, type FlowGraphResult } from "../core/graph.ts";
import { inspectFlow, isFlowFile } from "../core/index.ts";
import type { Flow, ReflexScope, ReflexState } from "../types.ts";
import { CliError, emitJson, type CliOptionSpec, type CliRegistry } from "./registry.ts";

const COMPILE_OPTIONS: readonly CliOptionSpec[] = [
 { name: "out", type: "string", valueName: "<dir>", description: "Output directory for compiled files (default: <skill-dir>/compiled)." },
 { name: "deterministic", type: "boolean", description: "Use deterministic lowering (default; zero LLM calls)." },
 { name: "ir", type: "string", valueName: "<file>", description: "Compile from an explicit IR JSON file." },
 { name: "state", type: "string", valueName: "<state>", choices: ["shadow", "active"] as const, description: "Initial state for emitted flows and rules (default: shadow)." },
 { name: "replay", type: "string", valueName: "<trace.jsonl>", description: "Replay a JSONL transcript during shadow-safety verification." },
 { name: "pointer-budget", type: "string", valueName: "<chars>", description: "Max body chars for thin pointer SKILL.md (default: 1200)." },
 { name: "dry-run", type: "boolean", description: "Run compilation and admission checks without writing any files." },
];

function parseReplayTraces(absReplay: string): ReplayTraceEvent[] {
 let raw: string;
 try {
  raw = readFileSync(absReplay, "utf8");
 } catch (err) {
  throw new CliError(1, {
   code: "READ_ERROR",
   file: absReplay,
   message: `Failed to read --replay file: ${err instanceof Error ? err.message : String(err)}`,
  });
 }
 const events: Record<string, any>[] = [];
 const lines = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
 for (let i = 0; i < lines.length; i++) {
  const line = lines[i]!.trim();
  if (!line) continue;
  try {
   const parsed: unknown = JSON.parse(line);
   if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("expected a JSON object");
   }
   events.push(parsed as Record<string, any>);
  } catch (err) {
   throw new CliError(1, {
    code: "INVALID_REPLAY",
    file: absReplay,
    line: i + 1,
    message: `Invalid JSONL in --replay file: ${err instanceof Error ? err.message : String(err)}`,
   });
  }
 }
 return [{ prompt: extractTracePrompt(events), events }];
}

function summarizeFlowFiles(
 files: Record<string, string>,
 scope: ReflexScope,
): { primaryName?: string; graphResult?: FlowGraphResult } {
 const flowEntries = Object.entries(files).filter(([, content]) => isFlowFile(content));
 if (flowEntries.length === 0) return {};
 const parsed: { name: string; flow: Flow }[] = [];
 for (const [name, content] of flowEntries) {
  const res = inspectFlow(content, name, scope, true);
  if (!("message" in res)) parsed.push({ name, flow: res.flow });
 }
 if (parsed.length === 0) return {};
 const primary = parsed.find((p) => p.flow.start.event !== "parent" && !p.flow.when.some((w) => w.kind === "sub")) ?? parsed[0]!;
 const graphResult = buildFlowGraph(primary.flow, {
  inventory: parsed.map((p) => p.flow),
  format: "stateDiagram-v2",
 });
 return { primaryName: primary.name, graphResult };
}

function formatAuditBox(opts: {
 skill: string;
 sha256: string;
 mode: string;
 state: ReflexState;
 coveragePct: number;
 observableStepCount: number;
 totalStepCount: number;
 unobservableCount: number;
 riskCount: number;
 verifiedStates?: number;
 verifiedTransitions?: number;
 deadlocks?: number;
 shadowSafetyPassed: boolean;
 originalTokens: number;
 pointerTokens: number;
 tokenSavingsPct: number;
 pointerChars: number;
 budgetChars: number;
 outDir: string;
 files: string[];
 dryRun: boolean;
}): string {
 const status = `ADMITTED (state=${opts.state}, mode=${opts.mode})`;
 const verifyLine = opts.verifiedStates !== undefined
  ? `${opts.verifiedStates} states, ${opts.verifiedTransitions} transitions, ${opts.deadlocks ?? 0} deadlocks`
  : "rules only (0 flow states)";
 const lines = [
  "+----------------------------------------------------------------------+",
  `| reflex compile: ${status.padEnd(52)} |`,
  "+----------------------------------------------------------------------+",
  `  Skill:       ${opts.skill} (sha256: ${opts.sha256.slice(0, 12)}...)`,
  `  Coverage:    ${opts.coveragePct}% (${opts.observableStepCount}/${opts.totalStepCount} steps), ${opts.unobservableCount} unobservable step(s)`,
  `  Risk audit:  ${opts.riskCount} inline conditional risk(s)`,
  `  Verified:    ${verifyLine}; shadow-safety: ${opts.shadowSafetyPassed ? "pass" : "skip"}`,
  `  Tokens:      ${opts.originalTokens} -> ${opts.pointerTokens} est. tokens (${opts.tokenSavingsPct}% saved; pointer ${opts.pointerChars}/${opts.budgetChars} chars)`,
  `  Output:      ${opts.dryRun ? `${opts.outDir} (dry-run: no files written)` : opts.outDir}`,
  `  Files:       ${opts.files.join(", ")}`,
 ];
 return lines.join("\n") + "\n";
}

export function registerCompileCommand(registry: CliRegistry): void {
 registry.register({
  name: "compile",
  summary: "Compile a SKILL.md deterministically into verified shadow flows, rules, and a thin pointer",
  usage: "reflex compile <SKILL.md> [--out <dir>] [--deterministic] [--ir <file>] [--state shadow|active] [--replay <trace.jsonl>] [--pointer-budget <n>] [--dry-run] [--json]",
  options: COMPILE_OPTIONS,
  examples: [
   "reflex compile SKILL.md --out ./compiled --json",
   "reflex compile SKILL.md --deterministic --dry-run --json",
   "reflex compile SKILL.md --out ./compiled --state active",
  ],
  run(args, io) {
   if (args.positionals.length === 0) {
    throw new CliError(2, {
     code: "MISSING_ARGUMENT",
     message: "Missing <SKILL.md> path",
     hint: "Usage: reflex compile <SKILL.md> [--out <dir>] [--dry-run] [--json]",
    });
   }
   if (args.positionals.length > 1) {
    throw new CliError(2, {
     code: "TOO_MANY_ARGUMENTS",
     message: `Unexpected positional argument "${args.positionals[1]}"`,
     hint: "Pass a single <SKILL.md> file path.",
    });
   }

   const budgetRaw = args.getString("pointer-budget");
   let pointerBudgetChars: number | undefined;
   if (budgetRaw !== undefined) {
    pointerBudgetChars = Number(budgetRaw);
    if (!/^\d+$/.test(budgetRaw) || !Number.isSafeInteger(pointerBudgetChars) || pointerBudgetChars < 1) {
     throw new CliError(2, {
      code: "INVALID_FLAG_VALUE",
      message: `Invalid --pointer-budget "${budgetRaw}"`,
      hint: "Expected a positive integer.",
     });
    }
   }

   const absSrc = resolve(io.cwd, args.positionals[0]!);
   if (!existsSync(absSrc) || statSync(absSrc).isDirectory()) {
    throw new CliError(1, {
     code: "NOT_FOUND",
     file: absSrc,
     message: `Skill file not found: ${absSrc}`,
    });
   }

   const state = (args.getString("state") ?? "shadow") as ReflexState;
   const dryRun = args.getBoolean("dry-run");
   const outArg = args.getString("out");
   const outDir = outArg ? resolve(io.cwd, outArg) : resolve(dirname(absSrc), "compiled");

   const irArg = args.getString("ir");
   let loadedIr: IR | undefined;
   if (irArg !== undefined) {
    const absIr = resolve(io.cwd, irArg);
    if (!existsSync(absIr) || statSync(absIr).isDirectory()) {
     throw new CliError(1, {
      code: "NOT_FOUND",
      file: absIr,
      message: `IR file not found: ${absIr}`,
     });
    }
    try {
     loadedIr = JSON.parse(readFileSync(absIr, "utf8")) as IR;
    } catch (err) {
     throw new CliError(1, {
      code: "INVALID_IR",
      file: absIr,
      message: `Invalid --ir JSON: ${err instanceof Error ? err.message : String(err)}`,
     });
    }
   }

   const replayArg = args.getString("replay");
   const replayTraces = replayArg !== undefined ? parseReplayTraces(resolve(io.cwd, replayArg)) : undefined;

   const rawBytes = readFileSync(absSrc);
   const res = compileSkill(rawBytes, basename(absSrc), {
    mode: loadedIr !== undefined ? "ir" : "deterministic",
    ir: loadedIr,
    state,
    pointerBudgetChars,
    replayTraces,
   });

   const scope = res.report.profile.scope ?? "pack";
   const { primaryName, graphResult } = res.report.admitted ? summarizeFlowFiles(res.files, scope) : {};
   const mermaidFile = primaryName ? `${basename(primaryName, ".md")}.mmd` : undefined;
   const mermaid = graphResult?.mermaid;
   const emittedFiles = [...res.report.files, ...(mermaidFile && mermaid ? [mermaidFile] : [])];

   if (!res.report.admitted) {
    // Preserve any existing compile-report.json / ir.json untouched on admission failure.
    const errors = res.report.problems.map((p) => ({
     code: "COMPILE_REFUSED",
     file: absSrc,
     message: p,
    }));
    if (args.json) {
     io.stdout(`${JSON.stringify({ ok: false, exitCode: 1, errors, ...res.report, outDir, dryRun }, null, 2)}\n`);
    } else {
     io.stderr(`reflex compile: REFUSED (${res.report.mode}, state=${res.report.state})\n`);
     for (const p of res.report.problems) io.stderr(`  - ${p}\n`);
    }
    return 1;
   }

   if (!dryRun) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "ir.json"), serializeScrubbedIr(res.ir));
    writeFileSync(join(outDir, "compile-report.json"), JSON.stringify(res.report, null, 2) + "\n");
    writeCompiledMarkdown(outDir, res);
    if (mermaid && mermaidFile) {
     writeFileSync(join(outDir, mermaidFile), mermaid, "utf8");
    }
   }

   const verification = graphResult
    ? {
       states: graphResult.check.reachable,
       transitions: graphResult.check.transitions,
       deadlocks: graphResult.check.errors.filter((e) => e.code === "E2" || e.code === "E4").length,
       errors: graphResult.check.errors.length,
      }
    : undefined;

   if (args.json) {
    emitJson(io, {
     ...res.report,
     outDir,
     dryRun,
     ...(mermaid ? { mermaid, mermaidFile } : {}),
     ...(verification ? { verification } : {}),
    });
    return 0;
   }

   io.stdout(
    formatAuditBox({
     skill: res.report.skill,
     sha256: res.report.sha256,
     mode: res.report.mode,
     state: res.report.state,
     coveragePct: res.report.diagnostics.coveragePct,
     observableStepCount: res.report.diagnostics.observableStepCount,
     totalStepCount: res.report.diagnostics.totalStepCount,
     unobservableCount: res.report.diagnostics.unobservableSteps.length,
     riskCount: res.report.diagnostics.inlineConditionalRisks.length,
     verifiedStates: verification?.states,
     verifiedTransitions: verification?.transitions,
     deadlocks: verification?.deadlocks,
     shadowSafetyPassed: res.report.shadowSafety?.passed ?? false,
     originalTokens: res.report.diagnostics.originalTokensEst,
     pointerTokens: res.report.diagnostics.pointerTokensEst,
     tokenSavingsPct: res.report.diagnostics.tokenSavingsEstPct,
     pointerChars: res.report.thinPointer?.chars ?? 0,
     budgetChars: res.report.thinPointer?.budgetChars ?? 1200,
     outDir,
     files: emittedFiles,
     dryRun,
    }),
   );
   return 0;
  },
 });
}
