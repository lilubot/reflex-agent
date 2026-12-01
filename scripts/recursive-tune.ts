// Recursive tuner CLI wrapper over src/tune/recursive.ts.
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
 compareReplays,
 isUnsafeToWidenCommand,
 isUnsafeWideningBase,
 replayTraceCase,
 runRecursiveTune,
 scrubText,
 type AreaCoverageRow,
 type BrickRichness,
 type IterationRecord,
 type LiveHostResult,
 type RecursiveTuneOptions,
 type RecursiveTuneReport,
 type ReplayScoreSummary,
 type SkillPairBenchmark,
 type SkillVariantBenchmark,
 type SplitMetrics,
} from "../src/tune/recursive.ts";
import type { ReflexState } from "../src/types.ts";

export {
 compareReplays,
 isUnsafeToWidenCommand,
 isUnsafeWideningBase,
 replayTraceCase,
 runRecursiveTune,
 type AreaCoverageRow,
 type BrickRichness,
 type IterationRecord,
 type LiveHostResult,
 type RecursiveTuneOptions,
 type RecursiveTuneReport,
 type ReplayScoreSummary,
 type SkillPairBenchmark,
 type SkillVariantBenchmark,
 type SplitMetrics,
};

if (import.meta.main) {
 const argv = process.argv.slice(2);
 const hasFlag = (k: string) => argv.includes(k);
 const opt = (k: string): string | undefined => {
  const i = argv.indexOf(k);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  return v !== undefined && !v.startsWith("--") ? v : undefined;
 };
 const failArg = (msg: string, code = 64): never => {
  console.error(scrubText(msg));
  process.exit(code);
 };
 for (const k of ["--out", "--state", "--sessions", "--runs", "--flow", "--prompt"]) {
  if (hasFlag(k) && opt(k) === undefined) failArg(`missing value for ${k}`);
 }
 const stateRaw = (opt("--state") ?? "shadow") as ReflexState;
 if (stateRaw !== "shadow" && stateRaw !== "active") {
  failArg(`invalid --state "${stateRaw}" (expected shadow or active)`);
 }
 if (hasFlag("--offline") && hasFlag("--live")) {
  failArg("cannot pass both --offline and --live");
 }
 let liveArg: false | "cc" | "omp" | "all" = false;
 if (hasFlag("--live") && !hasFlag("--offline")) {
  const lv = opt("--live") ?? "all";
  if (lv === "cc" || lv === "omp" || lv === "all") {
   liveArg = lv;
  } else {
   failArg(`invalid --live "${lv}" (expected cc, omp, or all)`);
  }
 }
 let rounds = 5;
 if (hasFlag("--rounds")) {
  const rawRounds = opt("--rounds");
  const parsedRounds = rawRounds !== undefined ? Number(rawRounds) : Number.NaN;
  if (!Number.isInteger(parsedRounds) || parsedRounds < 1) {
   failArg(`invalid --rounds ${rawRounds !== undefined ? `"${rawRounds}"` : "(missing value)"} (expected a positive integer)`);
  }
  rounds = parsedRounds;
 }
 if (hasFlag("--iterations")) {
  const rawIters = opt("--iterations");
  const parsedIters = rawIters !== undefined ? Number(rawIters) : Number.NaN;
  if (!Number.isInteger(parsedIters) || parsedIters < 1) {
   failArg(`invalid --iterations ${rawIters !== undefined ? `"${rawIters}"` : "(missing value)"} (expected a positive integer)`);
  }
  rounds = parsedIters;
 }

 const flowPath = opt("--flow");
 const promptPath = opt("--prompt");
 const runsDir = opt("--runs");
 const sessionsDir = opt("--sessions");
 if (flowPath !== undefined && !existsSync(flowPath)) {
  failArg(`missing --flow path: ${flowPath}`, 66);
 }
 if (promptPath !== undefined && (!existsSync(promptPath) || statSync(promptPath).isDirectory())) {
  failArg(`missing --prompt path: ${promptPath}`, 66);
 }
 if (runsDir !== undefined && (!existsSync(runsDir) || !statSync(runsDir).isDirectory())) {
  failArg(`missing --runs directory: ${runsDir}`, 66);
 }
 if (sessionsDir !== undefined && !existsSync(sessionsDir)) {
  failArg(`missing --sessions path: ${sessionsDir}`, 66);
 }

 const rep = await runRecursiveTune({
  outDir: opt("--out"),
  rounds,
  benchmark: !argv.includes("--no-benchmark"),
  live: liveArg,
  sessionsDir,
  runsDir,
  flowPath,
  promptPath,
  state: stateRaw,
  repoRoot: resolve(import.meta.dir, ".."),
 }).catch((e: unknown) => failArg(e instanceof Error ? e.message : String(e), 1));

 if (argv.includes("--json")) {
  process.stdout.write(readFileSync(rep.reportJsonPath, "utf8"));
 } else if (argv.includes("--markdown")) {
  console.log(readFileSync(rep.reportMarkdownPath, "utf8"));
 } else {
  console.log(
   `recursive-tune (${rep.state}): rounds=${rep.summary.totalRounds} converged=${rep.summary.converged} falseBlock=${rep.summary.initialFalseBlockRate}->${rep.summary.finalFalseBlockRate} areasPassed=${rep.summary.allAreasPassed} report=${scrubText(rep.reportJsonPath)}`,
  );
 }
 if (rep.targetedCorpus && (!rep.iterations[0]?.admitted || rep.targetedCorpus.passing + rep.targetedCorpus.failing === 0)) process.exitCode = 1;
}
