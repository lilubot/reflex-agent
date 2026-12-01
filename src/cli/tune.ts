// `reflex tune` — offline recursive test & feedback tuning loop over recorded runs/sessions.
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { renderMarkdown, runRecursiveTune, scrubText, serializeReport } from "../tune/recursive.ts";
import type { ReflexState } from "../types.ts";
import { CliError, emitJson, type CliOptionSpec, type CliRegistry } from "./registry.ts";

const TUNE_OPTIONS: readonly CliOptionSpec[] = [
 { name: "out", type: "string", valueName: "<dir>", description: "Output directory for tuned pack and reports (default: temp dir)." },
 { name: "rounds", type: "string", valueName: "<n>", description: "Maximum recursive tuning rounds (default: 5)." },
 { name: "iterations", type: "string", valueName: "<n>", description: "Alias for --rounds." },
 { name: "offline", type: "boolean", description: "Run offline without live host probes (default)." },
 { name: "live", type: "string", valueName: "<target>", choices: ["cc", "omp", "all"] as const, description: "Also run live host probe (cc, omp, or all)." },
 { name: "no-benchmark", type: "boolean", description: "Skip the raw-vs-upgraded skill benchmark." },
 { name: "benchmark", type: "boolean", description: "Force running the raw-vs-upgraded skill benchmark." },
 { name: "flow", type: "string", valueName: "<path>", description: "Target flow file or pack directory to tune against --runs/--sessions." },
 { name: "prompt", type: "string", valueName: "<path>", description: "Prompt file for targeted tuning." },
 { name: "runs", type: "string", valueName: "<dir>", description: "Directory of recorded CC runs (results.jsonl + runs/*.jsonl)." },
 { name: "sessions", type: "string", valueName: "<dir>", description: "Directory or glob of recorded OMP/CC session.jsonl files." },
 { name: "state", type: "string", valueName: "<state>", choices: ["shadow", "active"] as const, description: "Emitted state for tuned outputs (default: shadow)." },
 { name: "markdown", type: "boolean", description: "Print the Markdown report to stdout." },
 { name: "dry-run", type: "boolean", description: "Run tuning simulation without writing any files." },
 { name: "yes", short: "y", type: "boolean", description: "Confirm non-interactively." },
];

export function registerTuneCommand(registry: CliRegistry): void {
 registry.register({
  name: "tune",
  summary: "Run offline recursive flow/pack tuning with train/holdout regression guard",
  usage: "reflex tune [--out <dir>] [--rounds <n>] [--offline] [--no-benchmark] [--flow <path> --runs <dir>] [--state shadow|active] [--dry-run] [--json]",
  options: TUNE_OPTIONS,
  examples: [
   "reflex tune --out ./tuned --offline --rounds 2 --no-benchmark --json",
   "reflex tune --offline --rounds 2 --no-benchmark --flow ./compiled --runs ./traces --out ./tuned --json",
   "reflex tune --offline --rounds 1 --no-benchmark --dry-run --json",
  ],
  async run(args, io) {
   const offline = args.getBoolean("offline");
   const liveOpt = args.getString("live") as "cc" | "omp" | "all" | undefined;
   if (offline && liveOpt !== undefined) {
    throw new CliError(2, {
     code: "CONFLICTING_FLAGS",
     message: "Cannot pass both --offline and --live",
    });
   }

   const parsePosInt = (flagName: string): number | undefined => {
    const raw = args.getString(flagName);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1) {
     throw new CliError(2, {
      code: "INVALID_FLAG_VALUE",
      message: `Invalid --${flagName} "${raw}"`,
      hint: "Expected a positive integer.",
     });
    }
    return n;
   };

   const rounds = parsePosInt("iterations") ?? parsePosInt("rounds") ?? 5;
   const state = (args.getString("state") ?? "shadow") as ReflexState;
   const dryRun = args.getBoolean("dry-run");
   const outArg = args.getString("out");
   const outDir = outArg ? resolve(io.cwd, outArg) : undefined;

   const flowArg = args.getString("flow");
   const promptArg = args.getString("prompt");
   const runsArg = args.getString("runs");
   const sessionsArg = args.getString("sessions");

   const flowPath = flowArg ? resolve(io.cwd, flowArg) : undefined;
   const promptPath = promptArg ? resolve(io.cwd, promptArg) : undefined;
   const runsDir = runsArg ? resolve(io.cwd, runsArg) : undefined;
   const sessionsDir = sessionsArg ? resolve(io.cwd, sessionsArg) : undefined;

   if (flowPath !== undefined && !existsSync(flowPath)) {
    throw new CliError(1, { code: "NOT_FOUND", file: flowPath, message: `Missing --flow path: ${flowPath}` });
   }
   if (promptPath !== undefined && (!existsSync(promptPath) || statSync(promptPath).isDirectory())) {
    throw new CliError(1, { code: "NOT_FOUND", file: promptPath, message: `Missing --prompt path: ${promptPath}` });
   }
   if (runsDir !== undefined && (!existsSync(runsDir) || !statSync(runsDir).isDirectory())) {
    throw new CliError(1, { code: "NOT_FOUND", file: runsDir, message: `Missing --runs directory: ${runsDir}` });
   }
   if (sessionsDir !== undefined && !existsSync(sessionsDir)) {
    throw new CliError(1, { code: "NOT_FOUND", file: sessionsDir, message: `Missing --sessions path: ${sessionsDir}` });
   }

   const noBench = args.getBoolean("no-benchmark");
   const forceBench = args.getBoolean("benchmark");
   const benchmark = noBench ? false : forceBench ? true : undefined;

   const report = await runRecursiveTune({
    outDir,
    rounds,
    benchmark,
    live: liveOpt ?? false,
    sessionsDir,
    runsDir,
    flowPath,
    promptPath,
    state,
    dryRun,
   });

   const targetedFailed =
    report.targetedCorpus !== undefined &&
    (!report.iterations[0]?.admitted || report.targetedCorpus.passing + report.targetedCorpus.failing === 0);

   if (targetedFailed) {
    const errors = [
     ...(!report.iterations[0]?.admitted
      ? [{ code: "PACK_NOT_ADMITTED", message: "Targeted pack failed admission checks" }]
      : []),
     ...(report.targetedCorpus && report.targetedCorpus.passing + report.targetedCorpus.failing === 0
      ? [{ code: "EMPTY_CORPUS", message: "Targeted corpus has 0 labelled passing/failing runs" }]
      : []),
    ];
    if (args.json) {
     const scrubbed = JSON.parse(serializeReport(report)) as Record<string, unknown>;
     io.stdout(`${JSON.stringify({ ok: false, exitCode: 1, errors, dryRun, ...scrubbed }, null, 2)}\n`);
    } else {
     for (const err of errors) io.stderr(`reflex tune: [${err.code}] ${err.message}\n`);
    }
    return 1;
   }

   if (args.json) {
    const scrubbed = JSON.parse(serializeReport(report)) as Record<string, unknown>;
    emitJson(io, { dryRun, ...scrubbed });
    return 0;
   }

   if (args.getBoolean("markdown")) {
    io.stdout(`${renderMarkdown(report)}\n`);
    return 0;
   }

   io.stdout(
    `reflex tune (${report.state}${dryRun ? ", dry-run" : ""}): rounds=${report.summary.totalRounds} converged=${report.summary.converged} falseBlock=${report.summary.initialFalseBlockRate}->${report.summary.finalFalseBlockRate} zeroRegressions=${report.summary.zeroRegressions} areasPassed=${report.summary.allAreasPassed} report=${scrubText(report.reportJsonPath)}\n`,
   );
   return 0;
  },
 });
}
