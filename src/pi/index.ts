// Reflex Vanilla Pi adapter (@earendil-works/pi-coding-agent@1.7.0 / @mariozechner/pi-coding-agent compat).
// Shares core, runtime, loop, and host-neutral hook helpers with zero OMP dependencies or imports.

import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, relative, resolve as resolvePath, sep } from "node:path";
import {
  activeProfileFor,
  checkFlow,
  checkFlowInventory,
  evaluate,
  filterFlowsByProfile,
  filterReflexesByProfile,
  flowReport,
  inspectFlow,
  isHeldOut,
  joinTail,
  learnedDirOf,
  loadReflexes,
  outsideOf,
  parseSubagentBinding,
  projectKey,
  resultRules,
  sha256,
  VALID_ROLE_ID,
} from "../core/index.ts";
import { readForecast } from "../core/forecast.ts";
import { canonicalJSON, hostDiagnostics, hostProfile } from "../core/hosts.ts";
import { JudgeCache, type Judge } from "../core/judge.ts";
import { readBounded } from "../core/load.ts";
import { laneIdOf, normalizeRoot } from "../core/project.ts";
import { attributedReason, injectText, joinText, plainObject } from "../hooks/tools.ts";
import {
  compiledFires,
  compiledProvenance,
  compiledReportLines,
  estimateReportLines,
  flowReportLines,
  flowStats,
  flowTokenEstimate,
  traceBlock,
  traceLinks,
  type Provenance,
  type TraceLink,
} from "../loop/dashboard.ts";
import { reviewHarness } from "../loop/harness.ts";
import {
  agentFields,
  applyGlobal,
  applyProposal,
  argKeys,
  atomicHomeWrite,
  autoApply,
  brief,
  clusters,
  createWorkTracker,
  deletedLines,
  distilled,
  evidenceRows,
  globalProposals,
  isTrusted,
  loadConfig,
  loadTrust,
  openLog,
  outcomesByHash,
  poolVerdicts,
  readPool,
  reportTable,
  review,
  scrub,
  sinceLines,
  summarize,
  trustHashes,
  verdictRow,
  type ReflexLogHandle,
  type VerdictCursor,
  type WorkTracker,
} from "../loop/index.ts";
import { identityDigest } from "../loop/learn.ts";
import { WORK_KINDS } from "../loop/work.ts";
import {
  collectClaim,
  createFlowRuntime,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  hasProviderHook,
  judgeUnavailable,
  notifyOnSignal,
  PAUSE_TYPE,
  resetProviders,
  resolveSignal,
  restoreProviders,
  runBounded,
  safeExemptTool,
  signalMetadata,
  SPENT_TYPE,
  WRITER_TYPE,
  type FlowRuntime,
  type SignalMetadata,
  type SignalResolution,
} from "../runtime/index.ts";
import {
  DEFAULT_CONFIG,
  DEFAULT_FIELD,
  type ActiveFlowRef,
  type Application,
  type Config,
  type Fired,
  type Flow,
  type FlowClaim,
  type ForecastFileV1,
  type HostExecResult,
  type HostProvider,
  type HostProviderContext,
  type KindProfile,
  type LogRow,
  type PauseSnapshot,
  type ProfilesConfig,
  type Project,
  type Proposal,
  type Reflex,
  type ReflexError,
  type ReflexEvent,
  type ReflexExtensionOptions as BaseReflexExtensionOptions,
  type Signal,
  type UntrustedProfile,
  type Verdict,
  type WriteBinding,
} from "../types.ts";
import type {
  PiAgentBeforeSettleEvent,
  PiAgentBeforeSettleResult,
  PiAgentEndEvent,
  PiBeforeAgentStartEvent,
  PiBeforeAgentStartResult,
  PiExtensionAPI,
  PiExtensionCommandContext,
  PiExtensionContext,
  PiHostMessage,
  PiInputEvent,
  PiInputResult,
  PiModelSelectEvent,
  PiSessionEntry,
  PiToolCallEvent,
  PiToolCallResult,
  PiToolResultEvent,
  PiToolResultResult,
  PiTurnEndEvent,
} from "./pi-upstream.d.ts";

const RANGE = /(?::(?:raw|-?\d+(?:[-+]\d*)?(?:,\d+(?:[-+]\d*)?)*))+$/;
const TAG = /#[0-9A-Za-z]{1,8}$/;
const HEADER = /^\[([^\]\r\n]+)\]\s*$/;
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const DIRECTIVE = /^\*\*\* (?:(?:Add|Update|Delete|Edit) File|Move to):\s*(.+?)\s*$/;
const MV = /^MV\s+(.+?)\s*$/;
const REPLAY = /^reflex:replay ([0-9a-f]{8})$/;
const HELD_MAX = 16;
const PENDING_TOOL_INJECT_MAX = 64;
const STOP_TAIL = 300;

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function stamp(): number {
  try {
    return Date.now();
  } catch {
    return 0;
  }
}

function stripSelector(path: string): string {
  if (SCHEME.test(path)) return path;
  let out = path;
  for (;;) {
    const range = RANGE.exec(out);
    if (range) {
      out = out.slice(0, range.index);
      continue;
    }
    const tag = TAG.exec(out);
    if (tag && tag.index > 0 && out[tag.index - 1] !== "/" && out[tag.index - 1] !== "\\") {
      out = out.slice(0, tag.index);
      continue;
    }
    return out;
  }
}

function toolTargets(input: Record<string, unknown> | undefined): string[] {
  const out: string[] = [];
  const add = (v: unknown): void => {
    if (typeof v !== "string") return;
    const t = stripSelector(v);
    if (t !== "" && !out.includes(t)) out.push(t);
  };
  if (!input) return out;
  add(input.path);
  add(input.file_path);
  if (Array.isArray(input.paths)) for (const p of input.paths) add(p);
  if (Array.isArray(input.edits)) {
    for (const e of input.edits) {
      const rec = plainObject(e);
      if (rec) add(rec.rename);
    }
  }
  const body = input.input;
  if (typeof body === "string") {
    for (const line of body.split(/\r?\n/)) {
      const header = HEADER.exec(line);
      if (header) {
        add(header[1]);
        continue;
      }
      const mv = MV.exec(line) ?? DIRECTIVE.exec(line);
      if (mv) {
        const d = mv[1]!.replace(/ all$/, "");
        add(
          d.length >= 2 && ((d.startsWith('"') && d.endsWith('"')) || (d.startsWith("'") && d.endsWith("'")))
            ? d.slice(1, -1)
            : d,
        );
      }
    }
  }
  return out;
}

function toolLine(tool: string, input: Record<string, unknown> | undefined): string {
  const target = str(input?.command) ?? str(input?.path) ?? str(input?.file_path);
  return `${tool} ${target ?? ""}`.trim();
}

function restoredToolLine(block: unknown): string {
  const b = plainObject(block) as { name?: unknown; toolName?: unknown; arguments?: unknown; input?: unknown } | undefined;
  if (!b) return "";
  const tool = [b.name, b.toolName].find((v): v is string => typeof v === "string") ?? "";
  const raw = b.arguments ?? b.input;
  return toolLine(tool, plainObject(raw));
}

function extractMessageText(content: PiHostMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function extractLastAssistant(messages: readonly PiHostMessage[] | undefined): { text?: string; model?: string } {
  if (!Array.isArray(messages)) return {};
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant") continue;
    const text = extractMessageText(msg.content);
    const model = typeof msg.model === "string" && msg.model.trim() !== "" ? msg.model.trim() : undefined;
    return { text, model };
  }
  return {};
}

function extractLastAssistantFromBranch(branch: readonly PiSessionEntry[]): string | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type === "message" && entry.message?.role === "assistant") {
      return extractMessageText(entry.message.content);
    }
  }
  return undefined;
}

const spendKeyOf = (r: Pick<Reflex, "path">): string => r.path.replace(/\\/g, "/");

const toolNameKeyed = (r: Pick<Reflex, "on" | "match">): boolean =>
  r.on === "tool" && r.match.kind === "regex" && (r.match.field ?? DEFAULT_FIELD.tool) === "tool";

const holdable = (input: Record<string, unknown> | undefined): input is Record<string, unknown> =>
  input !== undefined && (typeof input.content === "string" || typeof input.input === "string" || Array.isArray(input.edits));

function replayId(input: Record<string, unknown> | undefined): string | undefined {
  for (const v of Object.values(input ?? {})) {
    const m = typeof v === "string" ? REPLAY.exec(v.trim()) : null;
    if (m) return m[1];
  }
  return undefined;
}

function execGitFallback(args: string[], cwd: string): Promise<HostExecResult> {
  return new Promise((resolvePromise) => {
    try {
      execFile(
        "git",
        args,
        { cwd, timeout: 5_000, encoding: "utf8", windowsHide: true },
        (error, stdout, stderr) => {
          if (error) {
            resolvePromise({ code: 1, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
            return;
          }
          resolvePromise({ code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        },
      );
    } catch {
      resolvePromise({ code: 1, stdout: "", stderr: "" });
    }
  });
}

function notify(ctx: PiExtensionContext | undefined, message: string, level: "info" | "warning" | "error" = "info"): void {
  try {
    if (typeof ctx?.ui?.notify === "function") ctx.ui.notify(message, level);
  } catch {
    // diagnostics never throw into the host
  }
}

async function confirmOrNo(ctx: PiExtensionContext, f: Fired): Promise<boolean> {
  if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") return false;
  try {
    return (await ctx.ui.confirm(`reflex: ${f.reflex.id}`, attributedReason(f.reflex))) === true;
  } catch {
    return false;
  }
}

export class PiSessionState {
  home = "";
  project: Project | undefined;
  config: Config = DEFAULT_CONFIG;
  reflexes: Reflex[] = [];
  enabledReflexes: Reflex[] = [];
  untrusted: Reflex[] = [];
  untrustedProfiles: UntrustedProfile[] = [];
  profiles: ProfilesConfig | undefined;
  errors: ReflexError[] = [];
  packFiles: Map<string, string[]> | undefined;
  loadStopped: ("project" | "home")[] = [];
  learnedAt = "";
  harnessAt = "";
  log: ReflexLogHandle | undefined;
  paused = false;
  judgeCache = new JudgeCache();
  judgeGeneration = 0;
  judgeConfigKey = "";
  judgeController = new AbortController();
  judge: Judge | undefined;
  forecast: ForecastFileV1 | undefined;
  isSub = false;
  agent: { agent?: string; parent?: string } = {};
  binding: WriteBinding | undefined | null = null;
  flowBinding: readonly string[] | null = null;
  flowBindingError: string | undefined;
  boundKind: string | undefined;
  bindInvalid = false;
  agentName = "";
  model: string | undefined;
  restored = false;
  stopInjectedThisTurn = false;
  turnTools: string[] = [];
  sessionTools: string[] = [];
  turnCount = 0;
  pending: Proposal[] = [];
  distillProblems: string[] = [];
  harnessStats: string[] = [];
  harnessPoolIncomplete = false;
  readonly verdictCursor: VerdictCursor = new Map();
  sessionToolCalls = 0;
  sessionId = "";
  work: { pattern: string; tracker: WorkTracker } | undefined;
  endedSessionId = "";
  writerJournaled = "";
  laneId = "";
  readonly disabledPackPaths = new Set<string>();
  controlSessionId = "";
  unsubscribePackControl: (() => void) | undefined;
  claim: FlowClaim | undefined;
  readonly spent = new Set<string>();
  readonly spentToolHashes = new Set<string>();
  readonly held = new Map<string, { tool: string; input: Record<string, unknown> }>();
  readonly refusedWrites = new Set<string>();
  readonly heldOut = new Set<string>();
  readonly spentTurn = new Set<string>();
  readonly satisfiedGuards = new Set<string>();
  readonly pendingToolInject = new Map<string, string>();
  pendingPrompt:
    | {
        text: string;
        logged: Set<string>;
        rowLogged: boolean;
        resolution?: SignalResolution;
        rules?: string;
        generation?: number;
        activeFlowsKey?: string;
      }
    | undefined;
  lastAssistantText: string | undefined;
  flows: Flow[] = [];
  untrustedFlows: Flow[] = [];
  flowUi: PiExtensionContext | undefined;

  rotateJudge(): void {
    this.judgeController.abort();
    this.judgeController = new AbortController();
    this.judgeCache = new JudgeCache();
    this.judgeGeneration++;
  }

  reset(): void {
    this.rotateJudge();
    this.log = undefined;
    this.project = undefined;
    this.paused = false;
    this.stopInjectedThisTurn = false;
    this.turnTools = [];
    this.sessionTools = [];
    this.sessionToolCalls = 0;
    this.turnCount = 0;
    this.endedSessionId = "";
    this.writerJournaled = "";
    this.pending = [];
    this.reflexes = [];
    this.enabledReflexes = [];
    this.untrusted = [];
    this.untrustedProfiles = [];
    this.profiles = undefined;
    this.errors = [];
    this.packFiles = undefined;
    this.loadStopped = [];
    this.flows = [];
    this.untrustedFlows = [];
    this.binding = null;
    this.flowBinding = null;
    this.spent.clear();
    this.spentToolHashes.clear();
    this.spentTurn.clear();
    this.held.clear();
    this.refusedWrites.clear();
    this.heldOut.clear();
    this.pendingToolInject.clear();
    this.flowBindingError = undefined;
    this.boundKind = undefined;
    this.bindInvalid = false;
    this.agentName = "";
    this.model = undefined;
    this.restored = false;
    this.lastAssistantText = undefined;
    this.pendingPrompt = undefined;
    this.satisfiedGuards.clear();
    this.agent = {};
  }
}

export function effectiveRuntimeContext(
  state: Pick<PiSessionState, "boundKind" | "bindInvalid" | "agentName" | "model">,
): { kind?: string; model?: string; env?: string } {
  const envKindRaw = process.env.REFLEX_KIND?.trim();
  const envKind = envKindRaw && VALID_ROLE_ID.test(envKindRaw) ? envKindRaw : undefined;
  const agentKind =
    state.agentName && state.agentName !== "main" && VALID_ROLE_ID.test(state.agentName) ? state.agentName : undefined;
  const kind = state.bindInvalid ? undefined : (state.boundKind ?? envKind ?? agentKind);
  const envRaw = process.env.REFLEX_ENV?.trim();
  const env = envRaw && VALID_ROLE_ID.test(envRaw) ? envRaw : undefined;
  const model = process.env.REFLEX_MODEL?.trim() || state.model || undefined;
  return {
    ...(kind !== undefined ? { kind } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(env !== undefined ? { env } : {}),
  };
}

export function effectiveProfile(
  state: Pick<PiSessionState, "profiles" | "boundKind" | "bindInvalid" | "agentName" | "model">,
): KindProfile | undefined {
  if (state.bindInvalid) return undefined;
  return activeProfileFor(state.profiles, effectiveRuntimeContext(state).kind);
}

export function eligibleFlows(
  state: Pick<
    PiSessionState,
    "flows" | "isSub" | "flowBinding" | "profiles" | "boundKind" | "bindInvalid" | "agentName" | "model" | "home"
  >,
): Flow[] {
  const prof = effectiveProfile(state);
  if (!state.isSub) {
    return filterFlowsByProfile(
      state.flows.filter((f) => !f.when.some((c) => c.kind === "sub")),
      state.home,
      prof,
    );
  }
  const inherited = new Set(state.flowBinding ?? []);
  const subPool = state.flows.filter(
    (f) => f.when.some((c) => c.kind === "sub") || inherited.has(`${f.scope}/${f.id}`),
  );
  if (!prof || prof.packs === undefined) return subPool;
  const allowedFlows = new Set(prof.flows ?? []);
  return subPool.filter((f) => {
    const key = `${f.scope}/${f.id}`;
    if (f.scope !== "pack" || inherited.has(key) || allowedFlows.has(key)) return true;
    return filterFlowsByProfile([f], state.home, prof).length > 0;
  });
}

function sessionReady(state: PiSessionState): boolean {
  return state.project !== undefined && state.log !== undefined;
}

function appendLog(state: PiSessionState, row: LogRow, matchText?: string): void {
  try {
    if (!state.log) return;
    const pattern = state.config.workPattern;
    if (state.work?.pattern !== pattern) state.work = { pattern, tracker: createWorkTracker(pattern) };
    if (state.agent.agent !== undefined && WORK_KINDS.has(row.kind)) row = { ...row, ...state.agent };
    state.log.append(state.work.tracker.stamp(state.sessionId, row, matchText));
  } catch {
    // broken log must never break the host
  }
}

function logStop(state: PiSessionState, text: string, metadata: SignalMetadata = {}): void {
  try {
    const project = state.project;
    if (!project) return;
    const scrubbed = scrub(text);
    let tail = scrubbed.slice(-STOP_TAIL);
    if (tail.length > 0 && (tail.charCodeAt(0) & 0xfc00) === 0xdc00) tail = tail.slice(1);
    appendLog(state, {
      ts: stamp(),
      kind: "stop",
      text: tail,
      sourceTruncated: text.length > STOP_TAIL || scrubbed.length > STOP_TAIL,
      session: state.sessionId,
      root: project.root,
      ...metadata,
    });
  } catch {
    // evidence only
  }
}

export interface PiReflexExtensionOptions extends BaseReflexExtensionOptions {
  newWriterId?: () => string;
  now?: () => number;
  runId?: () => string;
  observe?: (state: PiSessionState, flows: FlowRuntime) => void;
  judge?: Judge;
  providerTimeoutMs?: number;
}

function bindPiReflex(pi: PiExtensionAPI, options: PiReflexExtensionOptions): void {
  // Never call 1-arg pi.setLabel("Reflex") on Vanilla Pi (setLabel in Pi 1.7.0 is 2-arg (entryId, label)).
  const state = new PiSessionState();
  state.judge = options.judge;
  const providers = options.providers ?? [];
  const providerTimeoutMs = options.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  let pausedDurable = false;
  let compactPreimage: unknown;

  const append = (row: LogRow, matchText?: string): void => appendLog(state, row, matchText);

  const buildProviderCtx = (cwd = state.project?.root ?? "", extra: Partial<HostProviderContext> = {}): HostProviderContext => {
    const { sessionId, controlSessionId, judgeGeneration } = state;
    const isCurrent = () =>
      state.sessionId === sessionId &&
      state.controlSessionId === controlSessionId &&
      state.judgeGeneration === judgeGeneration;
    return {
      cwd,
      projectRoot: state.project?.root,
      sessionId,
      controlSessionId,
      isSub: state.isSub,
      paused: state.paused,
      isCurrent,
      signal: state.judgeController.signal,
      ...(typeof pi.exec === "function" ? { exec: pi.exec.bind(pi) } : {}),
      persist: (customType, data) => {
        if (!isCurrent()) return;
        try {
          pi.appendEntry(customType, data);
        } catch {
          // best-effort
        }
      },
      ...extra,
    };
  };

  const flowRt = createFlowRuntime({
    log: (row) => append({ ts: stamp(), kind: "flow", ...row, session: state.sessionId, root: state.project?.root }),
    persist: (customType, data) => {
      try {
        pi.appendEntry(customType, data);
      } catch {
        notify(state.flowUi, "reflex: flow state was not persisted; retaining live state", "warning");
      }
    },
    notify: (message) => notify(state.flowUi, message, "warning"),
    config: () => state.config,
    toolCalls: () => state.sessionToolCalls,
    paused: () => state.paused,
    now: options.now,
    runId: options.runId,
    nativeToolChoice: () => "unknown",
    writer: () => state.controlSessionId,
    isSub: () => state.isSub,
    inherited: () => new Set(state.flowBinding ?? []),
    runtimeContext: () => effectiveRuntimeContext(state),
    claim: () => state.claim ?? collectClaim(providers, buildProviderCtx()),
    providers,
    providerContext: () => buildProviderCtx(),
    providerTimeoutMs,
  });

  function refreshEnabledReflexes(): void {
    const profileFiltered = filterReflexesByProfile(state.reflexes, state.home, effectiveProfile(state));
    if (state.disabledPackPaths.size === 0) {
      state.enabledReflexes = profileFiltered;
      return;
    }
    const packsRoot = join(state.home, "packs");
    state.enabledReflexes = profileFiltered.filter((r) => {
      if (r.scope !== "pack") return true;
      const p = relative(packsRoot, r.path);
      return !state.disabledPackPaths.has(sep === "/" ? p : p.replaceAll(sep, "/"));
    });
  }

  const setPackRule = (payload: unknown): void => {
    try {
      if (
        !sessionReady(state) ||
        !payload ||
        typeof payload !== "object" ||
        !("sessionId" in payload) ||
        payload.sessionId !== state.controlSessionId ||
        !("packPath" in payload) ||
        typeof payload.packPath !== "string" ||
        !("enabled" in payload) ||
        typeof payload.enabled !== "boolean" ||
        !("acknowledge" in payload) ||
        typeof payload.acknowledge !== "function"
      ) {
        return;
      }
      const p = payload.packPath;
      if (
        !p.endsWith(".md") ||
        p.indexOf("/") < 1 ||
        p.includes("\\") ||
        /^[a-z]:/i.test(p) ||
        posix.isAbsolute(p) ||
        posix.normalize(p) !== p ||
        p.startsWith("../")
      ) {
        return;
      }
      const prevSize = state.disabledPackPaths.size;
      if (payload.enabled) state.disabledPackPaths.delete(p);
      else state.disabledPackPaths.add(p);
      if (state.disabledPackPaths.size !== prevSize) refreshEnabledReflexes();
      payload.acknowledge();
    } catch {
      // no acknowledgement on failure
    }
  };

  function reloadReflexes(): void {
    if (!state.project) return;
    try {
      const config = loadConfig(state.home);
      const judgeKey = JSON.stringify([
        config.llmJudgeEnabled,
        config.llmJudgeLocalUrl,
        config.llmJudgeModel,
        config.llmJudgeTimeoutMs,
        config.llmJudgeAllowBlocks,
      ]);
      if (state.judgeConfigKey !== judgeKey) {
        state.rotateJudge();
        state.judgeConfigKey = judgeKey;
      }
      state.config = config;
      const trust = loadTrust(state.home);
      const loaded = loadReflexes({
        root: state.project.root,
        home: state.home,
        project: state.project,
        learnedDir: state.learnedAt || undefined,
        isTrusted: (h) => isTrusted(trust, h),
      });
      state.reflexes = loaded.reflexes;
      state.errors = loaded.errors;
      state.untrusted = loaded.untrusted;
      state.untrustedProfiles = loaded.untrustedProfiles ?? [];
      state.profiles = loaded.profiles;
      state.packFiles = loaded.packFiles;
      state.loadStopped = loaded.stopped;
      state.flows = loaded.flows;
      state.untrustedFlows = loaded.untrustedFlows;
      state.forecast = readForecast(state.config.forecastFile, state.flows);
      refreshEnabledReflexes();
      flowRt.sync(eligibleFlows(state));
      if (state.flowBinding?.length) state.flowBindingError = flowRt.activateInherited(state.flowBinding);
      if (state.restored && !state.flowBindingError) {
        const prof = effectiveProfile(state);
        if (prof?.flows?.length) flowRt.activateProfileFlows(prof.flows);
      }
    } catch {
      state.packFiles = undefined;
    }
  }

  async function runGit(args: string[], cwd: string): Promise<HostExecResult> {
    if (typeof pi.exec === "function") {
      try {
        return await pi.exec("git", args, { cwd, timeout: 5_000 });
      } catch {
        return { code: 1, stdout: "", stderr: "" };
      }
    }
    return execGitFallback(args, cwd);
  }

  async function resolveProject(cwd: string): Promise<Project> {
    let root = cwd;
    let remote: string | undefined;
    try {
      const r = await runGit(["rev-parse", "--show-toplevel"], cwd);
      if (r.code === 0 && r.stdout.trim()) root = r.stdout.trim();
    } catch {
      // not a git repo
    }
    try {
      const m = await runGit(["remote", "get-url", "origin"], root);
      if (m.code === 0 && m.stdout.trim()) remote = m.stdout.trim();
    } catch {
      // no origin remote
    }
    return { key: projectKey(root, remote), root, remote };
  }

  function appendHeader(project: Project): number {
    const active = state.reflexes.filter((r) => r.state === "active").length;
    append({
      ts: stamp(),
      kind: "session",
      host: "pi",
      ...hostDiagnostics(),
      project: project.key,
      active,
      shadow: state.reflexes.length - active,
      session: state.sessionId,
      root: project.root,
    });
    return active;
  }

  function distillPath(): string {
    return join(state.home, "distill", `${state.project?.key ?? "none"}.json`);
  }

  const isHarnessProposal = (p: Proposal): boolean =>
    normalizeRoot(dirname(resolvePath(p.path))) === normalizeRoot(resolvePath(state.harnessAt));

  function computeProposals(): Proposal[] {
    if (!state.project || !state.log) return [];
    state.distillProblems = [];
    try {
      const rows = state.log.read();
      const proposals = review({
        reflexes: state.reflexes,
        rows,
        config: state.config,
        root: state.project.root,
        learnedDir: state.learnedAt,
        key: state.project.key,
        lane: state.laneId,
      });
      const harness = reviewHarness(state.home, state.reflexes, state.config);
      proposals.push(...harness.proposals);
      state.distillProblems.push(...harness.problems);
      state.harnessStats = harness.stats;
      try {
        const answerPath = distillPath();
        if (existsSync(answerPath)) {
          if (statSync(answerPath).size > 256 * 1024) {
            state.distillProblems.push("project distill answer exceeds 256 KiB");
          } else {
            const answer = distilled(
              readFileSync(answerPath, "utf8"),
              clusters(rows, { root: state.project.root, existing: state.reflexes }),
              {
                learnedDir: state.learnedAt,
                key: state.project.key,
                existing: state.reflexes,
                rows,
                lane: state.laneId,
                root: state.project.root,
                rejectedRoot: state.config.learnedInRepo ? state.project.root : undefined,
              },
            );
            state.distillProblems.push(...answer.problems);
            const paths = new Set(proposals.map((p) => p.path));
            proposals.push(...answer.proposals.filter((p) => !paths.has(p.path)));
          }
        }
      } catch {
        state.distillProblems.push("project distill answer could not be read or processed");
      }
      return proposals;
    } catch {
      return [];
    }
  }

  function runLearning(): { applications: Application[]; pending: Proposal[] } {
    const out = { applications: [] as Application[], pending: [] as Proposal[] };
    if (state.isSub || !state.project || !state.log || state.paused) return out;
    try {
      const proposals = computeProposals();
      out.applications = [
        ...autoApply(
          proposals.filter((p) => !isHarnessProposal(p)),
          state.config,
          state.project.root,
          state.home,
          state.learnedAt || undefined,
          {
            maxActive: state.config.maxActive,
            activeCount: state.reflexes.filter((r) => r.state === "active" && r.scope === "project").length,
          },
        ),
        ...autoApply(
          proposals.filter(isHarnessProposal),
          state.config,
          state.project.root,
          state.home,
          undefined,
          {
            maxActive: state.config.maxActive,
            activeCount: state.reflexes.filter((r) => r.state === "active" && r.scope === "harness").length,
          },
          state.harnessAt,
        ),
      ];
      const attempted = new Set(out.applications.map((a) => a.proposal));
      for (const a of out.applications) {
        const tomb = verdictRow(a.proposal, a.outcome, { session: state.sessionId, root: state.project.root });
        if (tomb) append(tomb);
      }
      out.pending = proposals.filter((p) => !attempted.has(p));
      state.pending = out.pending;
      if (out.applications.length > 0) reloadReflexes();
    } catch {
      // learning is opportunistic
    }
    return out;
  }

  function resetNavigation(): void {
    state.pendingPrompt = undefined;
    state.satisfiedGuards.clear();
    state.spentTurn.clear();
    state.pendingToolInject.clear();
    state.stopInjectedThisTurn = false;
    state.turnTools = [];
    state.lastAssistantText = undefined;
  }

  function restoreBranch(branch: PiSessionEntry[], preserveTurn: boolean, cwd = state.project?.root ?? ""): void {
    const restored = new Set<string>();
    const writers = new Set<string>();
    const entryHashes = new Set<string>();
    const restoredTools: string[] = [];
    let restoredToolCalls = 0;
    let paused = false;
    for (const entry of branch) {
      if (entry.type === "custom" && entry.customType === PAUSE_TYPE) {
        const data = entry.data as Partial<PauseSnapshot> | null | undefined;
        if (data?.version === 1 && typeof data.paused === "boolean") paused = data.paused;
      }
      if (entry.type === "custom" && entry.customType === WRITER_TYPE) {
        const data = (entry.data ?? {}) as { session?: unknown };
        if (typeof data.session === "string") writers.add(data.session);
      }
      if (entry.type === "message" && entry.message?.role === "assistant") {
        const m = (entry.message as { model?: unknown }).model;
        if (typeof m === "string" && m.trim() !== "") state.model = m.trim();
        if (Array.isArray(entry.message.content)) {
          for (const block of entry.message.content) {
            if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
            restoredToolCalls++;
            const line = restoredToolLine(block);
            if (line) restoredTools.push(line);
          }
        }
      }
      if (entry.type !== "custom" || entry.customType !== SPENT_TYPE) continue;
      const data = (entry.data ?? {}) as { key?: unknown; hash?: unknown };
      if (typeof data.key === "string") restored.add(data.key);
      else if (typeof data.hash === "string") restored.add(data.hash);
      if (typeof data.hash === "string") entryHashes.add(data.hash);
    }
    if (state.isSub) {
      let task: string | undefined;
      for (const entry of branch) {
        const raw = entry !== null && typeof entry === "object" && "task" in entry ? entry.task : undefined;
        if (entry.type === "session_init" && typeof raw === "string") {
          task = raw;
          break;
        }
      }
      if (task !== undefined) {
        const parsed = parseSubagentBinding(task, homedir());
        state.binding = parsed?.invalid ? { roots: [] } : parsed?.write;
        state.flowBinding = parsed ? (parsed.invalid ? [] : parsed.flows.map((f) => `${f.scope}/${f.id}`)) : [];
        state.bindInvalid = parsed?.invalid === true;
        state.boundKind = parsed?.invalid ? undefined : parsed?.kind;
      } else if (!state.flowBindingError) {
        state.binding = null;
        state.flowBinding = null;
        state.bindInvalid = false;
        state.boundKind = undefined;
      }
      refreshEnabledReflexes();
      if (state.flows.length > 0) flowRt.sync(eligibleFlows(state));
    } else {
      state.binding = undefined;
      state.flowBinding = [];
      state.bindInvalid = false;
      state.boundKind = undefined;
      refreshEnabledReflexes();
      if (state.flows.length > 0) flowRt.sync(eligibleFlows(state));
    }
    flowRt.restore(branch, preserveTurn);
    state.flowBindingError = flowRt.activateInherited(state.flowBinding ?? []);
    state.restored = true;
    if (!state.flowBindingError) {
      const prof = effectiveProfile(state);
      if (prof?.flows?.length) flowRt.activateProfileFlows(prof.flows);
    }
    state.spent.clear();
    for (const key of restored) state.spent.add(key);
    state.spentToolHashes.clear();
    try {
      const toolHashes = new Set(
        state.reflexes.filter((r) => r.once === "session" && toolNameKeyed(r)).map((r) => r.hash),
      );
      for (const hash of restored) if (toolHashes.has(hash)) state.spentToolHashes.add(hash);
      for (const hash of entryHashes) if (toolHashes.has(hash)) state.spentToolHashes.add(hash);
      if (writers.size > 0 && toolHashes.size > 0) {
        const logRows = state.log?.read() ?? [];
        for (const row of logRows) {
          if (
            row.kind === "fired" &&
            row.event === "tool" &&
            row.delivered &&
            !row.shadow &&
            toolHashes.has(row.hash) &&
            typeof row.session === "string" &&
            writers.has(row.session)
          ) {
            state.spentToolHashes.add(row.hash);
          }
        }
      }
    } catch {
      // retain entry-derived allowances
    }
    state.sessionToolCalls = restoredToolCalls;
    state.sessionTools = restoredTools;
    state.paused = paused;
    const pCtx = buildProviderCtx(cwd);
    restoreProviders(providers, branch, pCtx);
    if (hasProviderHook(providers, "getClaim")) state.claim = collectClaim(providers, pCtx);
    pausedDurable = paused;
    if (!preserveTurn) resetNavigation();
  }

  function restoreSpent(ctx: PiExtensionContext, preserveTurn = false): PiSessionEntry[] | undefined {
    if (!preserveTurn) state.rotateJudge();
    state.flowUi = ctx;
    try {
      const branch = ctx.sessionManager?.getBranch?.() ?? [];
      restoreBranch(branch, preserveTurn, ctx.cwd);
      return branch;
    } catch {
      notify(ctx, "reflex: could not read selected branch; retaining live state", "warning");
      return undefined;
    }
  }

  function setPaused(value: boolean): boolean {
    if (state.paused === value && pausedDurable === value) return true;
    let persisted = true;
    try {
      const data: PauseSnapshot = { version: 1, paused: value };
      pi.appendEntry(PAUSE_TYPE, data);
    } catch {
      persisted = false;
    }
    if (persisted) pausedDurable = value;
    if (persisted || value) {
      state.rotateJudge();
      state.paused = value;
      state.pendingPrompt = undefined;
      state.satisfiedGuards.clear();
    }
    return persisted;
  }

  function ensureSubBinding(ctx: PiExtensionContext): void {
    if (!state.isSub) {
      state.binding = undefined;
      state.flowBinding = [];
      state.flowBindingError = undefined;
      state.bindInvalid = false;
      state.boundKind = undefined;
      return;
    }
    if (state.binding !== null && state.flowBinding !== null) return;
    let task: string | undefined;
    try {
      for (const entry of ctx.sessionManager?.getBranch?.() ?? []) {
        const raw = entry !== null && typeof entry === "object" && "task" in entry ? entry.task : undefined;
        if (entry.type === "session_init" && typeof raw === "string") {
          task = raw;
          break;
        }
      }
    } catch {
      // unreadable branch leaves subagent unbound
    }
    if (task !== undefined) {
      const parsed = parseSubagentBinding(task, homedir());
      state.binding = parsed?.invalid ? { roots: [] } : parsed?.write;
      state.flowBinding = parsed ? (parsed.invalid ? [] : parsed.flows.map((f) => `${f.scope}/${f.id}`)) : [];
      state.bindInvalid = parsed?.invalid === true;
      state.boundKind = parsed?.invalid ? undefined : parsed?.kind;
    } else {
      state.binding = undefined;
      state.flowBinding = [];
      state.bindInvalid = false;
      state.boundKind = undefined;
    }
    if (state.boundKind !== undefined || state.bindInvalid) reloadReflexes();
    if (state.flowBinding.length > 0) {
      flowRt.sync(eligibleFlows(state));
      state.flowUi = ctx;
      state.flowBindingError = flowRt.activateInherited(state.flowBinding);
    }
  }

  function armed(ctx: PiExtensionContext, signal?: Signal, pCtx?: HostProviderContext): Reflex[] {
    const eligible: Reflex[] = [];
    const pool = state.enabledReflexes.some((r) => r.scope === "harness")
      ? poolVerdicts(state.home, state.verdictCursor)
      : undefined;
    if (pool?.errors.length && !state.harnessPoolIncomplete) {
      notify(ctx, `reflex: harness delivery disabled — incomplete pool: ${pool.errors.join("; ")}`, "warning");
    }
    state.harnessPoolIncomplete = (pool?.errors.length ?? 0) > 0;
    const rejected = pool && pool.errors.length === 0 ? pool.identities : undefined;
    for (const r of state.enabledReflexes) {
      if (r.scope === "harness" && (pool?.errors.length || rejected?.has(identityDigest(r)))) continue;
      if (signal && providers.length > 0 && safeExemptTool(providers, r, signal, pCtx)) continue;
      if ((r.once === "turn" && r.do === "inject" && state.spentTurn.has(r.hash)) || state.satisfiedGuards.has(r.hash)) continue;
      if (
        isHeldOut(r, {
          session: state.sessionId,
          learnedDir: r.scope === "harness" ? state.harnessAt : state.learnedAt,
          holdout: state.config.holdout,
        })
      ) {
        state.heldOut.add(r.hash);
        eligible.push({ ...r, state: "shadow" });
        continue;
      }
      const used =
        state.spent.has(spendKeyOf(r)) ||
        state.spent.has(r.hash) ||
        (r.on === "tool" && state.spentToolHashes.has(r.hash));
      eligible.push(r.once === "session" && used && r.state !== "shadow" ? { ...r, state: "shadow" } : r);
    }
    return eligible;
  }

  function ruleSet(): string {
    return [
      ...state.enabledReflexes.map((r) => r.hash),
      "|",
      ...state.flows.map((f) => f.hash),
      "|",
      JSON.stringify(effectiveRuntimeContext(state)),
    ].join(",");
  }

  async function resolve(
    rules: Reflex[],
    signal: Signal,
    activeFlows: readonly ActiveFlowRef[] = flowRt.activeFlows(),
  ): Promise<SignalResolution | undefined> {
    const writer = state.sessionId;
    const generation = state.judgeGeneration;
    const isCurrent = () => state.sessionId === writer && state.judgeGeneration === generation;
    const meta = effectiveRuntimeContext(state);
    const resolution = await resolveSignal(rules, signal, state.config, {
      judge: state.judge,
      cache: state.judgeCache,
      writer,
      generation: String(generation),
      signal: state.judgeController.signal,
      isCurrent,
      paused: state.paused,
      flows: state.flows,
      frames: flowRt.forecastFrames(),
      forecast: state.forecast,
      activeFlows,
      ...meta,
    });
    return isCurrent() ? resolution : undefined;
  }

  function record(
    v: Verdict,
    event: ReflexEvent,
    opts: { skip?: Set<string>; delivered?: Fired[]; log?: Set<string>; call?: string } = {},
  ): void {
    const deliveredHashes = new Set<string>();
    for (const f of opts.delivered ?? []) {
      deliveredHashes.add(f.reflex.hash);
      if (f.reflex.once === "session") {
        state.spent.add(spendKeyOf(f.reflex));
        if (toolNameKeyed(f.reflex)) state.spentToolHashes.add(f.reflex.hash);
        try {
          pi.appendEntry(SPENT_TYPE, { key: spendKeyOf(f.reflex), hash: f.reflex.hash });
        } catch {
          notify(state.flowUi, "reflex: session allowance was not persisted; retaining live spend", "warning");
        }
      }
      if (f.reflex.once === "turn" && f.reflex.do === "inject") state.spentTurn.add(f.reflex.hash);
    }
    for (const f of v.fired) {
      if (opts.skip?.has(f.reflex.hash)) continue;
      if (opts.log !== undefined && !opts.log.has(f.reflex.hash)) continue;
      append({
        ts: stamp(),
        kind: "fired",
        reflex: f.reflex.id,
        hash: f.reflex.hash,
        event,
        action: f.reflex.do,
        shadow: f.shadow,
        delivered: deliveredHashes.has(f.reflex.hash),
        snippet: f.reflex.body,
        ...(opts.call !== undefined ? { call: opts.call } : {}),
        ...(f.shadow && state.heldOut.has(f.reflex.hash) ? { holdout: true } : {}),
        session: state.sessionId,
        root: state.project?.root,
      });
    }
  }

  function logOverride(f: Fired): void {
    append({
      ts: stamp(),
      kind: "override",
      reflex: f.reflex.id,
      hash: f.reflex.hash,
      root: state.project?.root,
    });
  }

  function guardDispatch(ctx: PiExtensionContext, v: Verdict, skip?: Set<string>): boolean {
    if (state.paused || (!v.block && !v.ask)) return false;
    if (v.block) {
      try {
        void Promise.resolve(ctx.abort?.()).catch(() => {
          // best-effort abort
        });
      } catch {
        // best-effort abort
      }
      notify(ctx, `reflex blocked: ${attributedReason(v.block.reflex)}`, "warning");
    }
    record(v, "prompt", { skip });
    return true;
  }

  async function observeExternalFlows(cwd: string, extra: Partial<HostProviderContext> = {}): Promise<void> {
    if (state.isSub || state.paused || !state.project) return;
    const { sessionId, controlSessionId, judgeGeneration } = state;
    const isCurrent = () =>
      state.sessionId === sessionId &&
      state.controlSessionId === controlSessionId &&
      state.judgeGeneration === judgeGeneration;
    const pCtx = buildProviderCtx(cwd, extra);
    await flowRt.observeExternalFlows(pCtx, isCurrent);
  }

  async function initSession(ctx: PiExtensionContext, sessionId: string): Promise<void> {
    pausedDurable = false;
    state.reset();
    flowRt.restore([]);
    state.unsubscribePackControl?.();
    state.unsubscribePackControl = undefined;
    state.home = process.env.REFLEX_HOME || join(homedir(), ".reflex");
    state.isSub = ctx.agent?.kind === "sub";
    state.agentName = typeof ctx.agent?.name === "string" ? ctx.agent.name : "";
    state.agent = state.isSub && typeof ctx.agent?.id === "string" ? agentFields(ctx.agent.id, ctx.agent.parentId) : {};
    state.sessionId = sessionId;
    state.heldOut.clear();
    if (typeof ctx.model?.id === "string" && ctx.model.id.trim() !== "") state.model = ctx.model.id.trim();
    state.project = await resolveProject(ctx.cwd);
    state.laneId = laneIdOf(state.project.root);
    state.config = loadConfig(state.home);
    state.learnedAt = learnedDirOf(state.home, state.project.key, state.project.root, state.config.learnedInRepo);
    state.harnessAt = join(state.home, "learned", "_harness");
    state.harnessPoolIncomplete = false;
    state.verdictCursor.clear();
    reloadReflexes();
    state.log = openLog(state.home, state.project.key);
    if (typeof pi.events?.on === "function") {
      state.unsubscribePackControl = pi.events.on("reflex:set-pack-rule", setPackRule);
    }
    if (state.loadStopped.length > 0) {
      notify(
        ctx,
        `reflex: rule loading stopped at a cap (${state.loadStopped.join(", ")}) — later rules there are absent; /reflex status lists the errors`,
        "warning",
      );
    }
    if (state.isSub) return;
    const active = appendHeader(state.project);
    const untrustedCount = state.untrusted.length + state.untrustedProfiles.length;
    const parts = [
      active > 0 ? `${active} active` : "",
      state.reflexes.length - active > 0 ? `${state.reflexes.length - active} shadow` : "",
      untrustedCount > 0 ? `${untrustedCount} untrusted` : "",
      state.errors.length > 0 ? `${state.errors.length} invalid` : "",
      state.flows.length > 0 ? `${state.flows.length} flow(s)` : "",
      state.untrustedFlows.length > 0 ? `${state.untrustedFlows.length} untrusted flow(s)` : "",
    ].filter(Boolean);
    if (parts.length > 0) notify(ctx, `reflex: ${parts.join(" · ")}`, "info");
  }

  // ---- Lifecycle Events ----

  pi.on("session_start", async (event, ctx) => {
    const previousControlSessionId = state.controlSessionId;
    try {
      const rawId = typeof ctx.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : "";
      const nextControlSessionId = rawId || "";
      if (nextControlSessionId !== state.controlSessionId || event?.reason === "new") {
        state.disabledPackPaths.clear();
        state.claim = undefined;
      }
      state.controlSessionId = nextControlSessionId;
      if (nextControlSessionId !== previousControlSessionId || event?.reason === "new") {
        resetProviders(providers, buildProviderCtx(ctx.cwd));
      }
      const writerId = options.newWriterId ? options.newWriterId() : (nextControlSessionId || randomUUID());
      await initSession(ctx, writerId);
    } catch {
      state.reset();
      flowRt.restore([]);
    }
    restoreSpent(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    try {
      restoreSpent(ctx);
      state.sessionId = options.newWriterId ? options.newWriterId() : randomUUID();
      state.heldOut.clear();
      state.pendingToolInject.clear();
      if (!state.isSub && state.project) appendHeader(state.project);
    } catch {
      // navigation must not throw into host
    }
  });

  pi.on("session_before_compact", (_event, ctx) => {
    try {
      if (hostProfile("pi").compactionEvents !== "session-events") return;
      const branch = ctx.sessionManager?.getBranch?.() ?? [];
      compactPreimage = {
        branch: structuredClone(branch),
        durable: {
          flows: flowRt.snapshot(),
          spent: [...state.spent].sort(),
          toolCalls: state.sessionToolCalls,
          sessionTools: [...state.sessionTools],
          paused: state.paused,
        },
      };
    } catch {
      notify(ctx, "reflex: could not capture selected branch before compaction", "warning");
    }
  });

  pi.on("session_compact", (_event, ctx) => {
    try {
      if (hostProfile("pi").compactionEvents !== "session-events") return;
      restoreSpent(ctx, true);
      compactPreimage = undefined;
      void compactPreimage;
    } catch {
      // non-throwing
    }
  });

  pi.on("session_shutdown", () => {
    try {
      state.rotateJudge();
      if (
        sessionReady(state) &&
        !state.isSub &&
        state.sessionId !== "" &&
        state.endedSessionId !== state.sessionId
      ) {
        state.endedSessionId = state.sessionId;
        append({
          ts: stamp(),
          kind: "end",
          session: state.sessionId,
          root: state.project?.root,
        });
      }
      state.unsubscribePackControl?.();
      state.unsubscribePackControl = undefined;
      runLearning();
    } catch {
      // shutdown must never throw
    }
  });

  pi.on("model_select", (event: PiModelSelectEvent) => {
    try {
      const m = event?.model?.id;
      if (typeof m === "string" && m.trim() !== "") state.model = m.trim();
    } catch {
      // non-throwing
    }
  });

  pi.on("input", async (event: PiInputEvent, ctx): Promise<PiInputResult> => {
    try {
      if (hostProfile("pi").promptVeto !== "input-handled") return undefined;
      const text = (event?.text ?? "").trim();
      state.pendingPrompt = undefined;
      state.satisfiedGuards.clear();
      if (ctx.isIdle?.() === true) state.lastAssistantText = undefined;
      if (!sessionReady(state) || !state.project || state.paused || ctx.agent?.kind === "sub") return undefined;
      if (!text || text.startsWith("/")) return undefined;
      reloadReflexes();
      const rules = armed(ctx);
      if (!rules.some((rule) => rule.on === "prompt" && rule.state === "active" && (rule.do === "block" || rule.do === "ask"))) {
        return undefined;
      }
      const signal: Signal = { event: "prompt", fields: { text } };
      const activeFlows = flowRt.activeFlows({ event: "prompt", fields: signal.fields });
      const resolution = await resolve(rules, signal, activeFlows);
      if (!resolution) return undefined;
      const v = resolution.verdict;
      if (!v.block && !v.ask) {
        if (event.text === text) {
          state.pendingPrompt = {
            text,
            logged: new Set(),
            rowLogged: false,
            resolution,
            rules: ruleSet(),
            generation: state.judgeGeneration,
            activeFlowsKey: JSON.stringify(activeFlows),
          };
        }
        return undefined;
      }
      const log = (resolved: SignalResolution) =>
        append(
          {
            ts: stamp(),
            kind: "prompt",
            text,
            session: state.sessionId,
            root: state.project?.root,
            ...signalMetadata(resolved),
          },
          event.text,
        );
      if (v.block) {
        log(resolution);
        notify(ctx, `reflex blocked: ${attributedReason(v.block.reflex)}`, "warning");
        record(v, "prompt", { delivered: [v.block] });
        return { action: "handled" };
      }
      const first = v.ask;
      if (!first) return undefined;
      const writer = state.sessionId;
      const generation = state.judgeGeneration;
      const traces = new Map<string, NonNullable<SignalResolution["judges"]>[number]>();
      const collect = (r: SignalResolution) => {
        for (const trace of r.judges ?? []) traces.set(trace.hash, trace);
      };
      const logFinal = (r: SignalResolution) => {
        const ordered = state.enabledReflexes.flatMap((rule) =>
          traces.has(rule.hash) ? [traces.get(rule.hash)!] : [],
        );
        log({
          ...r,
          ...(ordered.length ? { judges: ordered.slice(0, 40) } : {}),
          ...(ordered.length > 40 ? { judges_truncated: true } : {}),
        });
      };
      collect(resolution);
      const approved: { ask: Fired; verdict: Verdict }[] = [];
      const logged = new Set<string>();
      const flush = () => {
        for (const { ask, verdict } of approved) {
          logOverride(ask);
          const final = new Set(
            verdict.fired
              .filter((f) => (f.shadow || f.reflex.hash === ask.reflex.hash) && !logged.has(f.reflex.hash))
              .map((f) => f.reflex.hash),
          );
          for (const hash of final) logged.add(hash);
          record(verdict, "prompt", { delivered: ctx.hasUI ? [ask] : [], log: final });
        }
      };
      let current = resolution;
      for (let ask = first; ;) {
        const yes = await confirmOrNo(ctx, ask);
        if (state.sessionId !== writer || state.judgeGeneration !== generation) return undefined;
        if (!yes) {
          logFinal(current);
          flush();
          notify(ctx, `reflex held: ${attributedReason(ask.reflex)}`, "warning");
          record(current.verdict, "prompt", { skip: logged, delivered: ctx.hasUI ? [ask] : [] });
          return { action: "handled" };
        }
        approved.push({ ask, verdict: current.verdict });
        state.satisfiedGuards.add(ask.reflex.hash);
        const dispatchFlows = flowRt.activeFlows({ event: "prompt", fields: signal.fields });
        const dispatch = await resolve(armed(ctx), signal, dispatchFlows);
        if (!dispatch) return undefined;
        collect(dispatch);
        const next = dispatch.verdict;
        if (next.block) {
          logFinal(dispatch);
          flush();
          notify(ctx, `reflex blocked: ${attributedReason(next.block.reflex)}`, "warning");
          record(next, "prompt", { skip: logged, delivered: [next.block] });
          return { action: "handled" };
        }
        current = dispatch;
        if (next.ask) {
          ask = next.ask;
          continue;
        }
        logFinal(dispatch);
        flush();
        state.pendingPrompt = {
          text,
          logged,
          rowLogged: true,
          resolution: dispatch,
          rules: ruleSet(),
          generation: state.judgeGeneration,
          activeFlowsKey: JSON.stringify(dispatchFlows),
        };
        return undefined;
      }
    } catch {
      return undefined;
    }
  });

  pi.on("before_agent_start", async (event: PiBeforeAgentStartEvent, ctx): Promise<PiBeforeAgentStartResult> => {
    try {
      if (!sessionReady(state) || !state.project) return undefined;
      if (event?.messageType === "custom") return undefined;
      const promptText = typeof event?.prompt === "string" ? event.prompt : "";
      const promptVeto = hostProfile("pi").promptVeto === "input-handled";
      const promptSignal = { event: "prompt", fields: { text: promptText } } as const;
      await notifyOnSignal(providers, promptSignal, event, buildProviderCtx(ctx.cwd));
      if (ctx.agent?.kind === "sub") {
        if (!promptVeto) return undefined;
        ensureSubBinding(ctx);
        if (state.flowBindingError) return undefined;
        if (!state.paused) {
          const guards = armed(ctx).filter((r) => r.on === "prompt" && r.do !== "inject");
          if (guards.length) {
            const resolution = await resolve(guards, promptSignal, flowRt.activeFlows(promptSignal));
            if (!resolution || guardDispatch(ctx, resolution.verdict)) return undefined;
          }
        }
        flowRt.start("prompt", { text: promptText });
        const flowText = flowRt.stepText();
        if (state.paused) return undefined;
        return flowText ? { message: { customType: "reflex", content: flowText, display: false } } : undefined;
      }
      reloadReflexes();
      if (!promptVeto) {
        state.turnTools = [];
        state.pendingPrompt = undefined;
        append({ ts: stamp(), kind: "prompt", text: promptText, session: state.sessionId, root: state.project.root });
        return undefined;
      }
      const bridged =
        state.pendingPrompt && state.pendingPrompt.text === promptText.trim() ? state.pendingPrompt : undefined;
      state.pendingPrompt = undefined;
      if (!bridged) state.satisfiedGuards.clear();
      const skip = bridged?.logged;
      const activeFlows = flowRt.activeFlows(promptSignal);
      const activeFlowsKey = JSON.stringify(activeFlows);
      const resolution =
        bridged?.resolution &&
        bridged.rules === ruleSet() &&
        bridged.generation === state.judgeGeneration &&
        bridged.activeFlowsKey === activeFlowsKey
          ? {
              ...bridged.resolution,
              verdict: evaluate(armed(ctx), promptSignal, state.config, {
                ...bridged.resolution.matcherResolution,
                activeFlows,
                ...effectiveRuntimeContext(state),
              }),
            }
          : await resolve(armed(ctx), promptSignal, activeFlows);
      if (!resolution) return undefined;
      const v = resolution.verdict;
      if (!bridged?.rowLogged) {
        append({
          ts: stamp(),
          kind: "prompt",
          text: promptText,
          session: state.sessionId,
          root: state.project.root,
          ...signalMetadata(resolution),
        });
      }
      if (guardDispatch(ctx, v, skip)) {
        if (!v.block) state.turnTools = [];
        return undefined;
      }
      state.turnTools = [];
      flowRt.start("prompt", { text: promptText });
      const { sessionId, controlSessionId, judgeGeneration } = state;
      await observeExternalFlows(ctx.cwd);
      if (
        state.sessionId !== sessionId ||
        state.controlSessionId !== controlSessionId ||
        state.judgeGeneration !== judgeGeneration
      ) {
        return undefined;
      }
      const flowText = flowRt.stepText();
      if (state.paused) {
        record(v, "prompt", { skip, delivered: [] });
        return undefined;
      }
      const reflexText = injectText(v);
      const inject = joinText(reflexText, flowText);
      // Pi 1.7.0 commits the returned message immediately without emitting message_start, so record/spend now.
      record(v, "prompt", { skip, delivered: reflexText ? v.inject : [] });
      return inject ? { message: { customType: "reflex", content: inject, display: false } } : undefined;
    } catch {
      return undefined;
    }
  });

  pi.on("turn_start", () => {
    try {
      state.stopInjectedThisTurn = false;
      state.spentTurn.clear();
      flowRt.turn();
    } catch {
      // non-throwing
    }
  });

  pi.on("turn_end", (event: PiTurnEndEvent) => {
    try {
      const msg = event?.message;
      const m = msg?.model;
      if (typeof m === "string" && m.trim() !== "") state.model = m.trim();
      if (msg?.role === "assistant") {
        const text = extractMessageText(msg.content);
        if (text) state.lastAssistantText = text;
      }
      state.turnCount++;
      if (state.turnCount % 10 === 0) runLearning();
    } catch {
      // non-throwing
    }
  });

  pi.on("agent_start", () => {
    try {
      state.lastAssistantText = undefined;
    } catch {
      // non-throwing
    }
  });

  pi.on("agent_end", (event: PiAgentEndEvent) => {
    try {
      const last = extractLastAssistant(event?.messages);
      if (last.model) state.model = last.model;
      if (last.text !== undefined) state.lastAssistantText = last.text;
    } catch {
      // non-throwing
    }
  });

  async function gateTool(
    event: PiToolCallEvent,
    ctx: PiExtensionContext,
    mark: { retry: boolean; replay: string | undefined },
  ): Promise<PiToolCallResult> {
    if (!sessionReady(state) || !state.project) return undefined;
    if (state.binding === null || state.flowBinding === null) ensureSubBinding(ctx);
    const tool = event.toolName;
    const toolArgs = plainObject(event.input);
    const command = str(toolArgs?.command);
    const paths = toolTargets(toolArgs);
    const path = paths[0];
    const editText = Array.isArray(toolArgs?.edits)
      ? toolArgs.edits
          .map((e) => {
            const rec = plainObject(e);
            return str(rec?.newText) ?? str(rec?.new_string) ?? "";
          })
          .filter(Boolean)
          .join("\n")
      : "";
    const content = str(toolArgs?.content) ?? (editText !== "" ? editText : undefined);
    const args = argKeys(toolArgs);
    const line = toolLine(tool, toolArgs);
    if (line) {
      state.turnTools.push(line);
      state.sessionTools.push(line);
    }
    state.sessionToolCalls++;
    if (state.flowBindingError) return { block: true, reason: state.flowBindingError };
    const writeBinding = state.binding ?? (state.bindInvalid ? { roots: [] } : effectiveProfile(state)?.write);
    const outside = writeBinding ? outsideOf(writeBinding, ctx.cwd, homedir(), { tool, targets: paths, command }) : undefined;
    const call = str(event.toolCallId);
    const flowExtra = { paths, ...(toolArgs !== undefined ? { args: toolArgs } : {}) };
    const toolFields = { tool, command, path, content, ...(outside !== undefined ? { outside } : {}) };
    const activeFlows = flowRt.activeFlows({ event: "tool", fields: toolFields, ...flowExtra });
    const signal: Signal = {
      event: "tool",
      paths,
      ...(toolArgs !== undefined ? { args: toolArgs } : {}),
      fields: { tool, command, path, content, outside, ...(state.isSub ? { sub: "1" } : {}) },
    };
    const { sessionId, controlSessionId, judgeGeneration } = state;
    const isCurrent = () =>
      state.sessionId === sessionId &&
      state.controlSessionId === controlSessionId &&
      state.judgeGeneration === judgeGeneration;
    const pCtx = buildProviderCtx(ctx.cwd, { command, commandCwd: str(toolArgs?.cwd), toolInput: toolArgs });
    await notifyOnSignal(providers, signal, event, pCtx);
    let resolution = await resolve(armed(ctx, signal, pCtx), signal, activeFlows);
    if (!resolution || !isCurrent()) return undefined;
    if (!state.paused && hasProviderHook(providers, "beforeBlock")) {
      const blockingHits = resolution.verdict.fired.filter((hit) => !hit.shadow && hit.reflex.do === "block");
      if (blockingHits.length > 0) {
        const allowedKeys = new Set<string>();
        for (const hit of blockingHits) {
          let exempted = false;
          for (const p of providers) {
            let beforeBlock: HostProvider["beforeBlock"];
            try {
              beforeBlock = p?.beforeBlock;
            } catch {
              continue;
            }
            if (typeof beforeBlock !== "function") continue;
            const allow = await runBounded(() => beforeBlock.call(p, hit.reflex, signal, pCtx), providerTimeoutMs, false);
            if (!isCurrent()) return undefined;
            if (allow === true) {
              exempted = true;
              break;
            }
          }
          if (exempted) allowedKeys.add(`${hit.reflex.path}\0${hit.reflex.hash}`);
        }
        if (allowedKeys.size > 0) {
          const rearmed = armed(ctx, signal, pCtx).filter((r) => !allowedKeys.has(`${r.path}\0${r.hash}`));
          resolution = await resolve(rearmed, signal, activeFlows);
          if (!resolution || !isCurrent()) return undefined;
        }
      }
    }
    const v = resolution.verdict;
    append({
      ts: stamp(),
      kind: "tool",
      tool,
      ...(command !== undefined ? { command } : {}),
      ...(path !== undefined ? { path } : {}),
      ...(args !== undefined ? { args } : {}),
      ...(call !== undefined ? { call } : {}),
      ...(mark.retry ? { retry: true } : {}),
      ...(mark.replay !== undefined ? { replay: mark.replay } : {}),
      session: state.sessionId,
      root: state.project.root,
      ...signalMetadata(resolution),
    });
    if (state.writerJournaled !== state.sessionId) {
      state.writerJournaled = state.sessionId;
      try {
        pi.appendEntry(WRITER_TYPE, { session: state.sessionId });
      } catch {
        // best-effort lineage
      }
    }
    if (state.paused) {
      flowRt.start("tool", toolFields, flowExtra);
      flowRt.guardTool(toolFields, call, flowExtra);
      record(v, "tool", { call });
      return undefined;
    }
    if (v.block) {
      const blocks = v.fired.filter((hit) => !hit.shadow && hit.reflex.do === "block");
      const reasons: string[] = [];
      for (const hit of blocks) {
        const extras: string[] = [];
        for (const p of providers) {
          let enrichRefusal: HostProvider["enrichRefusal"];
          try {
            enrichRefusal = p?.enrichRefusal;
          } catch {
            continue;
          }
          if (typeof enrichRefusal !== "function") continue;
          const extra = await runBounded(() => enrichRefusal.call(p, hit.reflex, signal, pCtx), providerTimeoutMs, undefined);
          if (!isCurrent()) return undefined;
          if (typeof extra === "string") {
            const cleaned = extra.replace(/^(?:\r?\n)+/, "");
            if (cleaned.trim() !== "") extras.push(cleaned);
          }
        }
        reasons.push(
          attributedReason(hit.reflex, extras.length > 0 ? `${hit.reflex.body}\n\n${extras.join("\n\n")}` : hit.reflex.body),
        );
      }
      record(v, "tool", { delivered: blocks, call });
      return { block: true, reason: reasons.join("\n\n") };
    }
    if (flowRt.wouldBlockTool(toolFields, flowExtra)) {
      const flowBlock = flowRt.guardTool(toolFields, call, flowExtra);
      if (flowBlock !== undefined) {
        record(v, "tool", { call });
        return { block: true, reason: flowBlock };
      }
    }
    if (v.ask) {
      const ask = v.ask;
      const yes = await confirmOrNo(ctx, ask);
      if (!isCurrent()) return undefined;
      record(v, "tool", { delivered: ctx.hasUI ? [ask] : [], call });
      if (yes) {
        logOverride(ask);
        flowRt.start("tool", toolFields, flowExtra);
        const flowBlock = flowRt.guardTool(toolFields, call, flowExtra);
        if (flowBlock !== undefined) return { block: true, reason: flowBlock };
        return undefined;
      }
      return {
        block: true,
        reason: ctx.hasUI
          ? attributedReason(ask.reflex)
          : attributedReason(ask.reflex, `${ask.reflex.body}\n(needs confirmation, no UI)`),
      };
    }
    flowRt.start("tool", toolFields, flowExtra);
    const flowBlock = flowRt.guardTool(toolFields, call, flowExtra);
    if (flowBlock !== undefined) {
      record(v, "tool", { call });
      return { block: true, reason: flowBlock };
    }
    const reflexText = injectText(v);
    if (reflexText) {
      record(v, "tool", { delivered: call !== undefined ? v.inject : [], call });
      if (call !== undefined) {
        state.pendingToolInject.delete(call);
        state.pendingToolInject.set(call, reflexText);
        while (state.pendingToolInject.size > PENDING_TOOL_INJECT_MAX) {
          state.pendingToolInject.delete(state.pendingToolInject.keys().next().value!);
        }
      }
      return undefined;
    }
    record(v, "tool", { call });
    return undefined;
  }

  pi.on("tool_call", async (event: PiToolCallEvent, ctx): Promise<PiToolCallResult> => {
    let id: string | undefined;
    try {
      const rawInput = plainObject(event?.input);
      id = replayId(rawInput);
      let input = rawInput ?? {};
      if (id !== undefined) {
        const held = state.held.get(id);
        if (held === undefined || held.tool !== event.toolName) {
          return { block: true, reason: `reflex: no held ${event.toolName} call ${id} in this session; resend the full call.` };
        }
        input = held.input;
      }
      const key = holdable(input) ? `${event.toolName}\0${toolTargets(input).join("\n")}` : undefined;
      const retry = key !== undefined && state.refusedWrites.has(key);
      const { sessionId, controlSessionId, judgeGeneration } = state;
      const result = await gateTool({ ...event, input }, ctx, { retry, replay: id });
      if (
        state.sessionId !== sessionId ||
        state.controlSessionId !== controlSessionId ||
        state.judgeGeneration !== judgeGeneration
      ) {
        return undefined;
      }
      if (result && "block" in result) {
        if (key === undefined) return result;
        state.refusedWrites.add(key);
        const hold = id ?? randomBytes(4).toString("hex");
        state.held.delete(hold);
        state.held.set(hold, { tool: event.toolName, input });
        while (state.held.size > HELD_MAX) state.held.delete(state.held.keys().next().value!);
        const note = `reflex held this ${event.toolName} call as ${hold}. Once this is handled, re-issue ${event.toolName} with any one text argument set to exactly \`reflex:replay ${hold}\` instead of resending the payload.`;
        const reason = result.reason ?? "";
        const at = reason.lastIndexOf("\n— reflex ");
        return {
          block: true,
          reason: at < 0 ? `${reason}\n\n${note}` : `${reason.slice(0, at)}\n\n${note}${reason.slice(at)}`,
        };
      }
      if (id !== undefined) {
        if (rawInput) {
          for (const k of Object.keys(rawInput)) delete rawInput[k];
          Object.assign(rawInput, input);
        }
        state.held.delete(id);
      }
      if (key !== undefined) state.refusedWrites.delete(key);
      return id !== undefined ? { input } : result;
    } catch {
      return {
        block: true,
        reason:
          id !== undefined
            ? "reflex: replay failed; resend the full call."
            : "reflex: internal error while evaluating tool call; blocking fail-closed.",
      };
    }
  });

  pi.on("tool_result", async (event: PiToolResultEvent, ctx): Promise<PiToolResultResult> => {
    try {
      if (!sessionReady(state) || !state.project) return undefined;
      const text = (Array.isArray(event.content) ? event.content : [])
        .map((c) => (c && typeof c === "object" && typeof c.text === "string" ? c.text : ""))
        .join("\n");
      const errorKnown = hostProfile("pi").errorFlags === "is-error";
      const call = str(event.toolCallId);
      const queuedToolInject = call !== undefined ? state.pendingToolInject.get(call) : undefined;
      if (call !== undefined) state.pendingToolInject.delete(call);
      const { sessionId, controlSessionId, judgeGeneration } = state;
      const isCurrent = () =>
        state.sessionId === sessionId &&
        state.controlSessionId === controlSessionId &&
        state.judgeGeneration === judgeGeneration;
      const toolArgs = plainObject(event.input);
      const resultSignal: Signal = {
        event: "result",
        fields: {
          tool: event.toolName,
          text,
          error: errorKnown && event.isError === true ? "1" : undefined,
          ...(state.isSub ? { sub: "1" } : {}),
        },
      };
      const pCtx = buildProviderCtx(ctx.cwd, {
        errorKnown,
        toolInput: toolArgs,
        command: str(toolArgs?.command),
        stdout: text,
        commandCwd: str(toolArgs?.cwd),
      });
      if (errorKnown) {
        await notifyOnSignal(providers, resultSignal, event, pCtx);
        if (!isCurrent()) return undefined;
        if (hasProviderHook(providers, "getClaim")) state.claim = collectClaim(providers, pCtx);
        if (!state.flowBindingError) flowRt.start("result", { tool: event.toolName, text });
        flowRt.result(call, text, event.isError === true);
        if (event.toolName === "bash" && typeof toolArgs?.command === "string") {
          await observeExternalFlows(ctx.cwd, {
            command: toolArgs.command,
            stdout: text,
            commandCwd: str(toolArgs?.cwd),
            toolInput: toolArgs,
          });
          if (!isCurrent()) return undefined;
        }
      }
      const resolution = await resolve(
        resultRules(armed(ctx), state.laneId, errorKnown && event.isError === true),
        resultSignal,
      );
      if (!resolution) return undefined;
      const v = resolution.verdict;
      append({
        ts: stamp(),
        kind: "result",
        tool: event.toolName,
        error: event.isError === true,
        text,
        ...(call !== undefined ? { call } : {}),
        session: state.sessionId,
        root: state.project.root,
        ...signalMetadata(resolution),
      });
      const flowText = errorKnown && !flowRt.inFlight() ? flowRt.stepText() : "";
      const reflexText = injectText(v);
      if (state.paused) {
        record(v, "result", { call });
        return undefined;
      }
      record(v, "result", { delivered: reflexText ? v.inject : [], call });
      const inject = joinText(queuedToolInject ?? "", reflexText, flowText);
      if (!inject) return undefined;
      return {
        content: [...(Array.isArray(event.content) ? event.content : []), { type: "text", text: inject }],
        ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
      };
    } catch {
      return undefined;
    }
  });

  pi.on("agent_before_settle", async (event: PiAgentBeforeSettleEvent, ctx): Promise<PiAgentBeforeSettleResult> => {
    try {
      if (!sessionReady(state) || ctx.agent?.kind === "sub") return undefined;
      const fromEvent = extractLastAssistant(event?.messages);
      if (fromEvent.model) state.model = fromEvent.model;
      let branchText: string | undefined;
      if (fromEvent.text === undefined && state.lastAssistantText === undefined) {
        try {
          branchText = extractLastAssistantFromBranch(ctx.sessionManager?.getBranch?.() ?? []);
        } catch {
          branchText = undefined;
        }
      }
      const stopText = fromEvent.text ?? state.lastAssistantText ?? branchText ?? "";
      if (hostProfile("pi").stopTiming !== "main-final") {
        logStop(state, stopText);
        return undefined;
      }
      const stopSignal: Signal = {
        event: "stop",
        fields: {
          text: stopText,
          tools: state.turnTools.join("\n"),
          session_tools: joinTail(state.sessionTools),
          tool_calls: String(state.sessionToolCalls),
        },
      };
      await notifyOnSignal(providers, stopSignal, event, buildProviderCtx(ctx.cwd));
      const resolution = await resolve(armed(ctx), stopSignal);
      if (!resolution) return undefined;
      logStop(state, stopText, signalMetadata(resolution));
      if (state.paused) return undefined;
      const v = resolution.verdict;
      const continueWith = (content: string): PiAgentBeforeSettleResult => ({
        entries: [
          ...(Array.isArray(event?.entries) ? event.entries : []),
          { type: "custom_message", customType: "reflex", content, display: false },
        ],
        continue: true,
      });
      if (v.block) {
        record(v, "stop", { delivered: [v.block] });
        return continueWith(attributedReason(v.block.reflex));
      }
      state.flowUi = ctx;
      const flowBlock = flowRt.stop();
      if (flowBlock !== undefined) {
        record(v, "stop", { delivered: [] });
        return continueWith(flowBlock);
      }
      if (v.ask) {
        const ask = v.ask;
        const yes = await confirmOrNo(ctx, ask);
        record(v, "stop", { delivered: ctx.hasUI ? [ask] : [] });
        if (!yes) return continueWith(attributedReason(ask.reflex));
        logOverride(ask);
        return undefined;
      }
      const inject = injectText(v);
      if (inject && !state.stopInjectedThisTurn) {
        state.stopInjectedThisTurn = true;
        record(v, "stop", { delivered: v.inject });
        return continueWith(inject);
      }
      record(v, "stop", { delivered: [] });
      return undefined;
    } catch {
      return undefined;
    }
  });

  // ---- /reflex command ----

  const proposalLabel = (p: Proposal, i: number): string => {
    const id = p.kind === "create" ? basename(p.path) : p.reflex.id;
    return p.kind === "create"
      ? `${i + 1}. create ${basename(p.path)} (${dirname(p.path)}): ${p.reason}\n${p.content}`
      : `${i + 1}. ${p.kind} ${id}: ${p.reason}`;
  };

  const loadedSource = (path: string, hash: string): string | undefined => {
    const read = readBounded(path);
    if (read.content === undefined) return undefined;
    const text = read.content.toString("utf8");
    return sha256(text) === hash ? text : undefined;
  };

  const c1Sections = (rows: LogRow[], pool: { rows: LogRow[] } | undefined): string[][] => {
    const config = state.config;
    const own = config.learnedInRepo ? state.project!.root : undefined;
    const loaded = state.reflexes;
    const compiledRules: { id: string; hash: string }[] = [];
    for (const r of loaded) {
      const source = loadedSource(r.path, r.hash);
      if (source !== undefined && compiledProvenance(source) !== undefined) {
        compiledRules.push({ id: `${r.scope}/${r.id}`, hash: r.hash });
      }
    }
    const compiledFlows: { flow: string; hash: string; provenance: Provenance }[] = [];
    for (const f of state.flows) {
      const source = loadedSource(f.path, f.hash);
      const provenance = source === undefined ? undefined : compiledProvenance(source);
      if (provenance !== undefined) {
        compiledFlows.push({ flow: `${f.scope}/${f.id}`, hash: f.hash, provenance });
      }
    }
    const projectOutcomes = outcomesByHash(rows, own);
    const poolOutcomes = pool === undefined ? undefined : outcomesByHash(pool.rows);
    const files: Record<"project" | "harness", { id: string; content: string; trusted: boolean }[]> = {
      project: [],
      harness: [],
    };
    for (const { r, trusted } of [
      ...loaded.map((r) => ({ r, trusted: true })),
      ...state.untrusted.map((r) => ({ r, trusted: false })),
    ]) {
      const group = r.scope === "harness" ? "harness" : "project";
      const o = (group === "harness" ? poolOutcomes : projectOutcomes)?.get(r.hash);
      const measured = trusted && o !== undefined && o.treated.n + o.control.n > 0;
      if (!r.learned && !measured) continue;
      const content = loadedSource(r.path, r.hash);
      if (content !== undefined) files[group].push({ id: `${r.scope}/${r.id}`, content, trusted });
    }
    const links: { link: TraceLink; poolIncomplete: boolean }[] = [
      ...traceLinks({ files: files.project, rows, config, root: own }).map((link) => ({
        link,
        poolIncomplete: false,
      })),
      ...traceLinks({ files: files.harness, rows: pool?.rows ?? [], config }).map((link) => ({
        link,
        poolIncomplete: pool === undefined,
      })),
    ];
    return [
      flowReportLines(flowStats(rows)),
      compiledReportLines(compiledFires(rows, compiledRules)),
      estimateReportLines(flowTokenEstimate(rows, compiledFlows)),
      ...links.map(({ link, poolIncomplete }) => traceBlock(link, { poolIncomplete })),
    ];
  };

  const runHelp = (ctx: PiExtensionCommandContext): void => {
    notify(
      ctx,
      "reflex: /reflex [status] | report | check [flow] | learn | review | distill [harness] | global | trust | pause | resume",
      "info",
    );
  };

  const runPause = (ctx: PiExtensionCommandContext): void => {
    const persisted = setPaused(true);
    notify(
      ctx,
      persisted
        ? "reflex paused (logging continues)"
        : "reflex paused live; pause was not persisted (logging continues)",
      persisted ? "info" : "warning",
    );
  };

  const runResume = (ctx: PiExtensionCommandContext): void => {
    const persisted = setPaused(false);
    notify(
      ctx,
      persisted ? "reflex resumed" : "reflex resume failed; still paused (not persisted)",
      persisted ? "info" : "warning",
    );
  };

  const runTrust = (ctx: PiExtensionCommandContext): void => {
    const hashes = [...state.untrusted, ...state.untrustedFlows, ...state.untrustedProfiles].map((r) => r.hash);
    if (hashes.length === 0) {
      notify(ctx, "reflex: nothing untrusted", "info");
      return;
    }
    const count = hashes.length;
    trustHashes(state.home, hashes);
    reloadReflexes();
    notify(ctx, `reflex: trusted ${count} file(s), ${state.reflexes.length} loaded`, "info");
  };

  const runCheck = (ctx: PiExtensionCommandContext, cmd: string): void => {
    reloadReflexes();
    const want = cmd.slice(5).trim();
    const matches = (path: string) => !want || basename(path).replace(/\.md$/i, "") === want;
    const reports = checkFlowInventory(state.flows);
    const lines = state.flows
      .filter((f) => matches(f.path))
      .flatMap((flow) => flowReport(flow.path, { flow, check: reports.get(`${flow.scope}/${flow.id}`)! }));
    for (const error of state.errors) {
      if (!error.message.startsWith("flow:") || !matches(error.path)) continue;
      const source = readBounded(error.path).content?.toString("utf8");
      const parsed = source === undefined ? undefined : inspectFlow(source, error.path, "user", true);
      if (
        parsed &&
        !("message" in parsed) &&
        parsed.flow.start.event !== "parent" &&
        !parsed.flow.steps.some((step) => step.run)
      ) {
        lines.push(...flowReport(error.path, { flow: parsed.flow, check: checkFlow(parsed.flow) }));
      } else {
        lines.push(`${error.path}: invalid — ${error.message}`);
      }
    }
    notify(
      ctx,
      lines.length > 0 ? `reflex check:\n${lines.join("\n")}` : `reflex check: no flow${want ? ` named ${want}` : "s"}`,
      "info",
    );
  };

  const runDistill = (ctx: PiExtensionCommandContext, cmd: string): void => {
    const pooled = cmd === "distill harness";
    const pool = pooled ? readPool(state.home) : undefined;
    if (pool?.errors.length) {
      notify(ctx, `reflex distill harness: incomplete pool — ${pool.errors.join("; ")}`, "warning");
      return;
    }
    const list = clusters(pool?.rows ?? state.log!.read(), {
      root: pooled ? undefined : state.project!.root,
      existing: pooled ? state.reflexes.filter((r) => r.scope !== "project") : state.reflexes,
    });
    if (list.length === 0) {
      notify(ctx, "reflex distill: no uncovered recurring failures", "info");
      return;
    }
    const answerPath = pooled ? join(state.home, "distill", "_harness.json") : distillPath();
    mkdirSync(dirname(answerPath), { recursive: true });
    const text = brief(list, answerPath, pooled);
    try {
      if (typeof pi.sendUserMessage !== "function") throw new Error("sendUserMessage unavailable");
      pi.sendUserMessage(text);
      notify(
        ctx,
        `reflex distill: sent ${list.length} cluster(s); the answer lands in ${answerPath} — then /reflex review`,
        "info",
      );
    } catch {
      notify(ctx, `reflex distill: could not send the request; brief follows\n${text}`, "warning");
    }
  };

  const runGlobal = async (ctx: PiExtensionCommandContext): Promise<void> => {
    const proposals = globalProposals({ home: state.home, config: state.config, existing: state.reflexes });
    if (proposals.length === 0) {
      notify(ctx, "reflex global: no rule has beaten its holdout in 2+ projects", "info");
      return;
    }
    if (!ctx.hasUI || typeof ctx.ui?.select !== "function") {
      notify(ctx, `reflex global proposals (apply needs a UI):\n${proposals.map(proposalLabel).join("\n")}`, "info");
      return;
    }
    let left = proposals;
    while (left.length > 0) {
      const labels = left.map(proposalLabel);
      const choice = await ctx.ui.select("reflex global — publish one as a pack rule", [...labels, "done"]);
      const p = choice && choice !== "done" ? left[labels.indexOf(choice)] : undefined;
      if (!p) break;
      const outcome = applyGlobal(p, state.home);
      notify(
        ctx,
        outcome.status === "applied"
          ? `reflex: published ${basename(p.path)}`
          : `reflex: ${outcome.status} ${basename(p.path)}: ${outcome.reason}`,
        outcome.status === "applied" ? "info" : "warning",
      );
      left = left.filter((q) => q !== p);
    }
    reloadReflexes();
  };

  const runLearn = (ctx: PiExtensionCommandContext): void => {
    const { applications, pending: pend } = runLearning();
    const lines = [
      ...applications.map((a) => {
        const id = a.proposal.kind === "create" ? basename(a.proposal.path) : a.proposal.reflex.id;
        if (a.outcome.status === "applied") {
          const note = a.approved
            ? ""
            : ` — written but not trusted, run /reflex trust${a.trustError ? `: ${a.trustError}` : ""}`;
          return `applied ${a.proposal.kind}: ${a.proposal.reason}${note}`;
        }
        return `${a.outcome.status} ${a.proposal.kind} ${id}: ${a.outcome.reason}`;
      }),
      ...pend.map((p) => `pending ${p.kind}: ${p.reason}`),
    ];
    notify(ctx, lines.length > 0 ? `reflex learn:\n${lines.join("\n")}` : "reflex learn: nothing to do", "info");
  };

  const runReview = async (ctx: PiExtensionCommandContext): Promise<void> => {
    let proposals = computeProposals();
    if (state.harnessStats.length > 0) notify(ctx, state.harnessStats.join("\n"), "info");
    if (state.distillProblems.length > 0) {
      notify(ctx, `reflex distill answer — rejected entries:\n${state.distillProblems.join("\n")}`, "warning");
    }
    if (proposals.length === 0) {
      notify(ctx, "reflex review: no proposals", "info");
      return;
    }
    if (!ctx.hasUI || typeof ctx.ui?.select !== "function") {
      notify(ctx, `reflex proposals:\n${proposals.map(proposalLabel).join("\n")}`, "info");
      return;
    }
    for (;;) {
      const labels = proposals.map(proposalLabel);
      const choice = await ctx.ui.select("reflex review — apply one", [...labels, "done"]);
      if (!choice || choice === "done") break;
      const p = proposals[labels.indexOf(choice)];
      if (!p) break;
      const harness = isHarnessProposal(p);
      const outcome = applyProposal(p, {
        root: state.project!.root,
        learnedDir: state.learnedAt || undefined,
        harnessDir: state.harnessAt,
      });
      let approved = true;
      let trustError = "";
      if (outcome.status === "applied" && outcome.hash && !harness) {
        try {
          trustHashes(state.home, [outcome.hash]);
        } catch (e) {
          approved = false;
          trustError = e instanceof Error ? e.message : String(e);
        }
      }
      const tomb = verdictRow(p, outcome, { session: state.sessionId, root: state.project!.root });
      if (tomb) append(tomb);
      const id = p.kind === "create" ? basename(p.path) : p.reflex.id;
      if (outcome.status === "applied") {
        notify(
          ctx,
          `reflex: applied ${p.kind} ${id}${approved ? "" : ` — written but not trusted, run /reflex trust: ${trustError}`}`,
          "info",
        );
      } else {
        notify(ctx, `reflex: ${outcome.status} ${p.kind} ${id}: ${outcome.reason}`, "warning");
      }
      reloadReflexes();
      proposals = computeProposals();
      if (proposals.length === 0) break;
    }
    reloadReflexes();
  };

  const runReport = (ctx: PiExtensionCommandContext): void => {
    reloadReflexes();
    const cutoff = Date.now();
    const rows = state.log!.read();
    const reflexes = state.reflexes;
    const home = state.home;
    const pool = readPool(home);
    const pooled = pool.errors.length === 0;
    const evidence = evidenceRows({
      projectRules: reflexes.filter((r) => r.scope === "project" && r.learned),
      harnessRules: reflexes.filter((r) => r.scope === "harness"),
      projectRows: rows,
      pool: pooled ? pool : undefined,
      config: state.config,
      root: state.project!.root,
    });
    const reportPath = join(home, "report.json");
    let lastView: number | undefined;
    const stampRead = readBounded(reportPath);
    if (stampRead.content !== undefined) {
      try {
        const parsed = JSON.parse(stampRead.content.toString("utf8")) as { lastView?: unknown };
        if (typeof parsed?.lastView === "number" && Number.isFinite(parsed.lastView)) lastView = parsed.lastView;
      } catch {
        // corrupt stamp counts as absent
      }
    }
    const widest = pooled ? pool.rows : rows;
    const lines = [
      `reflex report — ${evidence.length} learned rule(s)${pooled ? `, pooled ${pool.projects} project log(s)` : " — pool incomplete"}`,
      ...reportTable(evidence),
      ...deletedLines(widest),
      ...sinceLines(widest, lastView),
    ];
    const sections = [lines, ...c1Sections(rows, pooled ? pool : undefined)];
    notify(ctx, sections.filter((s) => s.length > 0).map((s) => s.join("\n")).join("\n\n"), "info");
    if (pooled) {
      try {
        atomicHomeWrite(reportPath, `${JSON.stringify({ lastView: cutoff }, null, 2)}\n`);
      } catch (e) {
        notify(
          ctx,
          `reflex: report shown but the last-view stamp was not written — the next report will repeat this window: ${e instanceof Error ? e.message : String(e)}`,
          "warning",
        );
      }
    }
  };

  const runStatus = (ctx: PiExtensionCommandContext): void => {
    const project = state.project!;
    reloadReflexes();
    const rows = state.log!.read();
    const reflexes = state.reflexes;
    const errors = state.errors;
    const untrustedFlows = state.untrustedFlows;
    const firedLines = rows
      .filter((r) => r.kind === "fired")
      .slice(-5)
      .map((r) =>
        r.kind === "fired" ? `  ${r.reflex} ${r.action}${r.shadow ? " (shadow)" : ""} on ${r.event}` : "",
      );
    const active = reflexes.filter((r) => r.state === "active").length;
    const pool = readPool(state.home);
    const evidence = evidenceRows({
      projectRules: reflexes.filter((r) => r.scope === "project" && r.learned),
      harnessRules: reflexes.filter((r) => r.scope === "harness"),
      projectRows: rows,
      pool: pool.errors.length > 0 ? undefined : pool,
      config: state.config,
      root: project.root,
    });
    const packFiles = state.packFiles;
    const packLines =
      packFiles === undefined
        ? ["pack inventory unavailable — loading refused or incomplete"]
        : [...packFiles.entries()]
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(
              ([pack, files]) =>
                `pack ${pack}: ${files.length} file(s) digest ${sha256(files.length ? `${files.sort().join("\n")}\n` : "").slice(0, 12)}`,
            );
    const judgeDiagnostic = judgeUnavailable(state.config);
    const untrustedCount = state.untrusted.length + state.untrustedProfiles.length;
    const lines = [
      `reflex project ${project.key}${state.paused ? " (paused)" : ""}`,
      `  ${reflexes.length} loaded (${active} active, ${reflexes.length - active} shadow)` +
        `${untrustedCount > 0 ? `, ${untrustedCount} untrusted` : ""}` +
        `${errors.length > 0 ? `, ${errors.length} invalid` : ""}`,
      `  host capabilities ${canonicalJSON(hostProfile("pi"))}`,
      ...(judgeDiagnostic ? [`  ${judgeDiagnostic}`] : []),
      ...(state.loadStopped.length > 0
        ? [`  loading stopped at a cap (${state.loadStopped.join(", ")}): later rules in that domain are absent`]
        : []),
      ...errors.slice(0, 5).map((e) => `  invalid ${e.path}: ${e.message}`),
      ...(errors.length > 5 ? [`  … ${errors.length - 5} more invalid`] : []),
      ...state.untrustedProfiles.map((p) => `  untrusted ${p.path}`),
      ...packLines.map((l) => `  ${l}`),
      ...(state.flows.length + untrustedFlows.length > 0
        ? [`  ${state.flows.length} flow(s)${untrustedFlows.length > 0 ? `, ${untrustedFlows.length} untrusted` : ""}`]
        : []),
      ...flowRt.summary().map((l) => `  ${l}`),
      ...(firedLines.length > 0 ? ["  recent: ", ...firedLines] : []),
      ...summarize(evidence).map((l) => `  ${l}`),
      `  ${state.pending.length} pending proposal(s) — /reflex review`,
    ];
    notify(ctx, lines.join("\n"), "info");
  };

  type Subcommand = {
    match(cmd: string): boolean;
    needsSession: boolean;
    run(ctx: PiExtensionCommandContext, cmd: string): void | Promise<void>;
  };

  const STATUS: Subcommand = { match: () => true, needsSession: true, run: runStatus };
  const SUBCOMMANDS: readonly Subcommand[] = [
    { match: (cmd) => cmd === "help" || cmd === "?", needsSession: false, run: runHelp },
    { match: (cmd) => cmd === "pause", needsSession: false, run: runPause },
    { match: (cmd) => cmd === "resume", needsSession: false, run: runResume },
    { match: (cmd) => cmd === "trust", needsSession: false, run: runTrust },
    { match: (cmd) => cmd === "check" || cmd.startsWith("check "), needsSession: false, run: runCheck },
    { match: (cmd) => cmd === "distill" || cmd === "distill harness", needsSession: true, run: runDistill },
    { match: (cmd) => cmd === "global", needsSession: true, run: runGlobal },
    { match: (cmd) => cmd === "learn", needsSession: true, run: runLearn },
    { match: (cmd) => cmd === "review", needsSession: true, run: runReview },
    { match: (cmd) => cmd === "report", needsSession: true, run: runReport },
  ];

  pi.registerCommand("reflex", {
    description:
      "reflex status | report | check [flow] | learn | review | distill [harness] | global | trust | pause | resume | help",
    handler: async (args, ctx) => {
      try {
        state.flowUi = ctx;
        const cmd = (args ?? "").trim();
        const sub = SUBCOMMANDS.find((s) => s.match(cmd)) ?? STATUS;
        if (sub.needsSession) {
          if (!sessionReady(state) || !state.project || !state.log) {
            notify(ctx, "reflex: no session yet", "warning");
            return;
          }
        }
        await sub.run(ctx, cmd);
      } catch (e) {
        notify(ctx, `reflex: ${e instanceof Error ? e.message : String(e)}`, "error");
      }
    },
  });

  options.observe?.(state, flowRt);
}

export function createPiReflexExtension(options: PiReflexExtensionOptions = {}): (pi: PiExtensionAPI) => void {
  return (pi) => bindPiReflex(pi, options);
}

export const createReflexPiExtension = createPiReflexExtension;

export default createPiReflexExtension();
