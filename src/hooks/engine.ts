// Host-neutral process-per-hook lifecycle engine shared by Claude Code, Codex CLI, etc.
// Rebuilds session state from an append-only journal, evaluates rules/flows via src/core + src/runtime,
// appends evidence to the project log, and delegates payload/exit formatting to the HookDialect.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readForecast } from "../core/forecast.ts";
import { hostDiagnostics, hostProfile } from "../core/hosts.ts";
import {
 activeProfileFor,
 filterFlowsByProfile,
 filterReflexesByProfile,
 isHeldOut,
 joinTail,
 learnedDirOf,
 loadReflexes,
 projectKey,
 resultRules,
 VALID_ROLE_ID,
} from "../core/index.ts";
import { JudgeCache, judgeCacheGeneration, type Judge, type JudgeCacheEntry } from "../core/judge.ts";
import { laneIdOf } from "../core/project.ts";
import {
 agentFields,
 argKeys,
 createWorkTracker,
 isTrusted,
 loadConfig,
 loadTrust,
 openLog,
 poolVerdicts,
 type ReflexLogHandle,
 type WorkTracker,
} from "../loop/index.ts";
import { identityDigest } from "../loop/learn.ts";
import { validUsageNumber } from "../loop/usage.ts";
import { bindingOf, WORK_KINDS } from "../loop/work.ts";
import {
 createFlowRuntime,
 FLOW_TYPE,
 JUDGE_TYPE,
 judgeUnavailable,
 resolveSignal,
 signalMetadata,
 SPENT_TYPE,
 type FlowRuntime,
 type SignalResolution,
} from "../runtime/index.ts";
import type {
 ActiveFlowRef,
 Config,
 Fired,
 Flow,
 FlowSnapshot,
 ForecastFileV1,
 HostCapabilities,
 HostName,
 KindProfile,
 LogRow,
 ProfilesConfig,
 Project,
 Reflex,
 ReflexEvent,
 Signal,
 Verdict,
} from "../types.ts";
import {
 countToolCalls,
 entryData,
 envPaused,
 type Entry,
 type HookJournalTypes,
 journalDays,
 judgeEpoch,
 journalPath,
 journalTypes,
 loadCursor,
 pausedFlag,
 readJournal,
 readLastFlowSnapshots,
 readOpenBindings,
 readSessionTools,
 readSpentSession,
 readSpentTurn,
 saveCursor,
 sinceType,
 spendKeyOf,
 sweepJournals,
 appendJournal,
 verdictCursorPath,
 withLock,
} from "./journal.ts";
import { HOOK_EVENTS, reflexHome, type HookEvent } from "./constants.ts";
import {
 attributedReason,
 collectToolTargets,
 computeOutsideField,
 extractResultText,
 extractToolFields,
 injectText,
 joinText,
 plainObject,
 type ToolInputOptions,
} from "./tools.ts";

export { HOOK_EVENTS, JUDGE_TYPE, reflexHome, type HookEvent };

export type HookOutput = Record<string, unknown>;

export type HookOutcome =
 | { kind: "noop" }
 | { kind: "inject"; event: HookEvent; text: string }
 | { kind: "block"; event: HookEvent; reason: string }
 | { kind: "ask"; event: HookEvent; reason: string };

export interface HookProcessResult {
 exitCode: number;
 stdout?: HookOutput;
 stderr?: string;
}

export interface HookProjection {
 spent: string[];
 toolCalls: number;
 sessionTools: string[];
 paused: boolean;
 snapshots: FlowSnapshot[];
 flows: Flow[];
}

export interface HookOptions {
 /** Reflex home; default `$REFLEX_HOME`, else `~/.reflex`. */
 home?: string;
 /** Test seam for project resolution: `git <args>` stdout in `cwd`, or undefined. */
 git?: (args: string[], cwd: string) => string | undefined;
 /** Deterministic judge/cancellation seams for adapter conformance. */
 judge?: Judge;
 signal?: AbortSignal;
 /** Deterministic flow state (clock, run generations) and read-only replay inspection for conformance. */
 now?: () => number;
 runId?: () => string;
 readOnly?: boolean;
 observe?: (projection: HookProjection) => void;
}

export interface HookDialect {
 readonly host: HostName;
 readonly stateDir: string;
 readonly journalPrefix: string;
 readonly journalDaysConfigKey: string;
 readonly commandName: string;
 readonly events: readonly HookEvent[];
 readonly supportsPostToolBatch: boolean;
 readonly supportsToolAsk: boolean;
 readonly toolInputOptions?: ToolInputOptions;

 canVetoPrompt(caps: HostCapabilities): boolean;
 canParseErrors(caps: HostCapabilities): boolean;
 canEnforceStop(caps: HostCapabilities): boolean;

 isBackgroundCall?(toolName: string, toolInput: unknown): boolean;
 isToolRefusal?(input: Record<string, unknown>, errText: string): boolean;
 bindTranscriptStart?(input: Record<string, unknown>, caps: HostCapabilities): Record<string, unknown> | undefined;
 extractTranscriptUsage?(input: Record<string, unknown>, startBinding: Record<string, unknown>, hostSession: string): Record<string, unknown>;

 formatOutcome(outcome: HookOutcome, takeNotices: () => string[]): HookProcessResult;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const stamp = (): number => {
 try {
  return Date.now();
 } catch {
  return 0;
 }
};

function defaultGit(args: string[], cwd: string): string | undefined {
 try {
  const out = execFileSync("git", args, {
   cwd,
   timeout: 5_000,
   stdio: ["ignore", "pipe", "ignore"],
   encoding: "utf8",
   windowsHide: true,
  });
  return out.trim() || undefined;
 } catch {
  return undefined;
 }
}

class HookSession {
 readonly types: HookJournalTypes;
 readonly notices: string[] = [];
 readonly entries: Entry[];
 project!: Project;
 config!: Config;
 log!: ReflexLogHandle;
 reflexes: Reflex[] = [];
 untrusted = 0;
 invalid = 0;
 stopped: ("project" | "home")[] = [];
 flows: Flow[] = [];
 learnedAt = "";
 harnessAt = "";
 lane = "";
 paused = false;
 flowRt: FlowRuntime | undefined;
 readonly heldOut = new Set<string>();
 work: WorkTracker | undefined;
 writer: string;
 judgeCache = new JudgeCache();
 judgeGeneration = "";
 forecast: ForecastFileV1 | undefined;
 profiles: ProfilesConfig | undefined;
 activeProfile: KindProfile | undefined;
 runtimeCtx: { kind?: string; model?: string; env?: string } = {};

 constructor(
  readonly dialect: HookDialect,
  readonly home: string,
  readonly journal: string,
  readonly hostSession: string,
  readonly agent: string | undefined,
  readonly options: HookOptions = {},
 ) {
  this.types = journalTypes(dialect.journalPrefix);
  this.entries = readJournal(journal);
  const binding = this.entries[sinceType(this.entries, this.types.start) - 1];
  const writer = binding ? str(entryData(binding).writer) : undefined;
  this.writer = writer ?? hostSession;
 }

 get isSub(): boolean {
  return this.agent !== undefined;
 }

 persist(customType: string, data?: unknown): void {
  if (this.options.readOnly) return;
  const entry: Entry = { type: "custom", customType, ...(data !== undefined ? { data } : {}) };
  this.entries.push(entry);
  try {
   appendJournal(this.journal, entry);
  } catch {
   // in-memory state still holds for this invocation
  }
 }

 append(row: LogRow): void {
  if (this.options.readOnly) return;
  try {
   this.log.append(this.stampWork(row));
  } catch {
   // a broken log must never break the host
  }
 }

 stampWork(row: LogRow): LogRow {
  const pattern = this.config.workPattern;
  if (!this.work) {
   const start = sinceType(this.entries, this.types.start);
   let latest: Record<string, unknown> | undefined;
   for (let i = this.entries.length - 1; i >= start; i--) {
    if (this.entries[i]!.customType === this.types.work) {
     latest = entryData(this.entries[i]!);
     break;
    }
   }
   const same = latest?.pattern === pattern;
   const held = latest?.thread !== undefined;
   const restored = same && latest ? bindingOf(latest) : undefined;
   this.work = createWorkTracker(pattern, restored ? { session: this.writer, binding: restored } : undefined);
   if (held && !same) this.persist(this.types.work, { pattern });
  }
  const before = this.work.binding();
  const out = this.work.stamp(this.writer, row);
  const after = this.work.binding();
  if (after !== undefined && (after.thread !== before?.thread || after.task !== before?.task)) {
   this.persist(this.types.work, { pattern, ...after });
  }
  return this.isSub && WORK_KINDS.has(row.kind) ? { ...out, ...agentFields(this.agent, undefined) } : out;
 }

 midBatch(): boolean {
  if (!this.dialect.supportsPostToolBatch) return false;
  return (
   this.flowRt !== undefined &&
   this.entries
    .slice(sinceType(this.entries, this.types.prompt, this.types.round, this.types.batch))
    .some((e) => e.customType === this.types.resulted)
  );
 }

 resolveProject(cwd: string, git: NonNullable<HookOptions["git"]>): void {
  for (let i = this.entries.length - 1; i >= 0; i--) {
   const e = this.entries[i]!;
   if (e.customType !== this.types.project) continue;
   const d = entryData(e);
   if (d.cwd === cwd && typeof d.root === "string") {
    const remote = str(d.remote);
    this.project = { key: projectKey(d.root, remote), root: d.root, ...(remote !== undefined ? { remote } : {}) };
    return;
   }
   break;
  }
  const root = git(["rev-parse", "--show-toplevel"], cwd) ?? cwd;
  const remote = git(["remote", "get-url", "origin"], root);
  this.project = { key: projectKey(root, remote), root, ...(remote !== undefined ? { remote } : {}) };
  this.persist(this.types.project, { cwd, root, ...(remote !== undefined ? { remote } : {}) });
 }

 resolveRuntimeContext(input: Record<string, unknown>): void {
  const rawKind = process.env.REFLEX_KIND?.trim();
  const kind = rawKind && VALID_ROLE_ID.test(rawKind) ? rawKind : undefined;
  const rawEnv = process.env.REFLEX_ENV?.trim();
  const env = rawEnv && VALID_ROLE_ID.test(rawEnv) ? rawEnv : undefined;
  const model = str(input.model)?.trim() || process.env.REFLEX_MODEL?.trim() || undefined;
  this.runtimeCtx = {
   ...(kind !== undefined ? { kind } : {}),
   ...(model !== undefined ? { model } : {}),
   ...(env !== undefined ? { env } : {}),
  };
 }

 load(): void {
  this.config = loadConfig(this.home);
  this.paused = envPaused() || existsSync(pausedFlag(this.home, this.dialect.stateDir));
  const judgeDiagnostic = judgeUnavailable(this.config);
  if (judgeDiagnostic) this.notices.push(`reflex: ${judgeDiagnostic}`);
  this.lane = laneIdOf(this.project.root);
  this.learnedAt = learnedDirOf(this.home, this.project.key, this.project.root, this.config.learnedInRepo);
  this.harnessAt = join(this.home, "learned", "_harness");
  const trust = loadTrust(this.home);
  const loaded = loadReflexes({
   root: this.project.root,
   home: this.home,
   project: this.project,
   learnedDir: this.learnedAt,
   isTrusted: (h) => isTrusted(trust, h),
  });
  this.reflexes = loaded.reflexes;
  this.profiles = loaded.profiles;
  this.activeProfile = activeProfileFor(this.profiles, this.runtimeCtx.kind);
  this.untrusted = loaded.untrusted.length + loaded.untrustedFlows.length + (loaded.untrustedProfiles?.length ?? 0);
  this.invalid = loaded.errors.length;
  this.stopped = loaded.stopped;
  this.flows = loaded.flows;
  this.log = openLog(this.home, this.project.key);
 }

 bindJudge(): void {
  this.forecast = readForecast(this.config.forecastFile, this.flows);
  if (!this.reflexes.some((rule) => rule.match.kind === "llm")) return;
  const key = this.judgeKey();
  const last = [...this.entries].reverse().find((entry) => entry.customType === this.types.judgeGeneration);
  const previous = last ? entryData(last) : undefined;
  this.judgeGeneration =
   previous?.writer === this.writer && previous.key === key && typeof previous.generation === "string"
    ? previous.generation
    : randomUUID();
  if (this.judgeGeneration !== previous?.generation) {
   this.persist(this.types.judgeGeneration, { writer: this.writer, generation: this.judgeGeneration, key });
  }
  const entries = this.entries
   .filter((entry) => entry.customType === JUDGE_TYPE)
   .map((entry) => entryData(entry))
   .filter((data) => data.writer === this.writer && data.generation === judgeCacheGeneration(this.config, this.judgeGeneration));
  this.judgeCache = new JudgeCache(entries as unknown as JudgeCacheEntry[]);
 }

 judgeKey(): string {
  let epoch = "";
  try {
   epoch = readFileSync(judgeEpoch(this.home, this.dialect.stateDir), "utf8").slice(0, 100);
  } catch {
   // never rotated
  }
  const config = loadConfig(this.home);
  return createHash("sha256")
   .update(
    JSON.stringify([
     this.writer,
     this.project.root,
     sinceType(this.entries, this.types.start),
     epoch,
     envPaused() || existsSync(pausedFlag(this.home, this.dialect.stateDir)),
     config.llmJudgeEnabled,
     config.llmJudgeLocalUrl,
     config.llmJudgeModel,
     config.llmJudgeTimeoutMs,
     config.llmJudgeAllowBlocks,
    ]),
   )
   .digest("hex");
 }

 async resolve(
  rules: Reflex[],
  signal: Signal,
  activeFlows: readonly ActiveFlowRef[] = this.flowRt?.activeFlows() ?? [],
 ): Promise<SignalResolution | undefined> {
  const key = this.judgeKey();
  const isCurrent = () => !this.options.signal?.aborted && this.judgeKey() === key;
  const before = new Set(this.judgeCache.entries().map((entry) => `${entry.hash}:${entry.signal_hash}`));
  const resolved = await resolveSignal(rules, signal, this.config, {
   judge: this.options.judge,
   cache: this.judgeCache,
   writer: this.writer,
   generation: this.judgeGeneration,
   signal: this.options.signal,
   isCurrent,
   paused: this.paused,
   flows: this.flows,
   frames: this.flowRt?.forecastFrames(),
   forecast: this.forecast,
   activeFlows,
   ...this.runtimeCtx,
  });
  if (!isCurrent()) return undefined;
  for (const entry of this.judgeCache.entries()) {
   if (!before.has(`${entry.hash}:${entry.signal_hash}`)) this.persist(JUDGE_TYPE, entry);
  }
  return resolved;
 }

 begin(event: HookEvent, input: Record<string, unknown>): boolean {
  const start = sinceType(this.entries, this.types.start);
  const fresh = start === 0 || (event !== "SessionEnd" && this.entries.slice(start).some((e) => e.customType === this.types.end));
  if (!fresh) return false;
  if (start !== 0) this.writer = `${this.hostSession}:${randomUUID()}`;
  const binding: Record<string, unknown> = { writer: this.writer, ...(this.isSub ? { isSub: true } : {}) };
  if (event !== "SessionEnd") {
   binding.startedAt = Date.now();
   try {
    const caps = hostProfile(this.dialect.host);
    const extra = this.dialect.bindTranscriptStart?.(input, caps);
    if (extra) Object.assign(binding, extra);
   } catch {
    // Telemetry failure never prevents establishing the semantic writer.
   }
  }
  this.persist(this.types.start, binding);
  this.work = undefined;
  if (!this.isSub) {
   const active = this.reflexes.filter((r) => r.state === "active").length;
   this.append({
    ts: stamp(),
    kind: "session",
    ...hostDiagnostics(),
    project: this.project.key,
    active,
    shadow: this.reflexes.length - active,
    host: this.dialect.host,
    session: this.writer,
    root: this.project.root,
   });
  }
  if (this.stopped.length > 0) {
   this.notices.push(
    `reflex: rule loading stopped at a cap (${this.stopped.join(", ")}) — later rules there are absent; run ${this.dialect.commandName} status`,
   );
  }
  return true;
 }

 bindFlows(): void {
  const subFlows = filterFlowsByProfile(
   this.flows.filter((f) => f.when.some((c) => c.kind === "sub")),
   this.home,
   this.activeProfile,
  );
  if (this.isSub && subFlows.length === 0 && !this.entries.some((e) => e.customType === FLOW_TYPE)) return;
  const mainFlows = filterFlowsByProfile(
   this.flows.filter((f) => !f.when.some((c) => c.kind === "sub")),
   this.home,
   this.activeProfile,
  );
  const activePool = this.isSub ? subFlows : mainFlows;
  const rt = createFlowRuntime({
   log: (row) => this.append({ ts: stamp(), kind: "flow", ...row, session: this.writer, root: this.project.root }),
   persist: (customType, data) => this.persist(customType, data),
   notify: (message) => this.notices.push(message),
   config: () => this.config,
   toolCalls: () => countToolCalls(this.entries, this.types),
   paused: () => this.paused,
   now: this.options.now,
   runId: this.options.runId,
   nativeToolChoice: () => "unknown",
   writer: () => this.writer,
   isSub: () => this.isSub,
   runtimeContext: () => this.runtimeCtx,
  });
  const last = readLastFlowSnapshots(this.entries);
  rt.restore(this.entries);
  rt.sync(activePool);
  for (const [key, { run, frames }] of last) {
   if (run.active !== true) continue;
   const loaded = (k: unknown) => activePool.find((x) => `${x.scope}/${x.id}` === k);
   if (loaded(key)?.hash !== run.hash || frames.some((frame) => loaded(frame?.key)?.hash !== frame?.run?.hash)) {
    this.persist(FLOW_TYPE, { key, run: { ...run, active: false } });
   }
  }
  for (const [call, data] of readOpenBindings(this.entries, this.types)) rt.importBinding(call, data);
  if (!this.options.readOnly && !this.isSub && this.activeProfile?.flows?.length) {
   rt.activateProfileFlows(this.activeProfile.flows);
  }
  this.flowRt = rt;
 }

 unseen(): string[] {
  const seen = new Set(this.entries.filter((e) => e.customType === this.types.notice).map((e) => entryData(e).text));
  const out = [...new Set(this.notices)].filter((n) => !seen.has(n));
  for (const text of out) this.persist(this.types.notice, { text });
  return out;
 }

 projection(): HookProjection {
  const spent = readSpentSession(this.entries);
  const sessionTools = readSessionTools(this.entries, this.types).map((t) => t.line);
  return {
   spent: [...spent].sort(),
   toolCalls: countToolCalls(this.entries, this.types),
   sessionTools,
   paused: this.paused,
   snapshots: this.flowRt?.snapshot() ?? [],
   flows: this.flows,
  };
 }

 armed(freshTurn = false): Reflex[] {
  const spent = readSpentSession(this.entries);
  const spentTurn = readSpentTurn(this.entries, this.types, freshTurn);
  let rejected: Set<string> | undefined;
  let poolBroken = false;
  if (this.reflexes.some((r) => r.scope === "harness")) {
   const cursorPath = verdictCursorPath(this.home, this.dialect.stateDir);
   const cursor = loadCursor(cursorPath);
   const pool = poolVerdicts(this.home, cursor);
   saveCursor(cursorPath, cursor);
   poolBroken = pool.errors.length > 0;
   if (poolBroken) this.notices.push(`reflex: harness delivery disabled — incomplete pool: ${pool.errors.join("; ")}`);
   else rejected = pool.identities;
  }
  const out: Reflex[] = [];
  for (const r of filterReflexesByProfile(this.reflexes, this.home, this.activeProfile)) {
   if (r.scope === "harness" && (poolBroken || rejected?.has(identityDigest(r)))) continue;
   if (r.once === "turn" && r.do === "inject" && spentTurn.has(r.hash)) continue;
   if (
    isHeldOut(r, {
     session: this.writer,
     learnedDir: r.scope === "harness" ? this.harnessAt : this.learnedAt,
     holdout: this.config.holdout,
    })
   ) {
    this.heldOut.add(r.hash);
    out.push({ ...r, state: "shadow" });
    continue;
   }
   out.push(r.once === "session" && r.state !== "shadow" && (spent.has(spendKeyOf(r)) || spent.has(r.hash)) ? { ...r, state: "shadow" } : r);
  }
  return out;
 }

 record(v: Verdict, event: ReflexEvent, delivered: Fired[] = [], call?: string): void {
  const hashes = new Set<string>();
  for (const f of delivered) {
   hashes.add(f.reflex.hash);
   if (f.reflex.once === "session") this.persist(SPENT_TYPE, { key: spendKeyOf(f.reflex), hash: f.reflex.hash });
   if (f.reflex.once === "turn" && f.reflex.do === "inject") this.persist(this.types.spentTurn, { hash: f.reflex.hash });
  }
  for (const f of v.fired) {
   this.append({
    ts: stamp(),
    kind: "fired",
    reflex: f.reflex.id,
    hash: f.reflex.hash,
    event,
    action: f.reflex.do,
    shadow: f.shadow,
    delivered: hashes.has(f.reflex.hash),
    snippet: f.reflex.body,
    ...(call !== undefined ? { call } : {}),
    ...(f.shadow && this.heldOut.has(f.reflex.hash) ? { holdout: true } : {}),
    session: this.writer,
    root: this.project.root,
   });
  }
 }

 // ---- events ----

 async prompt(input: Record<string, unknown>): Promise<HookOutcome> {
  if (this.isSub) return { kind: "noop" };
  const text = str(input.prompt) ?? "";
  if (!this.dialect.canVetoPrompt(hostProfile(this.dialect.host))) {
   this.append({ ts: stamp(), kind: "prompt", text, session: this.writer, root: this.project.root });
   return { kind: "noop" };
  }
  if (text.trim().startsWith("/")) {
   this.append({ ts: stamp(), kind: "prompt", text, session: this.writer, root: this.project.root });
   this.persist(this.types.prompt);
   return { kind: "noop" };
  }
  const activeFlows = this.flowRt?.activeFlows({ event: "prompt", fields: { text } }) ?? [];
  const resolved = await this.resolve(this.armed(true), { event: "prompt", fields: { text } }, activeFlows);
  if (!resolved) return { kind: "noop" };
  const v = resolved.verdict;
  this.append({ ts: stamp(), kind: "prompt", text, session: this.writer, root: this.project.root, ...signalMetadata(resolved) });
  if (!this.paused && v.block) {
   this.record(v, "prompt", [v.block]);
   return { kind: "block", event: "UserPromptSubmit", reason: attributedReason(v.block.reflex) };
  }
  if (!this.paused && v.ask) {
   this.record(v, "prompt");
   return {
    kind: "block",
    event: "UserPromptSubmit",
    reason: attributedReason(v.ask.reflex, `${v.ask.reflex.body}\n(needs confirmation, no UI)`),
   };
  }
  this.persist(this.types.prompt);
  this.flowRt?.start("prompt", { text });
  const flowText = this.flowRt?.stepText() ?? "";
  if (this.paused) {
   this.record(v, "prompt");
   return { kind: "noop" };
  }
  const inject = joinText(injectText(v), flowText);
  this.record(v, "prompt", inject ? v.inject : []);
  return inject ? { kind: "inject", event: "UserPromptSubmit", text: inject } : { kind: "noop" };
 }

 async tool(input: Record<string, unknown>): Promise<HookOutcome> {
  const name = str(input.tool_name) ?? "";
  const fields = extractToolFields(this.dialect.host, name, input.tool_input, this.dialect.toolInputOptions);
  const call = str(input.tool_use_id);
  const args = argKeys(input.tool_input);
  const toolArgs = plainObject(input.tool_input);
  const targets = [...new Set(collectToolTargets(fields, toolArgs))];
  const baseFields = fields.path === undefined && targets[0] !== undefined ? { ...fields, path: targets[0] } : fields;
  const outside = computeOutsideField(
   this.activeProfile,
   str(input.cwd) ?? this.project.root,
   homedir(),
   baseFields.tool,
   targets,
   baseFields.command,
  );
  const signalFields = outside !== undefined ? { ...baseFields, outside } : baseFields;
  const signalPaths = targets.length > 1 ? targets : undefined;
  const flowExtra =
   signalPaths !== undefined || toolArgs !== undefined
    ? { ...(signalPaths !== undefined ? { paths: signalPaths } : {}), ...(toolArgs !== undefined ? { args: toolArgs } : {}) }
    : undefined;
  this.persist(this.types.call, {
   line: `${baseFields.tool} ${baseFields.command ?? baseFields.path ?? ""}`.trim(),
   ...(call !== undefined ? { call } : {}),
  });
  const activeFlows = this.flowRt?.activeFlows({ event: "tool", fields: signalFields, ...flowExtra }) ?? [];
  const resolved = await this.resolve(
   this.armed(),
   {
    event: "tool",
    ...(signalPaths !== undefined ? { paths: signalPaths } : {}),
    ...(toolArgs !== undefined ? { args: toolArgs } : {}),
    fields: { ...signalFields, ...(this.isSub ? { sub: "1" } : {}) },
   },
   activeFlows,
  );
  if (!resolved) return { kind: "noop" };
  const v = resolved.verdict;
  this.append({
   ts: stamp(),
   kind: "tool",
   tool: baseFields.tool,
   ...(baseFields.command !== undefined ? { command: baseFields.command } : {}),
   ...(baseFields.path !== undefined ? { path: baseFields.path } : {}),
   ...(args !== undefined ? { args } : {}),
   ...(call !== undefined ? { call } : {}),
   session: this.writer,
   root: this.project.root,
   ...signalMetadata(resolved),
  });
  const isBackground = () => this.dialect.isBackgroundCall?.(name, input.tool_input) === true;
  const exportBound = () => {
   const bound = call !== undefined ? this.flowRt?.exportBinding(call) : undefined;
   if (bound) {
    const background = isBackground();
    this.persist(this.types.bind, { call, data: bound, ...(background ? { background: true } : {}) });
   }
  };
  if (this.paused) {
   if (this.flowRt) {
    this.flowRt.start("tool", signalFields, flowExtra);
    if (this.flowRt.guardTool(signalFields, call, flowExtra) === undefined) exportBound();
   }
   this.record(v, "tool", [], call);
   return { kind: "noop" };
  }
  if (v.block) {
   this.record(v, "tool", [v.block], call);
   return { kind: "block", event: "PreToolUse", reason: attributedReason(v.block.reflex) };
  }
  if (this.flowRt?.wouldBlockTool(signalFields, flowExtra)) {
   const flowBlock = this.flowRt.guardTool(signalFields, call, flowExtra);
   if (flowBlock !== undefined) {
    this.record(v, "tool", [], call);
    return { kind: "block", event: "PreToolUse", reason: flowBlock };
   }
  }
  if (v.ask) {
   const startBlock = this.flowRt?.previewToolStartBlock(signalFields, flowExtra);
   if (startBlock !== undefined) {
    this.record(v, "tool", [], call);
    return { kind: "block", event: "PreToolUse", reason: startBlock };
   }
   if (!this.dialect.supportsToolAsk) {
    this.record(v, "tool", [], call);
    return {
     kind: "block",
     event: "PreToolUse",
     reason: attributedReason(v.ask.reflex, `${v.ask.reflex.body}\n(needs confirmation, no UI)`),
    };
   }
   this.record(v, "tool", [v.ask], call);
   if (call !== undefined) {
    const background = isBackground();
    const { tool, command, path } = baseFields;
    this.persist(this.types.ask, {
     call,
     reflex: v.ask.reflex.id,
     hash: v.ask.reflex.hash,
     fields: { tool, command, path },
     ...(background ? { background: true } : {}),
    });
   }
   return { kind: "ask", event: "PreToolUse", reason: attributedReason(v.ask.reflex) };
  }
  let flowBlock: string | undefined;
  if (this.flowRt) {
   this.flowRt.start("tool", signalFields, flowExtra);
   flowBlock = this.flowRt.guardTool(signalFields, call, flowExtra);
   if (flowBlock === undefined) exportBound();
  }
  if (flowBlock !== undefined) {
   this.record(v, "tool", [], call);
   return { kind: "block", event: "PreToolUse", reason: flowBlock };
  }
  const reflexText = injectText(v);
  const midBatch = this.midBatch();
  const inject = joinText(reflexText, midBatch ? "" : this.flowRt?.stepText() ?? "");
  this.record(v, "tool", reflexText ? v.inject : [], call);
  return inject ? { kind: "inject", event: "PreToolUse", text: inject } : { kind: "noop" };
 }

 async result(input: Record<string, unknown>, failed: boolean): Promise<HookOutcome> {
  const name = str(input.tool_name) ?? "";
  const tool = extractToolFields(this.dialect.host, name, undefined, this.dialect.toolInputOptions).tool;
  const call = str(input.tool_use_id);
  const errText = failed ? str(input.error) ?? "" : "";
  const refused = failed && (this.dialect.isToolRefusal?.(input, errText) ?? false);
  const { text, flowText } = failed
   ? { text: errText, flowText: refused ? "" : errText }
   : extractResultText(this.dialect.host, name, input.tool_response);
  const resultEvent: HookEvent = failed ? "PostToolUseFailure" : "PostToolUse";

  if (!this.dialect.canParseErrors(hostProfile(this.dialect.host))) {
   this.append({
    ts: stamp(),
    kind: "result",
    tool,
    error: failed,
    text,
    ...(call !== undefined ? { call } : {}),
    session: this.writer,
    root: this.project.root,
   });
   return { kind: "noop" };
  }

  let pendingFields: Record<string, string | undefined> | undefined;
  let pendingBackground = false;
  let flowBlock: string | undefined;
  if (call !== undefined) {
   const pending = this.entries.find((e) => e.customType === this.types.ask && entryData(e).call === call);
   const settled = this.entries.some((e) => e.customType === this.types.asked && entryData(e).call === call);
   if (pending && !settled) {
    this.persist(this.types.asked, { call });
    const d = entryData(pending);
    if (!refused) {
     if (typeof d.reflex === "string" && typeof d.hash === "string") {
      this.append({ ts: stamp(), kind: "override", reflex: d.reflex, hash: d.hash, root: this.project.root });
     }
     if (d.fields && typeof d.fields === "object" && !Array.isArray(d.fields)) {
      const saved = d.fields as Record<string, unknown>;
      const admitted = str(saved.tool);
      if (admitted !== undefined) {
       const observed =
        tool === admitted ? extractToolFields(this.dialect.host, name, input.tool_input, this.dialect.toolInputOptions) : undefined;
       pendingFields = {
        tool: admitted,
        command: observed?.command ?? str(saved.command),
        path: observed?.path ?? str(saved.path),
        content: observed?.content,
       };
       pendingBackground = d.background === true;
      }
     }
    }
   }
  }
  if (this.flowRt) {
   if (pendingFields) {
    const rawArgs = plainObject(input.tool_input);
    const pendingTargets = [...new Set(collectToolTargets(pendingFields, rawArgs))];
    if (pendingFields.path === undefined && pendingTargets[0] !== undefined) {
     pendingFields.path = pendingTargets[0];
    }
    const pendingOutside = computeOutsideField(
     this.activeProfile,
     str(input.cwd) ?? this.project.root,
     homedir(),
     pendingFields.tool ?? tool,
     pendingTargets,
     pendingFields.command,
    );
    if (pendingOutside !== undefined && pendingFields.outside === undefined) {
     pendingFields.outside = pendingOutside;
    }
    const pendingPaths = pendingTargets.length > 1 ? pendingTargets : undefined;
    const pendingArgs =
     pendingPaths !== undefined || rawArgs !== undefined
      ? { ...(pendingPaths !== undefined ? { paths: pendingPaths } : {}), ...(rawArgs !== undefined ? { args: rawArgs } : {}) }
      : undefined;
    if (!this.flowRt.wouldBlockTool(pendingFields, pendingArgs)) this.flowRt.start("tool", pendingFields, pendingArgs);
    flowBlock = this.flowRt.guardTool(pendingFields, call, pendingArgs);
   }
   const background =
    pendingBackground ||
    (call !== undefined &&
     this.entries.some((e) => e.customType === this.types.bind && entryData(e).call === call && entryData(e).background === true));
   if (background) this.flowRt.result(call, flowText, failed, "running");
   else {
    this.flowRt.start("result", { tool, text });
    this.flowRt.result(call, flowText, failed);
   }
   if (call !== undefined && this.entries.some((e) => e.customType === this.types.bind && entryData(e).call === call)) {
    this.persist(this.types.unbind, { call });
   }
   if (this.dialect.supportsPostToolBatch && !this.midBatch()) this.persist(this.types.resulted);
  }
  const resolved = await this.resolve(resultRules(this.armed(), this.lane, failed), {
   event: "result",
   fields: { tool, text, error: failed ? "1" : undefined, ...(this.isSub ? { sub: "1" } : {}) },
  });
  if (!resolved) return { kind: "noop" };
  const v = resolved.verdict;
  this.append({
   ts: stamp(),
   kind: "result",
   tool,
   error: failed,
   text,
   ...(call !== undefined ? { call } : {}),
   session: this.writer,
   root: this.project.root,
   ...signalMetadata(resolved),
  });
  if (flowBlock !== undefined) {
   this.record(v, "result", [], call);
   return { kind: "block", event: resultEvent, reason: flowBlock };
  }
  if (this.paused) {
   this.record(v, "result", [], call);
   return { kind: "noop" };
  }
  const reflexText = injectText(v);
  const flowStep = !this.dialect.supportsPostToolBatch ? this.flowRt?.stepText() ?? "" : "";
  const combined = joinText(reflexText, flowStep);
  this.record(v, "result", reflexText ? v.inject : [], call);
  return combined ? { kind: "inject", event: resultEvent, text: combined } : { kind: "noop" };
 }

 async stop(input: Record<string, unknown>): Promise<HookOutcome> {
  if (this.isSub) return { kind: "noop" };
  const text = str(input.last_assistant_message) ?? "";
  if (!this.dialect.canEnforceStop(hostProfile(this.dialect.host))) {
   this.append({ ts: stamp(), kind: "stop", text, sourceTruncated: false, session: this.writer, root: this.project.root });
   return { kind: "noop" };
  }
  const prompt = sinceType(this.entries, this.types.prompt);
  const sessionTools = readSessionTools(this.entries, this.types);
  const tools = sessionTools.filter((t) => t.i >= prompt).map((t) => t.line);
  const resolved = await this.resolve(this.armed(), {
   event: "stop",
   fields: {
    text,
    tools: tools.join("\n"),
    session_tools: joinTail(sessionTools.map((t) => t.line)),
    tool_calls: String(countToolCalls(this.entries, this.types)),
   },
  });
  if (!resolved) return { kind: "noop" };
  this.append({ ts: stamp(), kind: "stop", text, sourceTruncated: false, session: this.writer, root: this.project.root, ...signalMetadata(resolved) });
  if (this.paused) return { kind: "noop" };
  const v = resolved.verdict;
  const continuing = input.stop_hook_active === true;
  const block = (reason: string): HookOutcome => {
   this.persist(this.types.round);
   return { kind: "block", event: "Stop", reason };
  };
  if (v.block) {
   this.record(v, "stop", [v.block]);
   return block(attributedReason(v.block.reflex));
  }
  const flowBlock = this.flowRt?.stop();
  if (flowBlock !== undefined) {
   this.record(v, "stop");
   return block(flowBlock);
  }
  if (v.ask) {
   this.record(v, "stop");
   return continuing ? { kind: "noop" } : block(attributedReason(v.ask.reflex));
  }
  const inject = injectText(v);
  const injected = this.entries
   .slice(sinceType(this.entries, this.types.prompt, this.types.batch))
   .some((e) => e.customType === this.types.stopInject);
  if (inject && !injected && !continuing) {
   this.persist(this.types.stopInject);
   this.persist(this.types.round);
   this.record(v, "stop", v.inject);
   return { kind: "inject", event: "Stop", text: inject };
  }
  this.record(v, "stop");
  return { kind: "noop" };
 }

 batch(): HookOutcome {
  for (const e of this.entries) {
   const call = entryData(e).call;
   if (
    e.customType === this.types.ask &&
    typeof call === "string" &&
    !this.entries.some((x) => x.customType === this.types.asked && entryData(x).call === call)
   ) {
    this.persist(this.types.asked, { call });
   }
  }
  this.flowRt?.turn();
  this.persist(this.types.batch);
  const flowText = this.flowRt?.stepText() ?? "";
  return flowText ? { kind: "inject", event: "PostToolBatch", text: flowText } : { kind: "noop" };
 }

 sessionStart(): HookOutcome {
  if (this.untrusted > 0) {
   this.notices.push(`reflex: ${this.untrusted} untrusted project file(s) — review them, then run ${this.dialect.commandName} trust`);
  }
  if (this.invalid > 0) {
   this.notices.push(`reflex: ${this.invalid} invalid rule file(s) — ${this.dialect.commandName} status lists them`);
  }
  return { kind: "noop" };
 }

 sessionEnd(input: Record<string, unknown>): HookOutcome {
  if (this.isSub || this.entries.slice(sinceType(this.entries, this.types.start)).some((e) => e.customType === this.types.end)) {
   return { kind: "noop" };
  }
  const endedAt = Date.now();
  const start = this.entries[sinceType(this.entries, this.types.start) - 1];
  const binding = start ? entryData(start) : {};
  const startedAt = binding.startedAt;
  const elapsed_ms = validUsageNumber(startedAt, true) ? Math.max(0, endedAt - startedAt) : undefined;
  let usage: Record<string, unknown> = {};
  try {
   if (this.dialect.extractTranscriptUsage) {
    usage = this.dialect.extractTranscriptUsage(input, binding, this.hostSession);
   }
  } catch {
   // Usage is optional; SessionEnd and its journal counters still run.
  }
  this.persist(this.types.end);
  let journalBytes: number | undefined;
  try {
   journalBytes = statSync(this.journal).size;
  } catch {
   journalBytes = undefined;
  }
  this.append({
   ts: stamp(),
   kind: "end",
   session: this.writer,
   root: this.project.root,
   ...usage,
   ...(elapsed_ms !== undefined ? { elapsed_ms } : {}),
   ...(journalBytes !== undefined ? { journalBytes } : {}),
   journalEntries: this.entries.length,
  });
  return { kind: "noop" };
 }
}

/**
 * Host-neutral process-per-hook lifecycle engine.
 * Never throws into the host: any internal failure returns `{ exitCode: 0 }`.
 */
export async function runHookEngine(
 dialect: HookDialect,
 event: string,
 rawStdin: string,
 opts: HookOptions = {},
): Promise<HookProcessResult> {
 try {
  if (!(dialect.events as readonly string[]).includes(event)) return { exitCode: 0 };
  let input: Record<string, unknown>;
  try {
   const parsed: unknown = JSON.parse(rawStdin);
   if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { exitCode: 0 };
   input = parsed as Record<string, unknown>;
  } catch {
   return { exitCode: 0 };
  }
  const session = str(input.session_id);
  const cwd = str(input.cwd);
  if (!session || !cwd) return { exitCode: 0 };
  const agent = str(input.agent_id) || undefined;
  const home = opts.home ?? reflexHome();
  const writerKey = agent ? `${session}:${agent}` : session;
  const journal = journalPath(home, writerKey, dialect.stateDir);
  return await withLock(journal, async () => {
   const h = new HookSession(dialect, home, journal, writerKey, agent, opts);
   h.resolveRuntimeContext(input);
   h.resolveProject(cwd, opts.git ?? defaultGit);
   h.load();
   if (!opts.readOnly) h.begin(event as HookEvent, input);
   h.bindFlows();
   if (opts.readOnly) {
    opts.observe?.(h.projection());
    return { exitCode: 0 };
   }
   h.bindJudge();
   let outcome: HookOutcome;
   switch (event as HookEvent) {
    case "SessionStart":
     outcome = h.sessionStart();
     sweepJournals(home, journal, journalDays(home, dialect.journalDaysConfigKey), dialect.stateDir);
     break;
    case "UserPromptSubmit":
     outcome = await h.prompt(input);
     break;
    case "PreToolUse":
     outcome = await h.tool(input);
     break;
    case "PostToolUse":
     outcome = await h.result(input, false);
     break;
    case "PostToolUseFailure":
     outcome = await h.result(input, true);
     break;
    case "PostToolBatch":
     outcome = h.batch();
     break;
    case "Stop":
     outcome = await h.stop(input);
     break;
    case "SessionEnd":
     outcome = h.sessionEnd(input);
     break;
   }
   const takeNotices = () => (event === "SessionEnd" ? [] : h.unseen());
   const result = dialect.formatOutcome(outcome, takeNotices);
   opts.observe?.(h.projection());
   return result;
  });
 } catch {
  return { exitCode: 0 };
 }
}
