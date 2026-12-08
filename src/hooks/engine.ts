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
 eligible,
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
 collectClaim,
 createFlowRuntime,
 DEFAULT_PROVIDER_TIMEOUT_MS,
 FLOW_TYPE,
 hasProviderHook,
 JUDGE_TYPE,
 judgeUnavailable,
 notifyOnSignal,
 resolveSignal,
 restoreProviders,
 runBounded,
 safeBlockForTool,
 safeExemptTool,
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
 FlowClaim,
 FlowSnapshot,
 ForecastFileV1,
 HostCapabilities,
 HostName,
 HostProvider,
 HostProviderContext,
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
 type DeferredDelivery,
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
 readDeferredInjectEntries,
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
 withAsyncLock,
} from "./journal.ts";
import { HOOK_EVENTS, reflexHome, type EngineHookEvent, type HookEvent } from "./constants.ts";
import { createBoundedExec } from "./providers.ts";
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

export { HOOK_EVENTS, JUDGE_TYPE, reflexHome, type EngineHookEvent, type HookEvent };

export type HookOutput = Record<string, unknown>;

export type HookOutcome =
 | { kind: "noop" }
 | { kind: "inject"; event: EngineHookEvent; text: string }
 | { kind: "block"; event: EngineHookEvent; reason: string }
 | { kind: "ask"; event: EngineHookEvent; reason: string };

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
 /** Default role `kind` when `REFLEX_KIND` is not set (e.g., from `--kind <role>` in an agent bundle). */
 kind?: string;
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
 /** Optional host-specific providers implementing SPEC §12.2 (`getClaim`, `exemptTool`, `beforeBlock`, `enrichRefusal`, `observeExternalFlow`, `onSignal`, `onRestore`). */
 providers?: readonly HostProvider[];
 /** Optional timeout in ms for async provider hooks; default `DEFAULT_PROVIDER_TIMEOUT_MS` (3000). */
 providerTimeoutMs?: number;
}

export interface HookDialect {
 readonly host: HostName;
 readonly stateDir: string;
 readonly journalPrefix: string;
 readonly journalDaysConfigKey: string;
 readonly commandName: string;
 readonly events: readonly string[];
 readonly supportsPostToolBatch: boolean;
 readonly supportsToolAsk: boolean;
 readonly deferToolInject?: boolean;
 readonly noticesOnPromptOnly?: boolean;
 /** True when the host omits tool stdout on PostToolUse (e.g. Antigravity); exposes `ctx.stdout = undefined` to providers. */
 readonly omitsToolStdout?: boolean;
 readonly toolInputOptions?: ToolInputOptions;

 mapEvent?(event: string): EngineHookEvent | undefined;
 parseInput?(raw: unknown, event: EngineHookEvent): Record<string, unknown> | undefined;
 isResultError?(input: Record<string, unknown>): boolean;

 canVetoPrompt(caps: HostCapabilities): boolean;
 canInjectPrompt?(caps: HostCapabilities): boolean;
 canParseErrors(caps: HostCapabilities): boolean;
 canEnforceStop(caps: HostCapabilities): boolean;

 isBackgroundCall?(toolName: string, toolInput: unknown): boolean;
 isToolRefusal?(input: Record<string, unknown>, errText: string): boolean;
 bindTranscriptStart?(input: Record<string, unknown>, caps: HostCapabilities): Record<string, unknown> | undefined;
 extractTranscriptUsage?(input: Record<string, unknown>, startBinding: Record<string, unknown>, hostSession: string): Record<string, unknown>;

 formatOutcome(outcome: HookOutcome, takeNotices: () => string[], event?: EngineHookEvent): HookProcessResult;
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
 readonly providers: readonly HostProvider[];
 readonly providerTimeoutMs: number;
 claim: FlowClaim | undefined;
 private pendingCommits: Array<() => void> = [];

 commitPending(): void {
  const commits = this.pendingCommits;
  this.pendingCommits = [];
  for (const fn of commits) fn();
 }

 constructor(
  readonly dialect: HookDialect,
  readonly home: string,
  readonly journal: string,
  readonly hostSession: string,
  readonly controlSession: string,
  readonly agent: string | undefined,
  readonly options: HookOptions = {},
 ) {
  this.types = journalTypes(dialect.journalPrefix);
  this.entries = readJournal(journal);
  const binding = this.entries[sinceType(this.entries, this.types.start) - 1];
  const writer = binding ? str(entryData(binding).writer) : undefined;
  this.writer = writer ?? hostSession;
  this.providers = options.providers ?? [];
  this.providerTimeoutMs = options.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
 }

 buildProviderCtx(cwd: string, extra: Partial<HostProviderContext> = {}): HostProviderContext {
  const isCurrent = () => this.options.signal?.aborted !== true;
  return {
   cwd,
   projectRoot: this.project?.root,
   sessionId: this.writer,
   controlSessionId: this.controlSession,
   isSub: this.isSub,
   paused: this.paused,
   isCurrent,
   ...(this.options.signal !== undefined ? { signal: this.options.signal } : {}),
   exec: createBoundedExec(this.project?.root ?? cwd),
   persist: (customType, data) => {
    if (isCurrent()) this.persist(customType, data);
   },
   ...extra,
  };
 }

 restoreHostProviders(cwd: string): void {
  if (this.providers.length === 0) return;
  const pCtx = this.buildProviderCtx(cwd);
  restoreProviders(this.providers, this.entries, pCtx);
  if (hasProviderHook(this.providers, "getClaim")) {
   this.claim = collectClaim(this.providers, pCtx);
  }
 }

 async observeExternalFlows(cwd: string, extra: Partial<HostProviderContext> = {}): Promise<void> {
  if (this.isSub || this.paused || !this.flowRt || this.providers.length === 0 || !hasProviderHook(this.providers, "observeExternalFlow")) {
   return;
  }
  const pCtx = this.buildProviderCtx(cwd, extra);
  await this.flowRt.observeExternalFlows(pCtx, pCtx.isCurrent);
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
  let rawKind: string | undefined;
  if (this.isSub) {
   const inputRole = str(input.agent_type)?.trim();
   const persistedRoleEntry = [...this.entries].reverse().find((e) => e.customType === this.types.subkind);
   const persistedRole = persistedRoleEntry ? str(entryData(persistedRoleEntry).kind)?.trim() : undefined;
   const validInputRole = inputRole && inputRole.toLowerCase() !== "main" && VALID_ROLE_ID.test(inputRole) ? inputRole : undefined;
   const validPersistedRole =
    persistedRole && persistedRole.toLowerCase() !== "main" && VALID_ROLE_ID.test(persistedRole) ? persistedRole : undefined;
   const subKind = validInputRole ?? validPersistedRole;
   if (validInputRole && validInputRole !== validPersistedRole) {
    this.persist(this.types.subkind, { kind: validInputRole });
   }
   rawKind = subKind || process.env.REFLEX_KIND?.trim() || this.options.kind?.trim();
  } else {
   rawKind = process.env.REFLEX_KIND?.trim() || this.options.kind?.trim();
  }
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

 /** Resolve a tool signal, then let a provider mark an eligible un-matched `do: block` rule firing. */
 private async resolveTool(
  rules: Reflex[],
  signal: Signal,
  activeFlows: readonly ActiveFlowRef[],
 ): Promise<SignalResolution | undefined> {
  const result = await this.resolve(rules, signal, activeFlows);
  if (!result || result.verdict.block || !hasProviderHook(this.providers, "blockForTool")) return result;
  const rule = rules.find((r) =>
   r.on === "tool" && r.do === "block" && r.state !== "shadow"
   && eligible(r, signal, { activeFlows, ...this.runtimeCtx }) && safeBlockForTool(this.providers, r, signal));
  if (!rule) return result;
  const hit: Fired = { reflex: rule, shadow: false };
  return { ...result, verdict: { inject: [], block: hit, fired: [...result.verdict.fired, hit] } };
 }

 begin(event: EngineHookEvent, input: Record<string, unknown>): boolean {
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
  const profileFlowKeys = new Set(this.activeProfile?.flows ?? []);
  const subFlows = filterFlowsByProfile(
   this.flows.filter((f) => f.when.some((c) => c.kind === "sub") || (this.isSub && profileFlowKeys.has(`${f.scope}/${f.id}`))),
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
   ...(this.isSub && profileFlowKeys.size > 0 ? { inherited: () => profileFlowKeys } : {}),
   runtimeContext: () => this.runtimeCtx,
   claim: () => this.claim,
   providers: this.providers,
   providerTimeoutMs: this.providerTimeoutMs,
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
  if (!this.options.readOnly && this.activeProfile?.flows?.length) {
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

 armed(freshTurn = false, toolSignal?: Signal, pCtx?: HostProviderContext): Reflex[] {
  const spent = readSpentSession(this.entries);
  const spentTurn = readSpentTurn(this.entries, this.types, freshTurn);
  const reservedSession = new Set<string>();
  const reservedTurn = new Set<string>();
  if (this.dialect.deferToolInject) {
   const turnFrom = sinceType(this.entries, this.types.prompt, this.types.round, this.types.batch);
   for (const entry of readDeferredInjectEntries(this.entries, this.types)) {
    for (const item of entry.deliveries) {
     if (item.once === "session") {
      reservedSession.add(item.key);
      reservedSession.add(item.hash);
     }
     if (!freshTurn && entry.index >= turnFrom && item.once === "turn" && item.action === "inject") {
      reservedTurn.add(item.hash);
     }
    }
   }
  }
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
   if (r.once === "turn" && r.do === "inject" && (spentTurn.has(r.hash) || reservedTurn.has(r.hash))) continue;
   if (toolSignal && this.providers.length > 0 && safeExemptTool(this.providers, r, toolSignal, pCtx)) continue;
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
   const key = spendKeyOf(r);
   const used = spent.has(key) || spent.has(r.hash) || reservedSession.has(key) || reservedSession.has(r.hash);
   out.push(r.once === "session" && r.state !== "shadow" && used ? { ...r, state: "shadow" } : r);
  }
  return out;
 }

 record(v: Verdict, event: ReflexEvent, delivered: Fired[] = [], call?: string, defer?: ReadonlySet<Fired>): void {
  const hashes = new Set<string>();
  for (const f of delivered) {
   hashes.add(f.reflex.hash);
   if (f.reflex.once === "session") this.persist(SPENT_TYPE, { key: spendKeyOf(f.reflex), hash: f.reflex.hash });
   if (f.reflex.once === "turn" && f.reflex.do === "inject") this.persist(this.types.spentTurn, { hash: f.reflex.hash });
  }
  for (const f of v.fired) {
   if (defer?.has(f)) continue;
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

 private makeDeferredDeliveries(injects: readonly Fired[], event: ReflexEvent, call?: string): DeferredDelivery[] {
  return injects.map((f) => ({
   reflex: f.reflex.id,
   hash: f.reflex.hash,
   key: spendKeyOf(f.reflex),
   event,
   action: f.reflex.do,
   snippet: f.reflex.body,
   ...(f.reflex.once !== undefined ? { once: f.reflex.once } : {}),
   ...(call !== undefined ? { call } : {}),
  }));
 }

 private commitDeferredDeliveries(deliveries: readonly DeferredDelivery[], persistTurnSpend: boolean): void {
  for (const item of deliveries) {
   if (item.once === "session") this.persist(SPENT_TYPE, { key: item.key, hash: item.hash });
   if (persistTurnSpend && item.once === "turn" && item.action === "inject") {
    this.persist(this.types.spentTurn, { hash: item.hash });
   }
   this.append({
    ts: stamp(),
    kind: "fired",
    reflex: item.reflex,
    hash: item.hash,
    event: item.event,
    action: item.action,
    shadow: false,
    delivered: true,
    snippet: item.snippet,
    ...(item.call !== undefined ? { call: item.call } : {}),
    session: this.writer,
    root: this.project.root,
   });
  }
 }

 // ---- events ----

 async prompt(input: Record<string, unknown>): Promise<HookOutcome> {
  if (this.isSub) return { kind: "noop" };
  const text = str(input.prompt) ?? "";
  const promptCwd = str(input.cwd) ?? this.project.root;
  const promptSignal: Signal = { event: "prompt", fields: { text } };
  if (this.providers.length > 0) {
   const pCtx = this.buildProviderCtx(promptCwd);
   await notifyOnSignal(this.providers, promptSignal, input, pCtx, this.providerTimeoutMs);
   if (!pCtx.isCurrent()) return { kind: "noop" };
   if (hasProviderHook(this.providers, "getClaim")) this.claim = collectClaim(this.providers, pCtx);
  }
  const caps = hostProfile(this.dialect.host);
  const canVeto = this.dialect.canVetoPrompt(caps);
  const canInject = this.dialect.canInjectPrompt ? this.dialect.canInjectPrompt(caps) : canVeto;
  if (!canVeto && !canInject) {
   this.append({ ts: stamp(), kind: "prompt", text, session: this.writer, root: this.project.root });
   return { kind: "noop" };
  }
  if (text.trim().startsWith("/")) {
   this.append({ ts: stamp(), kind: "prompt", text, session: this.writer, root: this.project.root });
   this.persist(this.types.prompt);
   return { kind: "noop" };
  }
  const activeFlows = this.flowRt?.activeFlows({ event: "prompt", fields: { text } }) ?? [];
  const armedRules = this.armed(true);
  let resolved = await this.resolve(armedRules, promptSignal, activeFlows);
  if (!resolved) return { kind: "noop" };
  if (!this.paused && !canVeto && canInject && (resolved.verdict.block || resolved.verdict.ask)) {
   const injectRules = armedRules.filter((r) => r.do === "inject");
   if (injectRules.length > 0) {
    const injRes = await this.resolve(injectRules, promptSignal, activeFlows);
    if (!injRes) return { kind: "noop" };
    const existingHashes = new Set(resolved.verdict.fired.map((f) => f.reflex.hash));
    const mergedFired = [...resolved.verdict.fired];
    for (const f of injRes.verdict.fired) {
     if (!existingHashes.has(f.reflex.hash)) {
      existingHashes.add(f.reflex.hash);
      mergedFired.push(f);
     }
    }
    const mergeUnique = <T extends { hash: string }>(a?: T[], b?: T[]): T[] | undefined => {
     if (!a?.length) return b;
     if (!b?.length) return a;
     const seen = new Set(a.map((x) => x.hash));
     return [...a, ...b.filter((x) => !seen.has(x.hash))];
    };
    const mergedJudges = mergeUnique(resolved.judges, injRes.judges);
    const mergedForecasts = mergeUnique(resolved.forecast_checks, injRes.forecast_checks);
    resolved = {
     ...resolved,
     verdict: { ...resolved.verdict, inject: injRes.verdict.inject, fired: mergedFired },
     ...(mergedJudges ? { judges: mergedJudges.slice(0, 40) } : {}),
     ...(resolved.judges_truncated || injRes.judges_truncated || (mergedJudges && mergedJudges.length > 40) ? { judges_truncated: true } : {}),
     ...(mergedForecasts ? { forecast_checks: mergedForecasts.slice(0, 40) } : {}),
    };
   }
  }
  const v = resolved.verdict;
  this.append({ ts: stamp(), kind: "prompt", text, session: this.writer, root: this.project.root, ...signalMetadata(resolved) });
  if (!this.paused && v.block && canVeto) {
   this.record(v, "prompt", [v.block]);
   return { kind: "block", event: "UserPromptSubmit", reason: attributedReason(v.block.reflex) };
  }
  if (!this.paused && v.ask && canVeto) {
   this.record(v, "prompt");
   return {
    kind: "block",
    event: "UserPromptSubmit",
    reason: attributedReason(v.ask.reflex, `${v.ask.reflex.body}\n(needs confirmation, no UI)`),
   };
  }
  this.persist(this.types.prompt);
  this.flowRt?.start("prompt", { text });
  await this.observeExternalFlows(promptCwd);
  if (this.options.signal?.aborted) return { kind: "noop" };
  if (!canInject) {
   this.record(v, "prompt");
   return { kind: "noop" };
  }
  const flowText = this.flowRt?.stepText() ?? "";
  if (this.paused) {
   this.record(v, "prompt");
   return { kind: "noop" };
  }
  if (this.dialect.noticesOnPromptOnly) {
   if (this.stopped.length > 0) {
    this.notices.push(
     `reflex: rule loading stopped at a cap (${this.stopped.join(", ")}) — later rules there are absent; run ${this.dialect.commandName} status`,
    );
   }
   if (this.untrusted > 0) {
    this.notices.push(`reflex: ${this.untrusted} untrusted project file(s) — review them, then run ${this.dialect.commandName} trust`);
   }
   if (this.invalid > 0) {
    this.notices.push(`reflex: ${this.invalid} invalid rule file(s) — ${this.dialect.commandName} status lists them`);
   }
  }
  const deferredEntries = this.dialect.deferToolInject ? readDeferredInjectEntries(this.entries, this.types) : [];
  const deferred = deferredEntries.map((e) => e.text);
  const deferredDeliveries = deferredEntries.flatMap((e) => e.deliveries);
  const ruleInject = injectText(v);
  const inject = joinText(...deferred, ruleInject, flowText);
  if (deferred.length > 0) {
   this.pendingCommits.push(() => {
    this.persist(this.types.deferFlush);
    this.commitDeferredDeliveries(deferredDeliveries, false);
   });
  }
  this.record(v, "prompt", ruleInject ? v.inject : []);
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
  const toolCwd = str(input.cwd) ?? this.project.root;
  const toolSignal: Signal = {
   event: "tool",
   ...(signalPaths !== undefined ? { paths: signalPaths } : {}),
   ...(toolArgs !== undefined ? { args: toolArgs } : {}),
   fields: { ...signalFields, ...(this.isSub ? { sub: "1" } : {}) },
  };
  const pCtx =
   this.providers.length > 0
    ? this.buildProviderCtx(toolCwd, {
       command: baseFields.command,
       toolInput: toolArgs,
       commandCwd: str(toolArgs?.cwd) ?? str(toolArgs?.Cwd),
      })
    : undefined;
  if (pCtx) {
   await notifyOnSignal(this.providers, toolSignal, input, pCtx, this.providerTimeoutMs);
   if (!pCtx.isCurrent()) return { kind: "noop" };
   if (hasProviderHook(this.providers, "getClaim")) this.claim = collectClaim(this.providers, pCtx);
  }
  const activeFlows = this.flowRt?.activeFlows({ event: "tool", fields: signalFields, ...flowExtra }) ?? [];
  let resolved = await this.resolveTool(this.armed(false, toolSignal, pCtx), toolSignal, activeFlows);
  if (!resolved) return { kind: "noop" };
  if (!this.paused && pCtx && hasProviderHook(this.providers, "beforeBlock")) {
   const allowedKeys = new Set<string>();
   const checkedKeys = new Set<string>();
   for (;;) {
    const blockingHits = resolved.verdict.fired.filter(
     (hit) => !hit.shadow && hit.reflex.do === "block" && !checkedKeys.has(`${hit.reflex.path}\0${hit.reflex.hash}`),
    );
    if (blockingHits.length === 0) break;
    let newlyAllowed = false;
    for (const hit of blockingHits) {
     const key = `${hit.reflex.path}\0${hit.reflex.hash}`;
     checkedKeys.add(key);
     let exempted = false;
     for (const p of this.providers) {
      let beforeBlock: HostProvider["beforeBlock"];
      try {
       beforeBlock = p?.beforeBlock;
      } catch {
       continue;
      }
      if (typeof beforeBlock !== "function") continue;
      const allow = await runBounded(() => beforeBlock.call(p, hit.reflex, toolSignal, pCtx), this.providerTimeoutMs, false);
      if (!pCtx.isCurrent()) return { kind: "noop" };
      if (allow === true) {
       exempted = true;
       break;
      }
     }
     if (exempted) {
      allowedKeys.add(key);
      newlyAllowed = true;
     }
    }
    if (!newlyAllowed) break;
    const rearmed = this.armed(false, toolSignal, pCtx).filter((r) => !allowedKeys.has(`${r.path}\0${r.hash}`));
    resolved = await this.resolveTool(rearmed, toolSignal, activeFlows);
    if (!resolved || !pCtx.isCurrent()) return { kind: "noop" };
   }
  }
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
   if (pCtx) {
    const blocks = v.fired.filter((hit) => !hit.shadow && hit.reflex.do === "block");
    const reasons: string[] = [];
    for (const hit of blocks) {
     const extras: string[] = [];
     for (const p of this.providers) {
      let enrichRefusal: HostProvider["enrichRefusal"];
      try {
       enrichRefusal = p?.enrichRefusal;
      } catch {
       continue;
      }
      if (typeof enrichRefusal !== "function") continue;
      const extra = await runBounded(() => enrichRefusal.call(p, hit.reflex, toolSignal, pCtx), this.providerTimeoutMs, undefined);
      if (!pCtx.isCurrent()) return { kind: "noop" };
      if (typeof extra === "string") {
       const cleaned = extra.replace(/^(?:\r?\n)+/, "");
       if (cleaned.trim() !== "") extras.push(cleaned);
      }
     }
     reasons.push(attributedReason(hit.reflex, extras.length > 0 ? `${hit.reflex.body}\n\n${extras.join("\n\n")}` : hit.reflex.body));
    }
    this.record(v, "tool", blocks, call);
    return { kind: "block", event: "PreToolUse", reason: reasons.join("\n\n") };
   }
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
  if (this.dialect.deferToolInject) {
   const deferredFired = reflexText ? v.inject : [];
   this.record(v, "tool", [], call, deferredFired.length > 0 ? new Set(deferredFired) : undefined);
   if (inject) {
    const deliveries = this.makeDeferredDeliveries(deferredFired, "tool", call);
    this.persist(this.types.deferInject, {
     text: inject,
     sourceEvent: "PreToolUse",
     ...(call !== undefined ? { call } : {}),
     ...(deliveries.length > 0 ? { deliveries } : {}),
    });
   }
   return { kind: "noop" };
  }
  this.record(v, "tool", reflexText ? v.inject : [], call);
  return inject ? { kind: "inject", event: "PreToolUse", text: inject } : { kind: "noop" };
 }

 async result(input: Record<string, unknown>, failed: boolean): Promise<HookOutcome> {
  const effectiveFailed = failed || (this.dialect.isResultError?.(input) ?? false);
  const name = str(input.tool_name) ?? "";
  const toolInputObj = plainObject(input.tool_input);
  const extractedTool = extractToolFields(this.dialect.host, name, toolInputObj, this.dialect.toolInputOptions);
  const tool = extractedTool.tool;
  const call = str(input.tool_use_id);
  const errText = effectiveFailed ? str(input.error) ?? "" : "";
  const refused = effectiveFailed && (this.dialect.isToolRefusal?.(input, errText) ?? false);
  const { text, flowText } = effectiveFailed
   ? { text: errText, flowText: refused ? "" : errText }
   : extractResultText(this.dialect.host, name, input.tool_response);
  const resultEvent: HookEvent = effectiveFailed ? "PostToolUseFailure" : "PostToolUse";
  const resultCwd = str(input.cwd) ?? this.project.root;
  const canParseErrors = this.dialect.canParseErrors(hostProfile(this.dialect.host));
  const resultSignal: Signal = {
   event: "result",
   fields: { tool, text, error: effectiveFailed ? "1" : undefined, ...(this.isSub ? { sub: "1" } : {}) },
  };
  const providerStdout = this.dialect.omitsToolStdout ? undefined : text;
  const commandCwd = str(toolInputObj?.cwd) ?? str(toolInputObj?.Cwd);

  if (!canParseErrors) {
   this.append({
    ts: stamp(),
    kind: "result",
    tool,
    error: effectiveFailed,
    text,
    ...(call !== undefined ? { call } : {}),
    session: this.writer,
    root: this.project.root,
   });
   return { kind: "noop" };
  }

  const pCtx =
   this.providers.length > 0
    ? this.buildProviderCtx(resultCwd, {
       errorKnown: canParseErrors,
       toolInput: toolInputObj,
       command: extractedTool.command,
       stdout: providerStdout,
       commandCwd,
      })
    : undefined;
  if (pCtx) {
   await notifyOnSignal(this.providers, resultSignal, input, pCtx, this.providerTimeoutMs);
   if (!pCtx.isCurrent()) return { kind: "noop" };
   if (hasProviderHook(this.providers, "getClaim")) this.claim = collectClaim(this.providers, pCtx);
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
   if (background) this.flowRt.result(call, flowText, effectiveFailed, "running");
   else {
    this.flowRt.start("result", { tool, text });
    this.flowRt.result(call, flowText, effectiveFailed);
    if (tool === "bash" && typeof extractedTool.command === "string") {
     await this.observeExternalFlows(resultCwd, {
      command: extractedTool.command,
      stdout: providerStdout,
      commandCwd,
      toolInput: toolInputObj,
     });
     if (this.options.signal?.aborted) return { kind: "noop" };
    }
   }
   if (call !== undefined && this.entries.some((e) => e.customType === this.types.bind && entryData(e).call === call)) {
    this.persist(this.types.unbind, { call });
   }
   if (this.dialect.supportsPostToolBatch && !this.midBatch()) this.persist(this.types.resulted);
  }
  const resolved = await this.resolve(resultRules(this.armed(), this.lane, effectiveFailed), resultSignal);
  if (!resolved) return { kind: "noop" };
  const v = resolved.verdict;
  this.append({
   ts: stamp(),
   kind: "result",
   tool,
   error: effectiveFailed,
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
  if (this.dialect.deferToolInject) {
   const deferredFired = reflexText ? v.inject : [];
   this.record(v, "result", [], call, deferredFired.length > 0 ? new Set(deferredFired) : undefined);
   if (combined) {
    const deliveries = this.makeDeferredDeliveries(deferredFired, "result", call);
    this.persist(this.types.deferInject, {
     text: combined,
     sourceEvent: resultEvent,
     ...(call !== undefined ? { call } : {}),
     ...(deliveries.length > 0 ? { deliveries } : {}),
    });
   }
   return { kind: "noop" };
  }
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
  const stopCwd = str(input.cwd) ?? this.project.root;
  const stopSignal: Signal = {
   event: "stop",
   fields: {
    text,
    tools: tools.join("\n"),
    session_tools: joinTail(sessionTools.map((t) => t.line)),
    tool_calls: String(countToolCalls(this.entries, this.types)),
   },
  };
  if (this.providers.length > 0) {
   const pCtx = this.buildProviderCtx(stopCwd);
   await notifyOnSignal(this.providers, stopSignal, input, pCtx, this.providerTimeoutMs);
   if (!pCtx.isCurrent()) return { kind: "noop" };
   if (hasProviderHook(this.providers, "getClaim")) this.claim = collectClaim(this.providers, pCtx);
  }
  const resolved = await this.resolve(this.armed(), stopSignal);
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
  await this.observeExternalFlows(stopCwd);
  if (this.options.signal?.aborted) return { kind: "noop" };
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

 flushDeferred(): HookOutcome {
  if (this.paused) return { kind: "noop" };
  const deferredEntries = readDeferredInjectEntries(this.entries, this.types);
  if (deferredEntries.length === 0) return { kind: "noop" };
  const deferred = deferredEntries.map((e) => e.text);
  const deliveries = deferredEntries.flatMap((e) => e.deliveries);
  this.pendingCommits.push(() => {
   this.persist(this.types.deferFlush);
   this.commitDeferredDeliveries(deliveries, true);
  });
  return { kind: "inject", event: "PostInvocation", text: joinText(...deferred) };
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

 subagentStart(): HookOutcome {
  if (!this.isSub || this.paused) return { kind: "noop" };
  const flowText = this.flowRt?.stepText() ?? "";
  return flowText ? { kind: "inject", event: "SubagentStart", text: flowText } : { kind: "noop" };
 }

 async subagentStop(input: Record<string, unknown>): Promise<HookOutcome> {
  if (!this.isSub || this.paused) return { kind: "noop" };
  if (!this.dialect.canEnforceStop(hostProfile(this.dialect.host))) return { kind: "noop" };
  const flowBlock = this.flowRt?.stop();
  if (flowBlock !== undefined) {
   this.persist(this.types.round);
   return { kind: "block", event: "SubagentStop", reason: flowBlock };
  }
  const text = str(input.last_assistant_message) ?? "";
  const sessionTools = readSessionTools(this.entries, this.types);
  const stopSignal: Signal = {
   event: "stop",
   fields: {
    text,
    tools: sessionTools.map((t) => t.line).join("\n"),
    session_tools: joinTail(sessionTools.map((t) => t.line)),
    tool_calls: String(countToolCalls(this.entries, this.types)),
   },
  };
  const resolved = await this.resolve(this.armed(), stopSignal);
  if (!resolved) return { kind: "noop" };
  const v = resolved.verdict;
  const continuing = input.stop_hook_active === true;
  if (v.block) {
   this.record(v, "stop", [v.block]);
   this.persist(this.types.round);
   return continuing ? { kind: "noop" } : { kind: "block", event: "SubagentStop", reason: attributedReason(v.block.reflex) };
  }
  if (v.ask) {
   this.record(v, "stop");
   return continuing ? { kind: "noop" } : { kind: "block", event: "SubagentStop", reason: attributedReason(v.ask.reflex) };
  }
  this.record(v, "stop");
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
 * Host-neutral lifecycle engine for in-process callers (OpenClaw) and subprocess adapters.
 * Never throws into the host: any internal or parse failure returns `{ exitCode: 0 }`.
 */
export async function runHookInput(
 dialect: HookDialect,
 event: string,
 rawInput: unknown,
 opts: HookOptions = {},
): Promise<HookProcessResult> {
 try {
  if (!(dialect.events as readonly string[]).includes(event)) return { exitCode: 0 };
  const mappedEvent = dialect.mapEvent ? dialect.mapEvent(event) : (event as EngineHookEvent);
  if (!mappedEvent) return { exitCode: 0 };
  let input: Record<string, unknown> | undefined;
  try {
   input = dialect.parseInput ? dialect.parseInput(rawInput, mappedEvent) : plainObject(rawInput);
  } catch {
   return { exitCode: 0 };
  }
  if (!input) return { exitCode: 0 };
  const session = str(input.session_id);
  const cwd = str(input.cwd);
  if (!session || !cwd) return { exitCode: 0 };
  const agent = str(input.agent_id) || undefined;
  const home = opts.home ?? reflexHome();
  const writerKey = agent ? `${session}:${agent}` : session;
  const journal = journalPath(home, writerKey, dialect.stateDir);
  return await withAsyncLock(journal, async () => {
   const h = new HookSession(dialect, home, journal, writerKey, session, agent, opts);
   h.resolveRuntimeContext(input);
   h.resolveProject(cwd, opts.git ?? defaultGit);
   h.load();
   if (!opts.readOnly) h.begin(mappedEvent, input);
   h.restoreHostProviders(cwd);
   h.bindFlows();
   if (opts.readOnly) {
    opts.observe?.(h.projection());
    return { exitCode: 0 };
   }
   h.bindJudge();
   let outcome: HookOutcome;
   switch (mappedEvent) {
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
    case "SubagentStart":
     outcome = h.subagentStart();
     break;
    case "SubagentStop":
     outcome = await h.subagentStop(input);
     break;
    case "PostInvocation":
     outcome = h.flushDeferred();
     break;
    case "Stop":
     outcome = await h.stop(input);
     break;
    case "SessionEnd":
     outcome = h.sessionEnd(input);
     break;
   }
   const takeNotices = () => (mappedEvent === "SessionEnd" ? [] : h.unseen());
   const result = dialect.formatOutcome(outcome, takeNotices, mappedEvent);
   h.commitPending();
   opts.observe?.(h.projection());
   return result;
  });
 } catch {
  return { exitCode: 0 };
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
 let parsed: unknown;
 try {
  parsed = JSON.parse(rawStdin);
 } catch {
  return { exitCode: 0 };
 }
 return runHookInput(dialect, event, parsed, opts);
}
