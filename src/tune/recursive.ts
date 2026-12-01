// Automated Recursive Test & Feedback Tuning Loop + Offline R1-R5 Verification + Raw-vs-Upgraded Skill Benchmark.
// Zero runtime dependencies, zero src/claude-code or src/omp imports.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { compileSkill, type IR } from "../compile/compile.ts";
import { esc, slug, STATE_CHANGING } from "../compile/ir-types.ts";
import { lintText } from "../compile/lint.ts";
import { checkFlowInventory, inspectFlow } from "../core/index.ts";
import { splitMultiMatcher } from "../core/parse.ts";
import { HOOK_EVENTS } from "../hooks/constants.ts";
import { scrub } from "../loop/scrub.ts";
import type { ReflexState, SkillCompileReport } from "../types.ts";
import {
 buildR1ToR5Scenarios,
 buildSeedTuningSuite,
 hasBenchmarkManifest,
 inspectLocalTranscriptDirs,
 loadBenchmarkManifest,
 type BenchmarkTrace,
 type TraceCase,
} from "./corpus.ts";
import { loadPackArtifacts, newReplayRefusal, readPackArtifacts, replayPack, type PackArtifact, type Replay, type RunRow } from "./replay.ts";
import { readOmpResultOrder, replaySessionPack } from "./replay-omp.ts";
import { findOmpSessions, tuneOnce, type CallSample, type Set_ } from "./tune.ts";

export interface RecursiveTuneOptions {
 outDir?: string;
 rounds?: number;
 benchmark?: boolean;
 live?: boolean | "cc" | "omp" | "all";
 sessionsDir?: string;
 runsDir?: string;
 flowPath?: string;
 promptPath?: string;
 state?: ReflexState;
 repoRoot?: string;
 dryRun?: boolean;
}

export interface SplitMetrics {
 passing: number;
 falseBlocked: number;
 falseBlockRate: number;
 completionRateOnPass: number;
 failing: number;
 caught: number;
 missedEnforcementRate: number;
}

export interface IterationRecord {
 round: number;
 iteration: number;
 falseBlocks: number;
 caught: number;
 admitted: boolean;
 shadowSafetyPassed: boolean;
 train: SplitMetrics;
 holdout: SplitMetrics;
 regression: SplitMetrics;
 feedback: { kind: string; detail: string }[];
 tuningDeltas: string[];
 regressionCheck: { passed: boolean; regressedCases: string[]; details: string[] };
}

export interface AreaCoverageRow {
 area: "R1" | "R2" | "R3" | "R4" | "R5";
 name: string;
 cases: number;
 passedCases: number;
 passingRuns: number;
 falseBlockedRuns: number;
 failingRuns: number;
 caughtFailingRuns: number;
 flowCheckErrors: number;
}

export interface BrickRichness {
 directivesHonoredCount: number;
 hasFlow: boolean;
 stepCount: number;
 ruleCount: number;
 whenFlowGuardCount: number;
 commaAndMatcherCount: number;
 hasDirectorStack: boolean;
 hasSubagentFlowOrBind: boolean;
 hasTtlCheckpoint: boolean;
 hasRedGreenRail: boolean;
 hasSourceRead: boolean;
 brickKinds: number;
}

export interface ReplayScoreSummary {
 passingRuns: number;
 falseBlockedRuns: number;
 falseBlockRate: number;
 completionRateOnPass: number;
 failingRuns: number;
 caughtFailingRuns: number;
 missedEnforcementRate: number;
}

export interface SkillVariantBenchmark {
 id: string;
 variant: "raw" | "upgraded" | "control";
 path: string;
 compile: {
  admitted: boolean;
  coveragePct: number;
  lineCoveragePct: number;
  observableStepCount: number;
  totalStepCount: number;
  unobservableSteps: number;
  inlineConditionalRisks: number;
  residualRatio: number;
  originalTokensEst: number;
  pointerTokensEst: number;
  tokenSavingsEstPct: number;
  withinBudget: boolean;
 };
 cleanliness: {
  flowCheckErrors: number;
  flowCheckWarnings: number;
  lintProblems: number;
  shadowPass1Interference: number;
  shadowPass2Done: boolean;
 };
 bricks: BrickRichness;
 replay: ReplayScoreSummary;
 tuning: {
  roundsRun: number;
  opsApplied: string[];
  before: ReplayScoreSummary;
  after: ReplayScoreSummary;
  delta: {
   falseBlockRate: number;
   completionRateOnPass: number;
   missedEnforcementRate: number;
   stepsDemotedOrRelaxed: number;
  };
  regressedPriorPass: boolean;
 };
}

export interface SkillPairBenchmark {
 id: string;
 raw: SkillVariantBenchmark;
 upgraded: SkillVariantBenchmark;
 deltas: {
  coveragePct: number;
  unobservableSteps: number;
  inlineConditionalRisks: number;
  brickKinds: number;
  falseBlockRate: number;
  missedEnforcementRate: number;
  completionRateOnPass: number;
 };
}

export interface LiveHostResult {
 status: "skipped" | "unavailable" | "ok";
 reason: string;
 exitCode?: number;
}

export interface RecursiveTuneReport {
 flowPath?: string;
 outputFlow?: string;
 finalFlow?: string;
 tunedFlow?: string;
 tunedFiles: string[];
 state: ReflexState;
 iterations: IterationRecord[];
 areaCoverage: AreaCoverageRow[];
 skillBenchmark?: {
  pairs: SkillPairBenchmark[];
  control: SkillVariantBenchmark;
  aggregate: {
   pairCount: number;
   rawAvgCoveragePct: number;
   upgradedAvgCoveragePct: number;
   coverageGainPct: number;
   rawTotalUnobservableSteps: number;
   upgradedTotalUnobservableSteps: number;
   rawTotalInlineRisks: number;
   upgradedTotalInlineRisks: number;
   rawAvgBrickKinds: number;
   upgradedAvgBrickKinds: number;
   rawAvgFalseBlockRate: number;
   upgradedAvgFalseBlockRate: number;
   rawAvgMissedEnforcementRate: number;
   upgradedAvgMissedEnforcementRate: number;
   rawAvgCompletionRate: number;
   upgradedAvgCompletionRate: number;
   allUpgradedFlowCheckClean: boolean;
   allUpgradedAdmitted: boolean;
  };
 };
 liveHosts: { cc: LiveHostResult; omp: LiveHostResult };
 localTranscripts?: { sessionsLoaded: number; runsLoaded: number; samplePrompts: string[] };
 targetedCorpus?: {
  passing: number;
  failing: number;
  unknown: number;
  skipped: number;
  skippedCases: { id: string; reason: string }[];
 };
 reportJsonPath: string;
 reportMarkdownPath: string;
 summary: {
  converged: boolean;
  totalRounds: number;
  initialFalseBlockRate: number;
  finalFalseBlockRate: number;
  initialMissedEnforcementRate: number;
  finalMissedEnforcementRate: number;
  initialCompletionRate: number;
  finalCompletionRate: number;
  allAreasPassed: boolean;
  zeroRegressions: boolean;
 };
}

const ALIAS: Record<string, string> = { Bash: "bash", Read: "read", Write: "write", Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Grep: "grep", Glob: "find" };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function resolvePackageRoot(): string {
 let here: string;
 try {
  here = dirname(realpathSync(fileURLToPath(import.meta.url)));
 } catch {
  here = dirname(fileURLToPath(import.meta.url));
 }
 for (const cand of [resolve(here, ".."), resolve(here, "..", ".."), process.cwd()]) {
  if (existsSync(join(cand, "packs"))) return cand;
 }
 return resolve(here, "..", "..");
}

function claudeSettingsSnippet(script: string): string {
 const command = `node '${script.replaceAll("'", "'\\''")}'`;
 const hooks: Record<string, unknown> = {};
 for (const event of HOOK_EVENTS) {
  hooks[event] = [{ hooks: [{ type: "command", command: `${command} hook ${event}`, timeout: 10 }] }];
 }
 return JSON.stringify({ hooks }, null, 2);
}

function extractCalls(host: "cc" | "omp", events: Record<string, unknown>[]): CallSample[] {
 const out: CallSample[] = [];
 if (host === "cc") {
  for (const e of events) {
   if (e.type !== "assistant" || !isObj(e.message) || !Array.isArray(e.message.content)) continue;
   for (const c of e.message.content) {
    if (!isObj(c) || c.type !== "tool_use" || typeof c.name !== "string") continue;
    const inp = isObj(c.input) ? c.input : {};
    out.push({
     tool: ALIAS[c.name] ?? c.name,
     command: typeof inp.command === "string" ? inp.command : undefined,
     path: typeof inp.file_path === "string" ? inp.file_path : typeof inp.path === "string" ? inp.path : undefined,
     content: typeof inp.content === "string" ? inp.content : typeof inp.new_string === "string" ? inp.new_string : typeof inp.prompt === "string" ? inp.prompt : undefined,
    });
   }
  }
 } else {
  for (const row of events) {
   if (!isObj(row) || row.type !== "message" || !isObj(row.message) || row.message.role !== "assistant" || !Array.isArray(row.message.content)) continue;
   for (const c of row.message.content) {
    if (!isObj(c) || c.type !== "toolCall" || typeof c.name !== "string") continue;
    const args = isObj(c.arguments) ? c.arguments : {};
    out.push({
     tool: c.name,
     command: typeof args.command === "string" ? args.command : undefined,
     path: typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined,
     content: typeof args.content === "string" ? args.content : undefined,
    });
   }
  }
 }
 return out;
}

export function replayTraceCase(
 artifacts: readonly PackArtifact[],
 tc: Pick<TraceCase, "id" | "host" | "expectedPass" | "prompt" | "events" | "isSub" | "bindText" | "task" | "inherited" | "checkStopOnEnd" | "resultOrder">,
): { replay: Replay; calls: CallSample[] } {
 const calls = extractCalls(tc.host, tc.events);
 if (tc.host === "cc") {
  const r = replayPack(artifacts, tc.prompt, tc.events, {
   isSub: tc.isSub,
   bindText: tc.bindText,
   inherited: tc.inherited,
   checkStopOnEnd: tc.checkStopOnEnd,
   runId: () => "bench-gen",
  });
  return { replay: r, calls };
 }
 const ompR = replaySessionPack(artifacts, tc.events, tc.resultOrder, {
  isSub: tc.isSub,
  task: tc.task ?? tc.bindText,
  inherited: tc.inherited,
  runId: () => "bench-gen",
 });
 const converted: Replay = {
  divergences: [...ompR.ruleDivergences, ...ompR.flowDivergences],
  ruleDivergences: ompR.ruleDivergences,
  done: ompR.done,
  finalStep: ompR.finalStep,
  finalFlow: ompR.finalFlow,
  diagnostics: ompR.diagnostics,
  started: ompR.deliveries > 0 || ompR.steps.length > 0,
  steps: ompR.steps,
  rescues: 0,
  activeFlowsSeen: ompR.activeFlowsSeen,
 };
 return { replay: converted, calls };
}

function toSet(artifacts: readonly PackArtifact[], cases: readonly TraceCase[]): Set_ {
 const pass: Set_["pass"] = [];
 const fail: Set_["fail"] = [];
 const commands: string[] = [];
 for (const tc of cases) {
  const { replay, calls } = replayTraceCase(artifacts, tc);
  const row: RunRow = { id: tc.id, task: tc.area, arm: tc.host, rep: 1, pass: tc.expectedPass, prompt: tc.prompt };
  const scored = { run: row, replay, calls, replayWith: (pack: readonly PackArtifact[]) => replayTraceCase(pack, tc).replay };
  if (tc.expectedPass) {
   pass.push(scored);
   for (const c of calls) if (c.command) commands.push(c.command);
  } else {
   fail.push(scored);
  }
 }
 return { pass, fail, commands };
}

function scoreSplit(s: Set_): SplitMetrics {
 const passing = s.pass.length;
 const falseBlocked = s.pass.filter((r) => r.replay.divergences.length > 0).length;
 const doneOnPass = s.pass.filter((r) => r.replay.done).length;
 const failing = s.fail.length;
 const caught = s.fail.filter((r) => r.replay.divergences.length > 0).length;
 return {
  passing,
  falseBlocked,
  falseBlockRate: passing > 0 ? Number((falseBlocked / passing).toFixed(4)) : 0,
  completionRateOnPass: passing > 0 ? Number((doneOnPass / passing).toFixed(4)) : 0,
  failing,
  caught,
  missedEnforcementRate: failing > 0 ? Number(((failing - caught) / failing).toFixed(4)) : 0,
 };
}

export function compareReplays(previous: readonly Set_[], next: readonly Set_[], regressedCases: string[], details: string[]): boolean {
 const before = regressedCases.length;
 for (const [i, prior] of previous.entries()) {
  const changed = next[i]!;
  for (const [j, { run, replay }] of prior.pass.entries()) {
   const proposed = changed.pass[j]!.replay;
   const newRefusal = newReplayRefusal(replay.divergences, proposed.divergences);
   if ((replay.done && !proposed.done) || proposed.divergences.length > replay.divergences.length || newRefusal) {
    regressedCases.push(scrubText(run.id));
    const position = newRefusal ? `, new refusal at ${newRefusal.kind} ${newRefusal.index}${newRefusal.step ? ` (${newRefusal.step})` : ""}` : "";
    details.push(scrubText(`${run.id}: passing case regressed (done=${replay.done}->${proposed.done}, divergences=${replay.divergences.length}->${proposed.divergences.length}${position})`));
   }
  }
  for (const [j, { run, replay }] of prior.fail.entries()) {
   if (replay.divergences.length > 0 && changed.fail[j]!.replay.divergences.length === 0) {
    regressedCases.push(scrubText(run.id));
    details.push(scrubText(`${run.id}: failing case lost enforcement catch`));
   }
  }
 }
 return regressedCases.length === before;
}

function inspectBrickRichness(files: Record<string, string>, report: SkillCompileReport): BrickRichness {
 const artifacts: PackArtifact[] = Object.entries(files).map(([path, content]) => ({ path, content }));
 const loaded = loadPackArtifacts(artifacts, report.profile.scope ?? "pack");
 const whenFlowGuardCount = loaded.reflexes.filter((r) => r.when.some((w) => w.kind === "flow")).length;
 let commaAndMatcherCount = 0;
 for (const r of loaded.reflexes) if (r.match.kind === "and") commaAndMatcherCount++;
 for (const f of loaded.flows) {
  if (f.start.event !== "parent" && f.start.match.kind === "and") commaAndMatcherCount++;
  for (const s of f.steps) if (s.act?.kind === "and") commaAndMatcherCount++;
 }
 const hasDirectorStack = loaded.flows.some((f) => f.start.event === "parent") && loaded.flows.some((f) => f.steps.some((s) => Boolean(s.run)));
 const hasSubagentFlowOrBind = loaded.flows.some((f) => f.when.some((w) => w.kind === "sub"))
  || loaded.reflexes.some((r) => r.when.some((w) => w.kind === "sub") || /reflex-bind:/i.test(r.body));
 const hasTtlCheckpoint = loaded.flows.some((f) => f.ttl !== undefined);
 const hasRedGreenRail = loaded.flows.some((f) => f.steps.some((s) => s.fail.length > 0 && s.ok.length > 0));
 const hasSourceRead = loaded.flows.some((f) => f.steps.some((s) => Boolean(s.source && s.read)));

 const flags = [
  loaded.flows.length > 0,
  whenFlowGuardCount > 0,
  commaAndMatcherCount > 0,
  hasDirectorStack,
  hasSubagentFlowOrBind,
  hasTtlCheckpoint,
  hasRedGreenRail,
  hasSourceRead,
 ];

 return {
  directivesHonoredCount: report.diagnostics.directivesHonored.length,
  hasFlow: loaded.flows.length > 0,
  stepCount: loaded.flows.reduce((a, f) => a + f.steps.length, 0),
  ruleCount: loaded.reflexes.length,
  whenFlowGuardCount,
  commaAndMatcherCount,
  hasDirectorStack,
  hasSubagentFlowOrBind,
  hasTtlCheckpoint,
  hasRedGreenRail,
  hasSourceRead,
  brickKinds: flags.filter(Boolean).length,
 };
}

function replayScoreFromMetrics(m: SplitMetrics): ReplayScoreSummary {
 return {
  passingRuns: m.passing,
  falseBlockedRuns: m.falseBlocked,
  falseBlockRate: m.falseBlockRate,
  completionRateOnPass: m.completionRateOnPass,
  failingRuns: m.failing,
  caughtFailingRuns: m.caught,
  missedEnforcementRate: m.missedEnforcementRate,
 };
}

function benchmarkSkillVariant(
 id: string,
 variant: "raw" | "upgraded" | "control",
 path: string,
 skillText: string,
 traces: readonly BenchmarkTrace[],
 state: ReflexState,
): SkillVariantBenchmark {
 const compiled = compileSkill(skillText, id, { mode: "deterministic", state });
 const artifacts: PackArtifact[] = Object.entries(compiled.files).map(([p, c]) => ({ path: p, content: c }));
 const loaded = loadPackArtifacts(artifacts, compiled.report.profile.scope ?? "pack");

 let flowCheckErrors = loaded.errors.length;
 let flowCheckWarnings = 0;
 if (loaded.flows.length > 0) {
  const checks = checkFlowInventory(loaded.flows);
  for (const [, chk] of checks) {
   flowCheckErrors += chk.errors.length;
   flowCheckWarnings += chk.warnings.length;
  }
 }
 const lintProblems = lintText(compiled.thinPointer || skillText, skillText).length;

 const toCases = (list: readonly BenchmarkTrace[]): TraceCase[] =>
  list.map((t) => ({
   id: t.id,
   area: "R4",
   host: t.host,
   split: t.split,
   expectedPass: t.expectedPass,
   prompt: t.prompt,
   events: t.events,
   isSub: t.isSub,
   bindText: t.bindText,
   checkStopOnEnd: t.host === "cc" && !t.isSub,
  }));

 const allCases = toCases(traces);
 const trainCases = allCases.filter((c) => c.split === "train");
 let currentAll = toSet(artifacts, allCases);
 const initialAllScore = scoreSplit(currentAll);
 const beforeSummary = replayScoreFromMetrics(initialAllScore);

 let ir: IR = structuredClone(compiled.ir);
 let curFiles = compiled.files;
 const opsApplied: string[] = [];
 let roundsRun = 0;
 let regressedPriorPass = false;
 const priorCleanPass = new Set(
  currentAll.pass.filter((r) => r.replay.divergences.length === 0 && r.replay.done).map((r) => r.run.id),
 );

 for (let r = 0; r < 3; r++) {
  const curArt: PackArtifact[] = Object.entries(curFiles).map(([p, c]) => ({ path: p, content: c }));
  const tr = toSet(curArt, trainCases.length > 0 ? trainCases : allCases);
  const { ir: nextIr, ops } = tuneOnce(ir, id, tr, { pruneNoOps: true });
  if (ops.length === 0) break;
  const nextCompiled = compileSkill(skillText, id, { mode: "ir", ir: nextIr, state, skipShadowSafety: true });
  if (!nextCompiled.report.admitted) break;
  const nextArt: PackArtifact[] = Object.entries(nextCompiled.files).map(([p, c]) => ({ path: p, content: c }));
  const nextAll = toSet(nextArt, allCases);
  for (const row of nextAll.pass) {
   if (priorCleanPass.has(row.run.id) && (row.replay.divergences.length > 0 || !row.replay.done)) {
    regressedPriorPass = true;
   }
  }
  if (regressedPriorPass || !compareReplays([currentAll], [nextAll], [], [])) break;
  currentAll = nextAll;
  for (const row of nextAll.pass) {
   if (row.replay.divergences.length === 0 && row.replay.done) priorCleanPass.add(row.run.id);
  }
  ir = nextIr;
  curFiles = nextCompiled.files;
  opsApplied.push(...ops);
  roundsRun++;
 }

 const afterSummary = replayScoreFromMetrics(scoreSplit(currentAll));
 const demotedOrRelaxed = opsApplied.filter((op) => op.startsWith("relax step") || op.startsWith("demote step")).length;

 return {
  id,
  variant,
  path,
  compile: {
   admitted: compiled.report.admitted,
   coveragePct: compiled.report.diagnostics.coveragePct,
   lineCoveragePct: compiled.report.diagnostics.lineCoveragePct,
   observableStepCount: compiled.report.diagnostics.observableStepCount,
   totalStepCount: compiled.report.diagnostics.totalStepCount,
   unobservableSteps: compiled.report.diagnostics.unobservableSteps.length,
   inlineConditionalRisks: compiled.report.diagnostics.inlineConditionalRisks.length,
   residualRatio: compiled.report.diagnostics.residualRatio,
   originalTokensEst: compiled.report.diagnostics.originalTokensEst,
   pointerTokensEst: compiled.report.diagnostics.pointerTokensEst,
   tokenSavingsEstPct: compiled.report.diagnostics.tokenSavingsEstPct,
   withinBudget: compiled.report.thinPointer?.withinBudget ?? true,
  },
  cleanliness: {
   flowCheckErrors,
   flowCheckWarnings,
   lintProblems,
   shadowPass1Interference: compiled.report.shadowSafety?.pass1InterferenceCount ?? 0,
   shadowPass2Done: compiled.report.shadowSafety?.pass2Done ?? false,
  },
  bricks: inspectBrickRichness(compiled.files, compiled.report),
  replay: beforeSummary,
  tuning: {
   roundsRun,
   opsApplied,
   before: beforeSummary,
   after: afterSummary,
   delta: {
    falseBlockRate: Number((afterSummary.falseBlockRate - beforeSummary.falseBlockRate).toFixed(4)),
    completionRateOnPass: Number((afterSummary.completionRateOnPass - beforeSummary.completionRateOnPass).toFixed(4)),
    missedEnforcementRate: Number((afterSummary.missedEnforcementRate - beforeSummary.missedEnforcementRate).toFixed(4)),
    stepsDemotedOrRelaxed: demotedOrRelaxed,
   },
   regressedPriorPass,
  },
 };
}

const PRIVATE_POSIX_HOME = /(?:\\?\/)(?:Users|home)(?:\\?\/)[^\s"'<>)|;,]+/g;
const PRIVATE_WIN_HOME = /[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[^\s"'<>)|;,]+/gi;

export function scrubText(text: string): string {
 return scrub(text)
  .replace(PRIVATE_POSIX_HOME, "[redacted-path]")
  .replace(PRIVATE_WIN_HOME, "[redacted-path]");
}

function scrubAndTruncate(text: string, maxLen = 80): string {
 const firstLine = scrubText(text).split(/\r?\n/)[0] ?? "";
 if (firstLine.length <= maxLen) return firstLine;
 let cut = maxLen;
 for (const m of firstLine.matchAll(/\[redacted(?:-path)?\]/g)) {
  const start = m.index ?? 0;
  const end = start + m[0].length;
  if (start < maxLen && end > maxLen) {
   cut = start;
   break;
  }
 }
 return firstLine.slice(0, cut).trimEnd();
}

function whichCmd(name: string): string | undefined {
 const pathEnv = process.env.PATH ?? "";
 // Windows cannot execute an extensionless file (an npm `sh` shim); only real executables and batch shims count.
 const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
 for (const dir of pathEnv.split(process.platform === "win32" ? ";" : ":")) {
  if (!dir) continue;
  for (const ext of exts) {
   const cand = join(dir, `${name}${ext}`);
   if (existsSync(cand)) return cand;
  }
 }
 return undefined;
}

function probeLiveHost(host: "cc" | "omp", repoRoot: string): LiveHostResult {
 const name = host === "cc" ? "claude" : "omp";
 const bin = whichCmd(name);
 if (!bin) return { status: "unavailable", reason: `${name} CLI not available` };
 const dir = mkdtempSync(join(tmpdir(), "reflex-live-probe-"));
 try {
  const home = join(dir, "reflex-home");
  const osHome = join(dir, "os-home");
  const cwd = join(dir, "project");
  const agentDir = join(dir, "omp-agent");
  const pack = join(home, "packs", "probe");
  for (const d of [osHome, cwd, agentDir, pack]) mkdirSync(d, { recursive: true });
  const bundle = join(dir, host === "cc" ? "reflex-cc.js" : "reflex.js");
  const build = spawnSync(process.execPath, [
   "build", host === "cc" ? "src/claude-code/main.ts" : "src/omp/index.ts",
   "--outfile", bundle, "--target", host === "cc" ? "node" : "bun",
   ...(host === "omp" ? ["--external", "@oh-my-pi/*"] : []),
  ], { cwd: repoRoot, timeout: 20_000, windowsHide: true });
  if (build.error || build.status !== 0) {
   return { status: "unavailable", reason: "building current Reflex source failed", exitCode: build.status ?? undefined };
  }
  const id = `probe-${randomUUID()}`;
  writeFileSync(join(pack, `${id}.md`), `---\non: prompt\nmatch: ${id}\nstate: active\ndo: inject\n---\nRespond with OK only.\n`);
  const prompt = `${id}: Reply with OK only.`;
  const settings = join(dir, "settings.json");
  if (host === "cc") writeFileSync(settings, claudeSettingsSnippet(bundle));
  const args = host === "cc"
   ? ["-p", prompt, "--settings", settings, "--setting-sources", "project", "--tools", "", "--output-format", "json", "--max-turns", "1"]
   : ["-p", "--no-title", "--no-lsp", "--no-tools", "--no-skills", "--no-rules", "--no-extensions", "-e", bundle,
    "--model", process.env.SMOKE_MODEL ?? "google/gemini-2.5-flash", prompt];
  const env = probeBaseEnv(osHome, {
   REFLEX_HOME: home, USERPROFILE: osHome, XDG_CONFIG_HOME: osHome, XDG_DATA_HOME: osHome, XDG_STATE_HOME: osHome, XDG_CACHE_HOME: osHome,
   CLAUDE_CONFIG_DIR: osHome, PI_CODING_AGENT_DIR: agentDir,
   TMP: osHome, TEMP: osHome, TMPDIR: osHome,
  });
  const hostEnvKeys = host === "omp" ? ["GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY"] : [];
  for (const key of ["SystemRoot", "PATHEXT", ...hostEnvKeys]) {
   if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  // A batch shim (npm's `claude.cmd`) only runs through cmd.exe; the args are fixed probe text and paths, never `"`.
  const batch = /\.(?:cmd|bat)$/i.test(bin);
  const run = batch
   ? spawnSync([bin, ...args].map((a) => `"${a}"`).join(" "), { env, cwd, shell: true, timeout: 25_000, killSignal: "SIGKILL", windowsHide: true })
   : spawnSync(bin, args, { env, cwd, timeout: 25_000, killSignal: "SIGKILL", windowsHide: true });
  if (run.error || run.status !== 0) {
   return { status: "unavailable", reason: `${name} probe did not complete successfully`, exitCode: run.status ?? undefined };
  }
  const fired = readReflexLog(home).some((row) =>
   row.kind === "fired" && row.reflex === id && row.event === "prompt" && row.action === "inject" && row.shadow === false && row.delivered === true);
  return fired
   ? { status: "ok", reason: `${name} delivered the Reflex probe prompt rule`, exitCode: 0 }
   : { status: "unavailable", reason: `${name} exited without a delivered Reflex fired log`, exitCode: 0 };
 } catch {
  return { status: "unavailable", reason: `${name} probe setup or evidence read failed` };
 } finally {
  rmSync(dir, { recursive: true, force: true });
 }
}

export function serializeReport(rep: RecursiveTuneReport): string {
 const outputs = new Set([rep.flowPath, rep.outputFlow, rep.finalFlow, rep.tunedFlow, rep.reportJsonPath, rep.reportMarkdownPath, ...rep.tunedFiles]);
 return JSON.stringify(rep, (_key: string, value: unknown) => {
  if (typeof value !== "string") return value;
  const safe = scrubText(value);
  return safe !== value && outputs.has(value) && isAbsolute(value)
   ? scrubText(relative(process.cwd(), value))
   : safe;
 }, 2) + "\n";
}

export function renderMarkdown(rep: RecursiveTuneReport): string {
 const lines: string[] = [
  "# Reflex Recursive Tune & Benchmark Report",
  "",
  `- State: \`${rep.state}\``,
  `- Tuned Flow: ${rep.tunedFlow === undefined ? "not emitted" : `\`${scrubText(rep.tunedFlow)}\``}`,
  `- Converged: \`${rep.summary.converged}\` (${rep.summary.totalRounds} round(s))`,
  `- False-Block Rate: \`${rep.summary.initialFalseBlockRate}\` -> \`${rep.summary.finalFalseBlockRate}\``,
  `- Completion Rate (Pass): \`${rep.summary.initialCompletionRate}\` -> \`${rep.summary.finalCompletionRate}\``,
  `- Missed Enforcement Rate: \`${rep.summary.initialMissedEnforcementRate}\` -> \`${rep.summary.finalMissedEnforcementRate}\``,
  `- Zero Regressions: \`${rep.summary.zeroRegressions}\``,
  ...(rep.targetedCorpus ? [
   `- Labelled corpus: ${rep.targetedCorpus.passing} passing, ${rep.targetedCorpus.failing} failing; ${rep.targetedCorpus.skipped} skipped (${rep.targetedCorpus.unknown} unknown verdict)`,
  ] : []),
  ...(rep.targetedCorpus ? rep.iterations[0]?.feedback
   .filter((item) => item.kind === "pack-refused")
   .map((item) => `- Pack refused: ${item.detail}`) ?? [] : []),
  "",
  "## Iterations",
  "",
  "| Round | Train FalseBlock | Train Completion | Train Missed | Holdout FalseBlock | Holdout Completion | Ops | Regression |",
  "|---:|---:|---:|---:|---:|---:|---:|---|",
  ...rep.iterations.map((it) =>
   `| ${it.round} | ${it.train.falseBlockRate} | ${it.train.completionRateOnPass} | ${it.train.missedEnforcementRate} | ${it.holdout.falseBlockRate} | ${it.holdout.completionRateOnPass} | ${it.tuningDeltas.length} | ${it.regressionCheck.passed ? "PASS" : "FAIL"} |`,
  ),
  "",
  ...(rep.targetedCorpus ? ["R1–R5 area verification was not run (targeted mode)."] : [
   "## R1–R5 Area Verification",
   "",
   "| Area | Scenario | Cases | Passed | FalseBlocks | Caught/Fail | FlowCheck Errors |",
   "|---|---|---:|---:|---:|---:|---:|",
   ...rep.areaCoverage.map((a) =>
    `| ${a.area} | ${a.name} | ${a.cases} | ${a.passedCases} | ${a.falseBlockedRuns}/${a.passingRuns} | ${a.caughtFailingRuns}/${a.failingRuns} | ${a.flowCheckErrors} |`,
   ),
  ]),
 ];

 if (rep.skillBenchmark) {
  const agg = rep.skillBenchmark.aggregate;
  lines.push(
   "",
   "## Raw vs Reflex-Grade Upgraded Skill Benchmark",
   "",
   `- Pairs benchmarked: \`${agg.pairCount}\` (+ control \`reflex-behavior-studio\`)`,
   `- Avg Step Coverage: \`${agg.rawAvgCoveragePct}%\` -> \`${agg.upgradedAvgCoveragePct}%\` (+${agg.coverageGainPct}%)`,
   `- Unobservable Steps: \`${agg.rawTotalUnobservableSteps}\` -> \`${agg.upgradedTotalUnobservableSteps}\``,
   `- Inline Conditional Risks: \`${agg.rawTotalInlineRisks}\` -> \`${agg.upgradedTotalInlineRisks}\``,
   `- Avg Brick Kinds: \`${agg.rawAvgBrickKinds}\` -> \`${agg.upgradedAvgBrickKinds}\``,
   `- Avg False-Block Rate: \`${agg.rawAvgFalseBlockRate}\` -> \`${agg.upgradedAvgFalseBlockRate}\``,
   `- Avg Missed Enforcement Rate: \`${agg.rawAvgMissedEnforcementRate}\` -> \`${agg.upgradedAvgMissedEnforcementRate}\``,
   "",
   "| Skill | Raw Cov% | Upgraded Cov% | Raw Bricks | Upgraded Bricks | Raw Missed | Upgraded Missed | Raw FalseBlock | Upgraded FalseBlock |",
   "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
   ...rep.skillBenchmark.pairs.map((p) =>
    `| ${p.id} | ${p.raw.compile.coveragePct}% | ${p.upgraded.compile.coveragePct}% | ${p.raw.bricks.brickKinds} | ${p.upgraded.bricks.brickKinds} | ${p.raw.replay.missedEnforcementRate} | ${p.upgraded.replay.missedEnforcementRate} | ${p.raw.replay.falseBlockRate} | ${p.upgraded.replay.falseBlockRate} |`,
   ),
  );
 }

 lines.push(
  "",
  "## Live Host Probes",
  "",
  `- Claude Code: \`${rep.liveHosts.cc.status}\` (${scrubText(rep.liveHosts.cc.reason)})`,
  `- OMP: \`${rep.liveHosts.omp.status}\` (${scrubText(rep.liveHosts.omp.reason)})`,
  "",
 );
 return scrubText(lines.join("\n"));
}

const probeBaseEnv = (osHome: string, extra: Record<string, string>): NodeJS.ProcessEnv => {
 const keep = ["PATH", "LANG", "TERM", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"];
 const env: NodeJS.ProcessEnv = { HOME: osHome };
 for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
 return { ...env, ...extra };
};

const readReflexLog = (home: string): Record<string, unknown>[] => {
 const dir = join(home, "log");
 return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".jsonl")).flatMap((f) => parseJsonlLines(readFileSync(join(dir, f), "utf8"))) : [];
};

const parseJsonlLines = (s: string): Record<string, unknown>[] =>
 s.replace(/^\uFEFF/, "").split(/\r?\n/).flatMap((l) => {
  try {
   const row: unknown = JSON.parse(l);
   return isObj(row) && !Array.isArray(row) ? [row] : [];
  } catch { return []; }
 });

function resolveSessionsRoot(input: string): string {
 const p = input.startsWith("~/") ? join(homedir(), input.slice(2)) : input;
 if (existsSync(p)) return statSync(p).isFile() ? dirname(p) : p;
 const parts = p.split(/[\\/]/);
 const cut = parts.findIndex((x) => /[*?[]/.test(x));
 if (cut < 0) return dirname(p);
 return parts.slice(0, cut).join("/") || (p.startsWith("/") ? "/" : ".");
}

function readSessionVerdict(sessionFile: string): boolean | undefined {
 const resultFile = join(dirname(sessionFile), "result.json");
 if (!existsSync(resultFile)) return undefined;
 try {
  const parsed = JSON.parse(readFileSync(resultFile, "utf8")) as unknown;
  if (!isObj(parsed)) return undefined;
  if (isObj(parsed.score) && typeof parsed.score.correct === "boolean") return parsed.score.correct;
  if (typeof parsed.correct === "boolean") return parsed.correct;
 } catch {
  // ignore malformed result.json
 }
 return undefined;
}

function loadTargetedRuns(
 dir: string, source: "runs" | "sessions", promptText: string, seen: Set<string>,
 corpus: NonNullable<RecursiveTuneReport["targetedCorpus"]>,
): TraceCase[] {
 const skip = (id: string, reason: string, unknown = false) => {
  corpus.skipped++;
  if (unknown) corpus.unknown++;
  corpus.skippedCases.push({ id: scrubText(id), reason });
 };
 const resultsFile = join(dir, "results.jsonl");
 const out: TraceCase[] = [];
 const add = (id: string, traceFile: string, pass: boolean, tc: Omit<TraceCase, "id" | "area" | "split" | "expectedPass">) => {
  if (!tc.events.some((event) => typeof event.type === "string")) return skip(id, "empty or malformed transcript");
  const identity = realpathSync(traceFile);
  if (seen.has(identity)) return skip(id, "duplicate transcript");
  seen.add(identity);
  corpus[pass ? "passing" : "failing"]++;
  out.push({ ...tc, id, area: "R6", split: "train", expectedPass: pass });
 };
 if (existsSync(resultsFile)) {
  const rows = parseJsonlLines(readFileSync(resultsFile, "utf8"));
  const traceRoot = join(dir, "runs");
  for (const [i, r] of rows.entries()) {
   const id = `${source}/${typeof r?.id === "string" && r.id ? r.id : `row-${i + 1}`}`;
   if (typeof r?.pass !== "boolean") { skip(id, "no explicit pass/fail in results.jsonl", true); continue; }
   if (r.error || typeof r.id !== "string" || !r.id) { skip(id, "invalid or errored result row"); continue; }
   const traceFile = resolve(traceRoot, `${r.id}.jsonl`);
   const rel = relative(traceRoot, traceFile);
   if (isAbsolute(rel) || rel.startsWith(`..${sep}`) || !existsSync(traceFile) || !statSync(traceFile).isFile()) {
    skip(id, "missing transcript"); continue;
   }
   const canonical = relative(realpathSync(traceRoot), realpathSync(traceFile));
   if (isAbsolute(canonical) || canonical.startsWith(`..${sep}`)) { skip(id, "missing transcript"); continue; }
   add(id, traceFile, r.pass, {
    host: "cc",
    prompt: typeof r.prompt === "string" ? r.prompt : promptText,
    events: parseJsonlLines(readFileSync(traceFile, "utf8")),
    checkStopOnEnd: false,
   });
  }
  return out;
 }

 const rootDir = resolveSessionsRoot(dir);
 for (const f of findOmpSessions(dir)) {
  const id = `${source}/${relative(rootDir, f).replace(/\\/g, "/").replace(/\.jsonl$/, "")}`;
  const resultCorrect = readSessionVerdict(f);
  if (resultCorrect === undefined) { skip(id, "no explicit correct verdict in result.json", true); continue; }
  const events = parseJsonlLines(readFileSync(f, "utf8"));
  const isOmp = events.some((e) => e.type === "message" || e.type === "session_init");
  const isSub = events.some((e) => e.type === "session_init" || (typeof e.agent_id === "string" && e.agent_id.length > 0));
  const user = events.find((e) => isObj(e.message) && (isOmp ? e.type === "message" && e.message.role === "user" : e.type === "user") && typeof e.message.content === "string");
  const derivedPrompt = promptText || (user?.message as { content?: string } | undefined)?.content || "";
  add(id, f, resultCorrect, {
   host: isOmp ? "omp" : "cc", prompt: derivedPrompt, events, isSub, checkStopOnEnd: false,
   ...(isOmp ? { resultOrder: readOmpResultOrder(f) } : {}),
  });
 }
 return out;
}

function escapeTopLevelCommasInCondition(cond: string): string {
 const tilde = cond.indexOf("~");
 if (tilde <= 0) return cond;
 const prefix = cond.slice(0, tilde + 1);
 const body = cond.slice(tilde + 1);
 if (!body.includes(",")) return cond;
 let out = "";
 let depth = 0;
 let i = 0;
 while (i < body.length) {
  const c = body[i]!;
  if (c === "\\") {
   out += body.slice(i, i + 2);
   i += 2;
   continue;
  }
  if (c === "[") {
   let j = i + 1;
   if (body[j] === "^") j++;
   if (body[j] === "]") j++;
   while (j < body.length && body[j] !== "]") {
    if (body[j] === "\\") j += 2;
    else j++;
   }
   const end = j < body.length ? j + 1 : body.length;
   out += body.slice(i, end);
   i = end;
   continue;
  }
  if (c === "(") {
   depth++;
   out += c;
   i++;
   continue;
  }
  if (c === ")") {
   if (depth > 0) depth--;
   out += c;
   i++;
   continue;
  }
  if (c === "{") {
   const q = /^\{\d+,\d*\}/.exec(body.slice(i));
   if (q) {
    out += q[0];
    i += q[0].length;
    continue;
   }
  }
  if (c === "," && depth === 0) {
   out += "\\,";
   i++;
   continue;
  }
  out += c;
  i++;
 }
 return prefix + out;
}

const SAFE_WRAPPER_HEADS = new Set(["env", "command", "nohup", "time", "nice", "exec"]);
const BLOCKED_WRAPPER_HEADS = new Set(["sudo", "doas", "timeout", "stdbuf", "setsid", "chroot", "ionice", "taskset", "chrt"]);
const WRAPPER_HEADS = new Set([...SAFE_WRAPPER_HEADS, ...BLOCKED_WRAPPER_HEADS]);
const DESTRUCTIVE_CMDS = new Set([
 "rm", "rmdir", "unlink", "shred", "mv", "cp", "install", "chmod", "chown", "chgrp",
 "ln", "mkdir", "mktemp", "touch", "truncate", "dd", "tee", "kill", "pkill", "killall",
 "sudo", "su", "doas", "timeout", "stdbuf", "setsid", "chroot", "ionice", "taskset", "chrt", "xargs",
 "bash", "sh", "dash", "ksh", "ash", "zsh", "fish", "pwsh", "powershell", "cmd",
 "npx", "pnpx", "bunx", "uvx",
 "pipx", "poetry", "pdm", "hatch", "rye", "deno", "tsx", "ts-node", "php", "lua",
 "make", "cmake", "ninja", "just", "rake",
 "eval", "source", "curl", "wget", "scp", "rsync", "sftp", "ssh",
]);
const SUBCOMMAND_WIDEN_TOOLS = new Set([
 "git", "gh", "docker", "npm", "pnpm", "yarn", "bun",
 "cargo", "pip", "uv", "terraform", "kubectl", "helm",
]);
const NPM_SAFE_TOP_SUBS = new Set([
 "test", "t", "ls", "list", "ll", "la", "view", "info", "show", "v",
 "search", "s", "se", "find", "outdated", "explain", "why", "doctor",
 "ping", "whoami", "prefix", "root", "bin", "bugs", "docs", "home", "repo", "help",
]);
const NPM_SAFE_GROUPS: Record<string, ReadonlySet<string>> = {
 config: new Set(["list", "ls", "get"]),
 pkg: new Set(["get"]),
 cache: new Set(["ls"]),
 "dist-tag": new Set(["ls"]),
 owner: new Set(["ls"]),
 team: new Set(["ls"]),
 access: new Set(["get", "ls", "list"]),
 profile: new Set(["get"]),
 token: new Set(["list"]),
 org: new Set(["ls"]),
 hook: new Set(["ls"]),
};
const PNPM_SAFE_TOP_SUBS = new Set([
 "test", "t", "typecheck", "check", "lint", "ls", "list", "why", "outdated",
 "view", "info", "show", "root", "bin", "whoami", "ping", "help",
]);
const PNPM_SAFE_GROUPS: Record<string, ReadonlySet<string>> = {
 config: new Set(["list", "ls", "get"]),
 env: new Set(["list", "ls"]),
 store: new Set(["status", "path"]),
 licenses: new Set(["list"]),
};
const YARN_SAFE_TOP_SUBS = new Set([
 "test", "list", "ls", "info", "why", "outdated", "check", "bin", "help", "versions",
]);
const YARN_SAFE_GROUPS: Record<string, ReadonlySet<string>> = {
 config: new Set(["list", "get"]),
 licenses: new Set(["list"]),
};
const BUN_SAFE_TOP_SUBS = new Set(["test", "info", "outdated", "why"]);
const BUN_SAFE_GROUPS: Record<string, ReadonlySet<string>> = {
 pm: new Set(["ls", "bin", "whoami", "hash", "hash-string"]),
};
const CARGO_SAFE_TOP_SUBS = new Set([
 "test", "check", "clippy", "doc", "metadata", "tree", "verify-project",
 "locate-project", "pkgid", "read-manifest", "search", "version", "help",
]);
const PIP_SAFE_TOP_SUBS = new Set([
 "list", "show", "check", "freeze", "inspect", "search", "index", "debug", "help", "hash",
]);
const PIP_SAFE_GROUPS: Record<string, ReadonlySet<string>> = {
 cache: new Set(["list", "info", "dir"]),
 config: new Set(["list", "get"]),
};
const UV_SAFE_TOP_SUBS = new Set(["version", "help", "tree"]);
const UV_SAFE_GROUPS: Record<string, ReadonlySet<string>> = {
 python: new Set(["list", "find"]),
 tool: new Set(["list", "dir"]),
 cache: new Set(["dir"]),
};
const TERRAFORM_SAFE_TOP_SUBS = new Set([
 "version", "validate", "show", "output", "graph",
]);
const TERRAFORM_SAFE_GROUPS: Record<string, ReadonlySet<string>> = {
 state: new Set(["list", "show"]),
 workspace: new Set(["list", "show"]),
};
const KUBECTL_SAFE_TOP_SUBS = new Set([
 "get", "describe", "logs", "top", "explain", "api-resources", "api-versions",
 "diff", "version", "events", "wait",
]);
const KUBECTL_SAFE_GROUPS: Record<string, ReadonlySet<string>> = {
 config: new Set(["view", "get-contexts", "get-clusters", "get-users", "current-context"]),
 auth: new Set(["can-i", "whoami"]),
 rollout: new Set(["status", "history"]),
};
const HELM_SAFE_TOP_SUBS = new Set([
 "list", "ls", "status", "history", "lint", "verify", "version", "env",
]);
const HELM_SAFE_GROUPS: Record<string, ReadonlySet<string>> = {
 get: new Set(["all", "hooks", "manifest", "notes", "values", "metadata"]),
 show: new Set(["all", "chart", "crds", "readme", "values"]),
 search: new Set(["hub", "repo"]),
 repo: new Set(["list"]),
 plugin: new Set(["list"]),
};
const DOCKER_READ_ONLY_SUBS = new Set([
 "ps", "images", "version", "info", "inspect", "logs", "stats", "top", "port", "diff", "history", "search",
]);
const DOCKER_READ_ONLY_GROUPS: Record<string, ReadonlySet<string>> = {
 container: new Set(["ls", "list", "ps", "inspect", "logs", "stats", "top", "port", "diff"]),
 image: new Set(["ls", "list", "inspect", "history"]),
 volume: new Set(["ls", "list", "inspect"]),
 network: new Set(["ls", "list", "inspect"]),
 service: new Set(["ls", "list", "ps", "inspect", "logs"]),
 stack: new Set(["ls", "list", "ps", "services"]),
};
const GH_READ_ONLY_SUB2 = new Set(["list", "view", "status", "checks", "diff"]);
const GH_READ_ONLY_TOP = new Set(["status", "search", "version"]);
const GH_READ_ONLY_SUB2_WATCH = new Set(["list", "view", "watch"]);
const GH_READ_ONLY_GROUPS: Record<string, ReadonlySet<string>> = {
 pr: GH_READ_ONLY_SUB2,
 issue: GH_READ_ONLY_SUB2,
 release: GH_READ_ONLY_SUB2,
 repo: GH_READ_ONLY_SUB2,
 run: GH_READ_ONLY_SUB2_WATCH,
 workflow: GH_READ_ONLY_SUB2_WATCH,
 gist: GH_READ_ONLY_SUB2_WATCH,
 cache: GH_READ_ONLY_SUB2_WATCH,
 label: GH_READ_ONLY_SUB2_WATCH,
 auth: new Set(["status"]),
};
const GIT_READ_ONLY_SUBS = new Set([
 "status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "describe",
 "blame", "shortlog", "cat-file", "for-each-ref", "check-ignore",
 "check-attr", "grep", "count-objects", "version",
]);
const READ_ONLY_CMDS = new Set([
 "ls", "dir", "pwd", "echo", "printf", "cat", "head", "tail", "wc", "stat", "file",
 "which", "where", "whereis", "type", "uname", "whoami", "id", "date",
 "rg", "grep", "egrep", "fgrep", "ag", "fd", "tree", "readlink", "realpath",
 "basename", "dirname", "true", "false",
]);
const FILE_ARG_READ_ONLY_CMDS = new Set([
 "cat", "head", "tail", "wc", "stat", "file",
 "rg", "grep", "egrep", "fgrep", "ag", "fd", "readlink", "realpath",
]);
const SAFE_COMMAND_HEAD_RE = /^[A-Za-z0-9_.-]+$/;
const SAFE_LITERAL_TOKEN_RE = /^[A-Za-z0-9_.][A-Za-z0-9_./-]*$/;

function escCmdToken(s: string): string {
 return esc(s).replace(/,/g, "\\,");
}

function splitSafeFlagFreeTokens(rawCmd: string): string[] | undefined {
 const trimmed = rawCmd.trim();
 if (!trimmed || /[^\S \t]/.test(rawCmd)) return undefined;
 const tokens = trimmed.split(/[ \t]+/);
 if (tokens.length === 0) return undefined;
 if (!SAFE_COMMAND_HEAD_RE.test(tokens[0]!)) return undefined;
 for (const tok of tokens) {
  if (!SAFE_LITERAL_TOKEN_RE.test(tok) || tok.includes("..")) return undefined;
 }
 return tokens;
}

function cmdName(tok: string): string {
 if (tok.startsWith("-")) return tok.toLowerCase();
 return (tok.split(/[\\/]/).pop() ?? tok).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
}

function canonicalToolFamily(tokOrName: string): string {
 const base = cmdName(tokOrName);
 if (/^(?:pythonw?|pypy)(?:\d+(?:\.\d+)*t?)?$/.test(base) || /^py(?:\d+(?:\.\d+)*)?$/.test(base)) return "python";
 if (/^pip(?:\d+(?:\.\d+)*)?$/.test(base)) return "pip";
 if (/^node(?:js)?(?:\d+(?:\.\d+)*)?$/.test(base)) return "node";
 if (/^ruby(?:\d+(?:\.\d+)*)?$/.test(base)) return "ruby";
 if (/^bun(?:\d+(?:\.\d+)*)?$/.test(base)) return "bun";
 if (/^perl(?:\d+(?:\.\d+)*)?$/.test(base)) return "perl";
 if (/^(?:[gmn]?awk)(?:\d+(?:\.\d+)*)?$/.test(base)) return "awk";
 if (/^(?:g|bsd)?tar$/.test(base)) return "tar";
 if (/^[efz]?grep$/.test(base)) return "grep";
 if (base === "tofu") return "terraform";
 return base;
}

function isGroupedSubcommandSafe(
 sub: string | undefined,
 sub2: string | undefined,
 topAllow: ReadonlySet<string>,
 groupAllow: Record<string, ReadonlySet<string>>,
): boolean {
 if (!sub) return false;
 if (topAllow.has(sub)) return true;
 const g = groupAllow[sub];
 return Boolean(g && sub2 && g.has(sub2));
}

export function isUnsafeToWidenCommand(rawCmd: string): boolean {
 if (STATE_CHANGING.test(rawCmd)) return true;
 const tokens = splitSafeFlagFreeTokens(rawCmd);
 if (!tokens) return true;
 const cmd = canonicalToolFamily(tokens[0]!);
 if (!cmd || WRAPPER_HEADS.has(cmd) || DESTRUCTIVE_CMDS.has(cmd)) return true;
 const [, sub, sub2] = tokens;

 if (SUBCOMMAND_WIDEN_TOOLS.has(cmd)) {
  if (!sub) return true;
  if (cmd === "git") {
   if (sub === "stash") return (sub2 !== "list" && sub2 !== "show") || tokens.length !== 3;
   if (sub === "remote") return sub2 !== "show" || tokens.length > 4;
   if (sub === "branch" || sub === "tag" || sub === "config") return true;
   if (sub === "grep" && tokens.length < 3) return true;
   return !GIT_READ_ONLY_SUBS.has(sub);
  }
  if (cmd === "gh") {
   if (GH_READ_ONLY_GROUPS[sub]) return !sub2 || !GH_READ_ONLY_GROUPS[sub]!.has(sub2);
   return !GH_READ_ONLY_TOP.has(sub);
  }
  if (cmd === "docker") {
   if (DOCKER_READ_ONLY_GROUPS[sub]) return !sub2 || !DOCKER_READ_ONLY_GROUPS[sub]!.has(sub2);
   return !DOCKER_READ_ONLY_SUBS.has(sub);
  }
  if (cmd === "npm" || cmd === "pnpm" || cmd === "yarn") {
   if (sub === "audit") return tokens.length !== 2;
   const topAllow = cmd === "npm" ? NPM_SAFE_TOP_SUBS : cmd === "pnpm" ? PNPM_SAFE_TOP_SUBS : YARN_SAFE_TOP_SUBS;
   const groupAllow = cmd === "npm" ? NPM_SAFE_GROUPS : cmd === "pnpm" ? PNPM_SAFE_GROUPS : YARN_SAFE_GROUPS;
   return !isGroupedSubcommandSafe(sub, sub2, topAllow, groupAllow);
  }
  if (cmd === "bun") return !isGroupedSubcommandSafe(sub, sub2, BUN_SAFE_TOP_SUBS, BUN_SAFE_GROUPS);
  if (cmd === "cargo") return !CARGO_SAFE_TOP_SUBS.has(sub);
  if (cmd === "pip") return !isGroupedSubcommandSafe(sub, sub2, PIP_SAFE_TOP_SUBS, PIP_SAFE_GROUPS);
  if (cmd === "uv") {
   if (sub === "pip") return !isGroupedSubcommandSafe(sub2, tokens[3], PIP_SAFE_TOP_SUBS, PIP_SAFE_GROUPS);
   return !isGroupedSubcommandSafe(sub, sub2, UV_SAFE_TOP_SUBS, UV_SAFE_GROUPS);
  }
  if (cmd === "terraform") {
   if (sub === "plan") return tokens.length !== 2;
   if (sub === "providers") return !(tokens.length === 2 || (sub2 === "schema" && tokens.length === 3));
   return !isGroupedSubcommandSafe(sub, sub2, TERRAFORM_SAFE_TOP_SUBS, TERRAFORM_SAFE_GROUPS);
  }
  if (cmd === "kubectl") {
   if (sub === "cluster-info") return tokens.length !== 2;
   return !isGroupedSubcommandSafe(sub, sub2, KUBECTL_SAFE_TOP_SUBS, KUBECTL_SAFE_GROUPS);
  }
  if (cmd === "helm") return !isGroupedSubcommandSafe(sub, sub2, HELM_SAFE_TOP_SUBS, HELM_SAFE_GROUPS);
  return true;
 }

 if (READ_ONLY_CMDS.has(cmd)) {
  if (FILE_ARG_READ_ONLY_CMDS.has(cmd) && tokens.length < 2) return true;
  return false;
 }

 return true;
}

export function isUnsafeWideningBase(cmdBase: string, rawCmd?: string): boolean {
 if (isUnsafeToWidenCommand(cmdBase)) return true;
 if (rawCmd !== undefined && isUnsafeToWidenCommand(rawCmd)) return true;
 return false;
}

function isReadOnlyInspectionCommand(rawCmd: string): boolean {
 if (isUnsafeToWidenCommand(rawCmd)) return false;
 const tokens = splitSafeFlagFreeTokens(rawCmd);
 if (!tokens) return false;
 const cmd = canonicalToolFamily(tokens[0]!);
 if (READ_ONLY_CMDS.has(cmd)) return true;
 if (cmd === "git") {
  const sub = tokens[1];
  const sub2 = tokens[2];
  if (!sub) return false;
  if (GIT_READ_ONLY_SUBS.has(sub)) return true;
  if (sub === "remote" && sub2 === "show") return true;
  if (sub === "stash" && (sub2 === "list" || sub2 === "show")) return true;
 }
 return false;
}

function buildExactCommandAlt(rawCmd: string): string {
 const tokens = splitSafeFlagFreeTokens(rawCmd) ?? rawCmd.trim().split(/[ \t]+/).filter(Boolean);
 return `^${tokens.map(escCmdToken).join("[ \\t]+")}$`;
}

function mergeWidenedCommandSource(existingSource: string, rawCmd: string): string | undefined {
 const widened = `(?:${existingSource}|${buildExactCommandAlt(rawCmd)})`;
 return widened.length <= 300 ? widened : undefined;
}

function widenStepActInFlowText(
 flowText: string,
 stepName: string,
 stepDef: { act?: import("../types.ts").FlowMatcher; read?: true; run?: string; terminal?: string },
 rawCmd: string,
 tool: string,
): string | undefined {
 if (stepDef.terminal || stepDef.run || stepDef.read || !stepDef.act) return undefined;
 if (stepDef.act.kind !== "regex" && stepDef.act.kind !== "and") return undefined;
 if (isUnsafeToWidenCommand(rawCmd)) return undefined;

 const lines = flowText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
 if (lines[0]?.trim() !== "---") return undefined;
 let close = -1;
 for (let i = 1; i < lines.length; i++) {
  if (lines[i]!.trim() === "---") { close = i; break; }
 }
 if (close < 0) return undefined;

 let secStart = -1;
 let secEnd = lines.length;
 for (let i = close + 1; i < lines.length; i++) {
  const h = /^##\s+(.+?)\s*$/.exec(lines[i]!);
  if (!h) continue;
  if (secStart >= 0) { secEnd = i; break; }
  if (h[1] === stepName) secStart = i;
 }
 if (secStart < 0) return undefined;

 let headerEnd = secEnd;
 for (let i = secStart + 1; i < secEnd; i++) {
  const line = lines[i]!;
  if (line.trim() === "") continue;
  if (!/^(when|act|read|source|sets|ok|fail|recap|terminal|run|owner|force)\s*:\s*(.*)$/.test(line)) {
   headerEnd = i;
   break;
  }
 }

 const actIdx = lines.slice(secStart + 1, headerEnd).findIndex((l) => /^act\s*:/.test(l));
 if (actIdx < 0) return undefined;
 const actLineIndex = secStart + 1 + actIdx;
 const actMatch = /^(act\s*:\s*)(.*)$/.exec(lines[actLineIndex]!);
 if (!actMatch) return undefined;
 const actPrefix = actMatch[1]!;
 const actRaw = actMatch[2]!.trim();

 let newActValue: string;
 let priorOkGuards: string[] = [];
 let priorCmdGuard: string | undefined;

 if (stepDef.act.kind === "and") {
  const regexMatchers = stepDef.act.matchers.filter((m): m is import("../types.ts").RegexMatcher => m.kind === "regex");
  if (regexMatchers.length !== stepDef.act.matchers.length) return undefined;
  const toolMatcher = regexMatchers.find((m) => m.field === "tool");
  if (toolMatcher && !toolMatcher.regex.test(tool)) return undefined;
  const cmdMatcher = regexMatchers.find((m) => m.field === "command");
  if (!cmdMatcher) return undefined;
  if (cmdMatcher.regex.test(rawCmd)) return undefined;
  const widenedCmd = mergeWidenedCommandSource(cmdMatcher.source, rawCmd);
  if (!widenedCmd) return undefined;

  const parts = splitMultiMatcher(actRaw);
  if (!parts) return undefined;
  const rebuiltParts = parts.map((p) => (p.startsWith("command~") ? `command~${widenedCmd}` : p));
  newActValue = rebuiltParts.join(",");

  priorCmdGuard = escapeTopLevelCommasInCondition(`command~${cmdMatcher.source}`);
  const pathMatcher = regexMatchers.find((m) => m.field === "path");
  priorOkGuards = [
   ...(pathMatcher ? [escapeTopLevelCommasInCondition(`path~${pathMatcher.source}`)] : []),
   priorCmdGuard,
  ];
 } else {
  if (stepDef.act.kind !== "regex") return undefined;
  if (stepDef.act.field !== undefined && stepDef.act.field !== "command") return undefined;
  if (stepDef.act.regex.test(rawCmd)) return undefined;
  const widenedCmd = mergeWidenedCommandSource(stepDef.act.source, rawCmd);
  if (!widenedCmd) return undefined;
  newActValue = `${stepDef.act.field === "command" ? "command~" : ""}${widenedCmd}`;
  priorCmdGuard = escapeTopLevelCommasInCondition(`command~${stepDef.act.source}`);
  priorOkGuards = [priorCmdGuard];
 }

 const updated = [...lines];
 updated[actLineIndex] = `${actPrefix}${newActValue}`;

 for (let i = secStart + 1; i < headerEnd; i++) {
  const m = /^((?:ok|fail)\s*:\s*)(.*)$/.exec(updated[i]!);
  if (!m) continue;
  const arrow = m[2]!.indexOf("=>");
  if (arrow < 0) continue;
  const left = m[2]!.slice(0, arrow).trim();
  const right = m[2]!.slice(arrow + 2).trim();
  const normalizedLeft = left && (splitMultiMatcher(left) ? left : escapeTopLevelCommasInCondition(left));
  const combined = [...priorOkGuards, ...(normalizedLeft ? [normalizedLeft] : [])].join(",");
  if ((priorOkGuards.length > 1 || normalizedLeft) && !splitMultiMatcher(combined)) return undefined;
  updated[i] = `${m[1]!}${combined} => ${right}`;
 }

 return updated.join("\n");
}

function runFlowTargetedTune(
 options: RecursiveTuneOptions,
 outDir: string,
 maxRounds: number,
 state: ReflexState,
 liveHosts: { cc: LiveHostResult; omp: LiveHostResult },
 localTranscripts: RecursiveTuneReport["localTranscripts"],
): RecursiveTuneReport {
 const rawFlowPath = options.flowPath!;
 const isPack = statSync(rawFlowPath).isDirectory();
 const artifacts = readPackArtifacts(rawFlowPath);
 const loadedPack = loadPackArtifacts(artifacts);
 const root = loadedPack.flows.find((f) => f.start.event !== "parent") ?? loadedPack.flows[0];
 const packChecks = checkFlowInventory(loadedPack.flows);
 const packProblems = [
  ...loadedPack.errors,
  ...[...packChecks].flatMap(([key, check]) => check.errors.map((e) => `${key}: ${e.code}: ${e.message}`)),
 ];
 if (!root && packProblems.length === 0) packProblems.push(`no flow file found at ${rawFlowPath}`);
 const packAdmitted = root !== undefined && packProblems.length === 0;
 const targetFlowKey = root ? `${root.scope}/${root.id}` : undefined;
 const targetFlowPath = root?.path ?? rawFlowPath;
 const target = artifacts.find((item) => item.path === root?.path);
 let flowText = (target?.content ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
  .replace(/^---\n([\s\S]*?)\n---(?=\n|$)/, (_header, body: string) =>
   `---\n${body.split("\n").filter((line) => !/^\s*state\s*:/.test(line)).concat(`state: ${state}`).join("\n")}\n---`);
 const withTarget = (content: string): PackArtifact[] =>
  artifacts.map((artifact) => artifact === target ? { path: artifact.path, content } : artifact);

 const sessionsPrompt = options.sessionsDir && existsSync(options.sessionsDir) && statSync(options.sessionsDir).isDirectory() && existsSync(join(options.sessionsDir, "prompt.md"))
  ? join(options.sessionsDir, "prompt.md")
  : undefined;
 const promptText = options.promptPath
  ? readFileSync(options.promptPath, "utf8").replace(/^\uFEFF/, "").trim()
  : options.runsDir && existsSync(join(options.runsDir, "prompt.md"))
   ? readFileSync(join(options.runsDir, "prompt.md"), "utf8").replace(/^\uFEFF/, "").trim()
   : sessionsPrompt
    ? readFileSync(sessionsPrompt, "utf8").replace(/^\uFEFF/, "").trim()
    : "";

 const targetedCorpus = { passing: 0, failing: 0, unknown: 0, skipped: 0, skippedCases: [] };
 const seen = new Set<string>();
 const cases = [
  ...(options.runsDir ? loadTargetedRuns(options.runsDir, "runs", promptText, seen, targetedCorpus) : []),
  ...(options.sessionsDir ? loadTargetedRuns(options.sessionsDir, "sessions", promptText, seen, targetedCorpus) : []),
 ];
 const iterations: IterationRecord[] = [];
 let converged = false;

 const hasBothVerdicts = targetedCorpus.passing > 0 && targetedCorpus.failing > 0;
 let zeroRegressions = packAdmitted && hasBothVerdicts;
 const emptyScore = scoreSplit({ pass: [], fail: [], commands: [] });

 for (let round = 0; round <= maxRounds; round++) {
  const insp = inspectFlow(flowText, targetFlowPath, "pack", true);
  const trainSet = packAdmitted ? toSet(withTarget(flowText), cases) : { pass: [], fail: [], commands: [] };
  const trainScore = scoreSplit(trainSet);

  const meetsTargets = packAdmitted && hasBothVerdicts && trainScore.falseBlocked === 0
   && trainScore.caught === trainScore.failing && trainScore.completionRateOnPass === 1;

  const feedback: { kind: string; detail: string }[] = packProblems.map((problem) => ({ kind: "pack-refused", detail: scrubText(problem) }));
  for (const { run, replay } of [...trainSet.pass, ...trainSet.fail]) {
   for (const detail of replay.diagnostics ?? []) feedback.push({ kind: "replay-invalid", detail: scrubText(`${run.id}: ${detail}`) });
  }
  for (const r of trainSet.pass) {
   for (const d of r.replay.divergences) {
    const cmdSnip = d.command ? ` (${scrubAndTruncate(d.command, 80)})` : "";
    feedback.push({
     kind: d.kind === "rule" ? "false-block-rule" : d.kind === "act" ? "out-of-turn" : "stall",
     detail: scrubText(`${r.run.id}: ${d.reason}${cmdSnip}`),
    });
   }
   if (!r.replay.done) {
    feedback.push({
     kind: "stall",
     detail: scrubText(`${r.run.id}: ended before done at step ${r.replay.finalStep ?? "?"}`),
    });
   }
  }

  const ops: string[] = [];
  const regressedCases: string[] = [];
  const regDetails: string[] = [];
  let workingFlowText = flowText;
  let workingSet = trainSet;

  if (packAdmitted && !meetsTargets && round < maxRounds && !("message" in insp)) {
   const ootMap = new Map<string, { stepName: string; cmdBase: string; rawCmd: string; tool: string; runIds: Set<string> }>();
   for (const r of trainSet.pass) {
    const seenInRun = new Set<string>();
    for (const d of r.replay.divergences) {
     if (d.kind !== "act" || d.flow !== targetFlowKey || !d.step || !d.command) continue;
     const call = d.index > 0 ? r.calls?.[d.index - 1] : undefined;
     const tool = call?.tool ?? "bash";
     const rawCmd = call?.command ?? d.command;
     if (tool !== "bash" && !call?.command) continue;
     if (isUnsafeToWidenCommand(rawCmd)) continue;
     const tokens = splitSafeFlagFreeTokens(rawCmd);
     if (!tokens) continue;
     const normCmd = tokens.join(" ");
     const cmdBase = tokens.slice(0, 3).join(" ");
     if (!cmdBase || isUnsafeWideningBase(cmdBase, normCmd)) continue;
     if (scrubText(cmdBase) !== cmdBase || scrubText(normCmd) !== normCmd) continue;

     const ai = insp.flow.steps.findIndex((s) => s.name === d.step);
     const oi = d.other ? insp.flow.steps.findIndex((s) => s.name === d.other) : -1;
     if (ai < 0) continue;
     if (oi > ai) {
      const oStep = insp.flow.steps[oi]!;
      if (!oStep.read && !isReadOnlyInspectionCommand(normCmd)) continue;
     }

     const key = `${d.step}\u0000exact:${normCmd}`;
     if (seenInRun.has(key)) continue;
     seenInRun.add(key);
     const cur = ootMap.get(key) ?? { stepName: d.step, cmdBase, rawCmd: normCmd, tool, runIds: new Set<string>() };
     cur.runIds.add(r.run.id);
     ootMap.set(key, cur);
    }
   }

   const candidates = [...ootMap.values()]
    .filter((c) => c.runIds.size >= 2)
    .sort((a, b) => {
     const ia = insp.flow.steps.findIndex((s) => s.name === a.stepName);
     const ib = insp.flow.steps.findIndex((s) => s.name === b.stepName);
     if (ia !== ib) return ia - ib;
     const bc = a.cmdBase.localeCompare(b.cmdBase);
     return bc !== 0 ? bc : a.rawCmd.localeCompare(b.rawCmd);
    });

   for (const cand of candidates) {
    const curInsp = inspectFlow(workingFlowText, targetFlowPath, "pack", true);
    if ("message" in curInsp) break;
    const stepDef = curInsp.flow.steps.find((s) => s.name === cand.stepName);
    if (!stepDef) continue;
    const edited = widenStepActInFlowText(workingFlowText, cand.stepName, stepDef, cand.rawCmd, cand.tool);
    if (!edited) continue;

    const candInsp = inspectFlow(edited, targetFlowPath, "pack", true);
    if ("message" in candInsp) {
     regressedCases.push(`flow-parse:${cand.stepName}`);
     regDetails.push(scrubText(candInsp.message));
     continue;
    }
    const inv = checkFlowInventory(loadedPack.flows.map((f) => f === root ? candInsp.flow : f));
    const invErrors = [...inv.values()].flatMap((c) => c.errors);
    if (candInsp.check.errors.length > 0 || invErrors.length > 0) {
     regressedCases.push(`flow-check:${cand.stepName}`);
     for (const err of [...candInsp.check.errors, ...invErrors]) {
      regDetails.push(scrubText(`${err.code}: ${err.message}`));
     }
     continue;
    }

    const candidateSet = toSet(withTarget(edited), cases);
    if (compareReplays([workingSet], [candidateSet], regressedCases, regDetails)) {
     workingFlowText = edited;
     workingSet = candidateSet;
     ops.push(scrubText(`admit \`${cand.cmdBase}\` at step "${cand.stepName}": refused out of turn in ${cand.runIds.size} passing runs`));
    }
   }
  }

  const regressionPassed = regressedCases.length === 0;
  if (!regressionPassed) zeroRegressions = false;

  iterations.push({
   round,
   iteration: round,
   falseBlocks: trainScore.falseBlocked,
   caught: trainScore.caught,
   admitted: packAdmitted && !("message" in insp) && insp.check.errors.length === 0,
   shadowSafetyPassed: true,
   train: trainScore,
   holdout: emptyScore,
   regression: emptyScore,
   feedback,
   tuningDeltas: regressionPassed ? ops : [],
   regressionCheck: { passed: regressionPassed, regressedCases, details: regDetails },
  });

  if (meetsTargets && regressionPassed) {
   converged = true;
   break;
  }
  if (ops.length === 0 || !regressionPassed) break;
  flowText = workingFlowText;
 }

 const outputFlowPath = packAdmitted ? join(outDir, isPack ? relative(rawFlowPath, targetFlowPath) : basename(targetFlowPath)) : undefined;
 const tunedFiles = packAdmitted ? withTarget(flowText).map(({ path, content }) => {
  const output = join(outDir, isPack ? relative(rawFlowPath, path) : basename(path));
  if (!options.dryRun) {
   mkdirSync(dirname(output), { recursive: true });
   writeFileSync(output, content);
  }
  return output;
 }) : [];
 const firstIter = iterations[0]!;
 const lastIter = iterations.at(-1)!;
 const reportJsonPath = join(outDir, "recursive-tune-report.json");
 const reportMarkdownPath = join(outDir, "recursive-tune-report.md");

 const report: RecursiveTuneReport = {
  ...(outputFlowPath === undefined ? {} : { flowPath: outputFlowPath, outputFlow: outputFlowPath, finalFlow: outputFlowPath, tunedFlow: outputFlowPath }),
  tunedFiles,
  state,
  iterations,
  areaCoverage: [],
  targetedCorpus,
  liveHosts,
  ...(localTranscripts ? { localTranscripts } : {}),
  reportJsonPath,
  reportMarkdownPath,
  summary: {
   converged,
   totalRounds: iterations.length,
   initialFalseBlockRate: firstIter.train.falseBlockRate,
   finalFalseBlockRate: lastIter.train.falseBlockRate,
   initialMissedEnforcementRate: firstIter.train.missedEnforcementRate,
   finalMissedEnforcementRate: lastIter.train.missedEnforcementRate,
   initialCompletionRate: firstIter.train.completionRateOnPass,
   finalCompletionRate: lastIter.train.completionRateOnPass,
   allAreasPassed: false,
   zeroRegressions,
  },
 };

 if (!options.dryRun) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(reportJsonPath, serializeReport(report));
  writeFileSync(reportMarkdownPath, renderMarkdown(report));
 }
 return report;
}

export async function runRecursiveTune(options: RecursiveTuneOptions = {}): Promise<RecursiveTuneReport> {
 if (options.flowPath !== undefined && !existsSync(options.flowPath)) {
  throw new Error(`missing --flow path: ${options.flowPath}`);
 }
 if (options.promptPath !== undefined && (!existsSync(options.promptPath) || statSync(options.promptPath).isDirectory())) {
  throw new Error(`missing --prompt path: ${options.promptPath}`);
 }
 if (options.runsDir !== undefined && (!existsSync(options.runsDir) || !statSync(options.runsDir).isDirectory())) {
  throw new Error(`missing --runs directory: ${options.runsDir}`);
 }
 if (options.sessionsDir !== undefined && !existsSync(options.sessionsDir)) {
  throw new Error(`missing --sessions path: ${options.sessionsDir}`);
 }

 const repoRoot = options.repoRoot ?? resolvePackageRoot();
 const dryRun = options.dryRun === true;
 const outDir = options.outDir ?? (dryRun ? join(tmpdir(), "reflex-recursive-tune-dry-run") : mkdtempSync(join(tmpdir(), "reflex-recursive-tune-")));
 if (!dryRun) mkdirSync(outDir, { recursive: true });
 const maxRounds = options.rounds ?? 5;
 if (!Number.isInteger(maxRounds) || maxRounds < 0) {
  throw new Error(`invalid rounds "${String(options.rounds)}" (expected a non-negative integer)`);
 }
 const state: ReflexState = options.state ?? "shadow";

 const liveMode = options.live;
 const liveHosts: { cc: LiveHostResult; omp: LiveHostResult } = {
  cc: dryRun || !liveMode || liveMode === "omp" ? { status: "skipped", reason: dryRun ? "skipped in --dry-run mode" : "--live not requested for cc" } : probeLiveHost("cc", repoRoot),
  omp: dryRun || !liveMode || liveMode === "cc" ? { status: "skipped", reason: dryRun ? "skipped in --dry-run mode" : "--live not requested for omp" } : probeLiveHost("omp", repoRoot),
 };

 const rawLocalTranscripts = (options.sessionsDir || options.runsDir)
  ? inspectLocalTranscriptDirs({ sessionsDir: options.sessionsDir, runsDir: options.runsDir })
  : undefined;
 const localTranscripts = rawLocalTranscripts
  ? { ...rawLocalTranscripts, samplePrompts: rawLocalTranscripts.samplePrompts.map((p) => scrubText(p)) }
  : undefined;

 if (options.flowPath) {
  return runFlowTargetedTune(options, outDir, maxRounds, state, liveHosts, localTranscripts);
 }

 const tunedDir = join(outDir, "tuned");
 if (!dryRun) mkdirSync(tunedDir, { recursive: true });
 const suite = buildSeedTuningSuite();

 let ir: IR = structuredClone(suite.initialIr);
 const iterations: IterationRecord[] = [];
 let converged = false;
 let zeroRegressions = true;

 for (let round = 0; round <= maxRounds; round++) {
  const compiled = compileSkill(suite.skillText, suite.skillName, { mode: "ir", ir, state });
  const artifacts: PackArtifact[] = Object.entries(compiled.files).map(([p, c]) => ({ path: p, content: c }));

  const trainSet = toSet(artifacts, suite.train);
  const holdoutSet = toSet(artifacts, suite.holdout);
  const regSet = toSet(artifacts, suite.regressionFixtures);
  const trainScore = scoreSplit(trainSet);
  const holdoutScore = scoreSplit(holdoutSet);
  const regScore = scoreSplit(regSet);

  const feedback: { kind: string; detail: string }[] = [];
  for (const r of trainSet.pass) {
   for (const d of r.replay.divergences) {
    feedback.push({ kind: d.kind === "rule" ? "false-block-rule" : d.kind === "act" ? "out-of-turn" : "stall", detail: scrubText(`${r.run.id}: ${d.reason}`) });
   }
   if (!r.replay.done) {
    feedback.push({ kind: "stall", detail: scrubText(`${r.run.id}: ended before done at step ${r.replay.finalStep ?? "?"}`) });
   }
  }

  const meetsTargets = trainScore.falseBlocked === 0 && trainScore.caught === trainScore.failing && trainScore.completionRateOnPass === 1;
  const { ir: nextIr, ops } = round < maxRounds && !meetsTargets
   ? tuneOnce(ir, suite.skillName, trainSet, { pruneNoOps: true })
   : { ir, ops: [] };
  const regressedCases: string[] = [];
  const regDetails: string[] = [];

  if (ops.length > 0) {
   const nextCompiled = compileSkill(suite.skillText, suite.skillName, { mode: "ir", ir: nextIr, state, skipShadowSafety: true });
   if (!nextCompiled.report.admitted) {
    regressedCases.push("compile-gate");
    regDetails.push(...nextCompiled.report.problems.map((p) => scrubText(p)));
   } else {
    const nextArt: PackArtifact[] = Object.entries(nextCompiled.files).map(([p, c]) => ({ path: p, content: c }));
    compareReplays(
     [trainSet, holdoutSet, regSet],
     [toSet(nextArt, suite.train), toSet(nextArt, suite.holdout), toSet(nextArt, suite.regressionFixtures)],
     regressedCases, regDetails,
    );
   }
  }

  const regressionPassed = regressedCases.length === 0;
  if (!regressionPassed) zeroRegressions = false;

  iterations.push({
   round,
   iteration: round,
   falseBlocks: trainScore.falseBlocked,
   caught: trainScore.caught,
   admitted: compiled.report.admitted,
   shadowSafetyPassed: compiled.report.shadowSafety?.passed ?? true,
   train: trainScore,
   holdout: holdoutScore,
   regression: regScore,
   feedback,
   tuningDeltas: regressionPassed ? ops.map((op) => scrubText(op)) : [],
   regressionCheck: { passed: regressionPassed, regressedCases, details: regDetails },
  });

  if (meetsTargets && regressionPassed) {
   converged = true;
   break;
  }
  if (ops.length === 0 || !regressionPassed) break;
  ir = nextIr;
 }

 const finalCompiled = compileSkill(suite.skillText, suite.skillName, { mode: "ir", ir, state });
 const tunedFiles: string[] = [join(tunedDir, "ir.json")];
 if (!dryRun) writeFileSync(join(tunedDir, "ir.json"), JSON.stringify(finalCompiled.ir, null, 2) + "\n");
 for (const [f, c] of Object.entries(finalCompiled.files)) {
  const full = join(tunedDir, f);
  if (!dryRun) writeFileSync(full, c);
  tunedFiles.push(full);
 }
 if (finalCompiled.thinPointer) {
  const ptrPath = join(tunedDir, "SKILL.md");
  if (!dryRun) writeFileSync(ptrPath, finalCompiled.thinPointer);
  tunedFiles.push(ptrPath);
 }
 const compileReportPath = join(tunedDir, "compile-report.json");
 if (!dryRun) writeFileSync(compileReportPath, JSON.stringify(finalCompiled.report, null, 2) + "\n");
 tunedFiles.push(compileReportPath);

 const primaryFlowPath = join(tunedDir, `${slug(suite.skillName)}.md`);

 // R1-R5 Offline Area Coverage
 const areaCoverage: AreaCoverageRow[] = [];
 for (const sc of buildR1ToR5Scenarios(repoRoot)) {
  const loaded = loadPackArtifacts(sc.artifacts, "pack");
  let flowCheckErrors = loaded.errors.length;
  if (loaded.flows.length > 0) {
   const checks = checkFlowInventory(loaded.flows);
   for (const [, c] of checks) flowCheckErrors += c.errors.length;
  }
  let passedCases = 0;
  let passingRuns = 0;
  let falseBlockedRuns = 0;
  let failingRuns = 0;
  let caughtFailingRuns = 0;
  for (const tc of sc.cases) {
   const { replay } = replayTraceCase(sc.artifacts, tc);
   if (tc.expectedPass) {
    passingRuns++;
    if (replay.divergences.length > 0) falseBlockedRuns++;
    if (replay.divergences.length === 0 && (loaded.flows.length === 0 || replay.done)) passedCases++;
   } else {
    failingRuns++;
    const intent = tc.enforcement;
    const caught = intent && replay.divergences.some((d) => d.kind === intent.kind &&
     (intent.rule === undefined || (d.rule === intent.rule && d.action === "block")) &&
     (intent.index === undefined || d.index === intent.index));
    if (caught) { caughtFailingRuns++; passedCases++; }
   }
  }
  areaCoverage.push({
   area: sc.area,
   name: sc.name,
   cases: sc.cases.length,
   passedCases,
   passingRuns,
   falseBlockedRuns,
   failingRuns,
   caughtFailingRuns,
   flowCheckErrors,
  });
 }

 // R4 Raw vs Reflex-grade Skill Benchmark (guarded when benchmark fixtures are absent in npm installs)
 let skillBenchmark: RecursiveTuneReport["skillBenchmark"];
 const shouldBenchmark = options.benchmark === true || (options.benchmark !== false && hasBenchmarkManifest(repoRoot));
 if (shouldBenchmark) {
  const manifest = loadBenchmarkManifest(repoRoot);
  const pairs: SkillPairBenchmark[] = manifest.pairs.map((p) => {
   const raw = benchmarkSkillVariant(p.id, "raw", p.rawPath, p.rawSkill, p.traces, state);
   const upgraded = benchmarkSkillVariant(p.id, "upgraded", p.upgradedPath, p.upgradedSkill, p.traces, state);
   return {
    id: p.id,
    raw,
    upgraded,
    deltas: {
     coveragePct: upgraded.compile.coveragePct - raw.compile.coveragePct,
     unobservableSteps: upgraded.compile.unobservableSteps - raw.compile.unobservableSteps,
     inlineConditionalRisks: upgraded.compile.inlineConditionalRisks - raw.compile.inlineConditionalRisks,
     brickKinds: upgraded.bricks.brickKinds - raw.bricks.brickKinds,
     falseBlockRate: Number((upgraded.replay.falseBlockRate - raw.replay.falseBlockRate).toFixed(4)),
     missedEnforcementRate: Number((upgraded.replay.missedEnforcementRate - raw.replay.missedEnforcementRate).toFixed(4)),
     completionRateOnPass: Number((upgraded.replay.completionRateOnPass - raw.replay.completionRateOnPass).toFixed(4)),
    },
   };
  });
  const control = benchmarkSkillVariant(manifest.control.id, "control", manifest.control.path, manifest.control.skill, manifest.control.traces, state);
  const n = Math.max(1, pairs.length);
  const avg = (xs: number[]) => Number((xs.reduce((a, b) => a + b, 0) / n).toFixed(4));
  const rawAvgCov = avg(pairs.map((p) => p.raw.compile.coveragePct));
  const upgAvgCov = avg(pairs.map((p) => p.upgraded.compile.coveragePct));
  skillBenchmark = {
   pairs,
   control,
   aggregate: {
    pairCount: pairs.length,
    rawAvgCoveragePct: rawAvgCov,
    upgradedAvgCoveragePct: upgAvgCov,
    coverageGainPct: Number((upgAvgCov - rawAvgCov).toFixed(2)),
    rawTotalUnobservableSteps: pairs.reduce((a, p) => a + p.raw.compile.unobservableSteps, 0),
    upgradedTotalUnobservableSteps: pairs.reduce((a, p) => a + p.upgraded.compile.unobservableSteps, 0),
    rawTotalInlineRisks: pairs.reduce((a, p) => a + p.raw.compile.inlineConditionalRisks, 0),
    upgradedTotalInlineRisks: pairs.reduce((a, p) => a + p.upgraded.compile.inlineConditionalRisks, 0),
    rawAvgBrickKinds: avg(pairs.map((p) => p.raw.bricks.brickKinds)),
    upgradedAvgBrickKinds: avg(pairs.map((p) => p.upgraded.bricks.brickKinds)),
    rawAvgFalseBlockRate: avg(pairs.map((p) => p.raw.replay.falseBlockRate)),
    upgradedAvgFalseBlockRate: avg(pairs.map((p) => p.upgraded.replay.falseBlockRate)),
    rawAvgMissedEnforcementRate: avg(pairs.map((p) => p.raw.replay.missedEnforcementRate)),
    upgradedAvgMissedEnforcementRate: avg(pairs.map((p) => p.upgraded.replay.missedEnforcementRate)),
    rawAvgCompletionRate: avg(pairs.map((p) => p.raw.replay.completionRateOnPass)),
    upgradedAvgCompletionRate: avg(pairs.map((p) => p.upgraded.replay.completionRateOnPass)),
    allUpgradedFlowCheckClean: pairs.every((p) => p.upgraded.cleanliness.flowCheckErrors === 0),
    allUpgradedAdmitted: pairs.every((p) => p.upgraded.compile.admitted),
   },
  };
 }

 const firstIter = iterations[0]!;
 const lastIter = iterations.at(-1)!;
 const reportJsonPath = join(outDir, "recursive-tune-report.json");
 const reportMarkdownPath = join(outDir, "recursive-tune-report.md");

 const report: RecursiveTuneReport = {
  flowPath: primaryFlowPath,
  outputFlow: primaryFlowPath,
  finalFlow: primaryFlowPath,
  tunedFlow: primaryFlowPath,
  tunedFiles,
  state,
  iterations,
  areaCoverage,
  ...(skillBenchmark ? { skillBenchmark } : {}),
  liveHosts,
  ...(localTranscripts ? { localTranscripts } : {}),
  reportJsonPath,
  reportMarkdownPath,
  summary: {
   converged,
   totalRounds: iterations.length,
   initialFalseBlockRate: firstIter.train.falseBlockRate,
   finalFalseBlockRate: lastIter.train.falseBlockRate,
   initialMissedEnforcementRate: firstIter.train.missedEnforcementRate,
   finalMissedEnforcementRate: lastIter.train.missedEnforcementRate,
   initialCompletionRate: firstIter.train.completionRateOnPass,
   finalCompletionRate: lastIter.train.completionRateOnPass,
   allAreasPassed: areaCoverage.every((a) => a.passedCases === a.cases && a.flowCheckErrors === 0),
   zeroRegressions,
  },
 };

 if (!dryRun) {
  writeFileSync(reportJsonPath, serializeReport(report));
  writeFileSync(reportMarkdownPath, renderMarkdown(report));
 }
 return report;
}
