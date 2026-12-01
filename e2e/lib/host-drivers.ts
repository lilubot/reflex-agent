import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runBunScript, runNodeBundle, type RunProcessOptions } from "./process.ts";
import { SANDBOX_ENV_KEYS } from "./sandbox.ts";
import type { E2ESandboxInterface, ProcessResult } from "./types.ts";

const DEFAULT_REPO_ROOT = resolve(import.meta.dir, "..", "..");

export interface DriverEnvOptions {
  home?: string;
  osHome?: string;
  sandbox?: E2ESandboxInterface;
  env?: Record<string, string | undefined>;
}

function enterDriverEnv(opts: DriverEnvOptions): Map<string, string | undefined> | undefined {
  if (!opts.sandbox && opts.home === undefined && opts.osHome === undefined && !opts.env) {
    return undefined;
  }
  const keys = new Set<string>([...SANDBOX_ENV_KEYS, ...Object.keys(opts.env ?? {})]);
  const saved = new Map<string, string | undefined>();
  for (const key of keys) {
    saved.set(key, process.env[key]);
  }
  if (opts.sandbox) {
    const sbEnv = opts.sandbox.env(opts.env);
    for (const key of keys) {
      const val = sbEnv[key];
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  } else if (opts.home !== undefined || opts.osHome !== undefined) {
    if (opts.home !== undefined) process.env.REFLEX_HOME = opts.home;
    const osHomeTarget = opts.osHome ?? opts.home;
    if (osHomeTarget !== undefined) {
      process.env.HOME = osHomeTarget;
      process.env.USERPROFILE = osHomeTarget;
    }
    delete process.env.REFLEX_PAUSED;
    delete process.env.REFLEX_HOST_VERSION;
    delete process.env.REFLEX_KIND;
    delete process.env.REFLEX_MODEL;
    delete process.env.REFLEX_ENV;
    if (opts.osHome !== undefined) {
      process.env.CLAUDE_CONFIG_DIR = join(opts.osHome, ".claude");
      process.env.OMP_AGENT_DIR = join(opts.osHome, ".omp", "agent");
      process.env.PI_CODING_AGENT_DIR = join(opts.osHome, ".pi", "agent");
      process.env.CODEX_HOME = join(opts.osHome, ".codex");
    } else {
      delete process.env.CLAUDE_CONFIG_DIR;
      delete process.env.OMP_AGENT_DIR;
      delete process.env.PI_CODING_AGENT_DIR;
      delete process.env.CODEX_HOME;
    }
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  } else if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  return saved;
}

function exitDriverEnv(saved: Map<string, string | undefined> | undefined): void {
  if (!saved) return;
  for (const [key, prev] of saved) {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

export async function runWithDriverEnv<T>(opts: DriverEnvOptions, fn: () => Promise<T> | T): Promise<T> {
  const saved = enterDriverEnv(opts);
  try {
    return await fn();
  } finally {
    exitDriverEnv(saved);
  }
}

function runWithDriverEnvSync<T>(opts: DriverEnvOptions, fn: () => T): T {
  const saved = enterDriverEnv(opts);
  try {
    return fn();
  } finally {
    exitDriverEnv(saved);
  }
}

export async function loadExtensionBundle(
  repoRoot: string,
  distRelPath: string,
): Promise<Record<string, unknown>> {
  const absPath = resolve(repoRoot, distRelPath);
  if (!existsSync(absPath)) {
    throw new Error(`Built extension bundle not found: ${absPath} (run "pnpm build" first)`);
  }
  const mod = (await import(pathToFileURL(absPath).href)) as Record<string, unknown>;
  return mod;
}

// ---------------------------------------------------------------------------
// Structural OMP Extension Driver (`dist/reflex.js`)
// ---------------------------------------------------------------------------

export type OmpBranchEntry = {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  customType?: string;
  data?: unknown;
  message?: {
    role: string;
    customType?: string;
    content?: unknown;
    details?: unknown;
  };
  summary?: string;
  firstKeptEntryId?: string;
  tokensBefore?: number;
  task?: string;
};

export type OmpAgentInfo = {
  kind: "main" | "sub";
  id: string;
  name: string;
  depth: number;
  parentId?: string;
};

export type OmpEmitResult =
  | { block: true; reason: string }
  | { additionalContext: string; input?: Record<string, unknown> }
  | { input: Record<string, unknown> }
  | { handled: true }
  | { text: string; images?: unknown[] }
  | { continue: true; additionalContext: string }
  | { decision: "block"; reason: string }
  | { message: { customType: string; content: string; display?: boolean } }
  | undefined;

export interface OmpDriverOptions {
  cwd: string;
  home?: string;
  osHome?: string;
  sandbox?: E2ESandboxInterface;
  repoRoot?: string;
  distRelPath?: string;
  sessionId?: string;
  hasUI?: boolean;
  confirm?: (title: string, message: string) => boolean | Promise<boolean>;
  select?: (title: string, options: string[]) => string | undefined | Promise<string | undefined>;
  agent?: OmpAgentInfo;
  branch?: OmpBranchEntry[];
  exec?: (
    cmd: string,
    args: string[],
    opts?: { cwd?: string; timeout?: number },
  ) => { code: number; stdout: string; stderr: string } | Promise<{ code: number; stdout: string; stderr: string }>;
  now?: () => number;
  runId?: () => string;
  newWriterId?: () => string;
  judge?: unknown;
  providers?: unknown[];
  env?: Record<string, string | undefined>;
  useDefaultExport?: boolean;
}

interface OmpStructuralAPI {
  events: {
    on: (topic: string, handler: (...args: unknown[]) => void) => () => void;
    emit: (topic: string, payload?: unknown) => void;
  };
  on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => void;
  registerCommand: (
    name: string,
    def: { description: string; handler: (args: string, ctx: OmpStructuralContext) => Promise<void> | void },
  ) => void;
  setLabel: (...args: unknown[]) => void;
  exec: (
    cmd: string,
    args: string[],
    opts?: { cwd?: string; timeout?: number },
  ) => Promise<{ code: number; stdout: string; stderr: string; killed?: boolean }>;
  sendMessage: (
    message: { customType: string; content: string; display?: boolean },
    options?: { deliverAs?: string },
  ) => void;
  sendUserMessage: (content: string, options?: { deliverAs?: "steer" | "followUp" }) => void;
  appendEntry: (customType: string, data?: unknown) => void;
}

interface OmpStructuralContext {
  ui: {
    notify: (message: string, level?: string) => void;
    confirm: (title: string, message: string) => Promise<boolean>;
    select: (title: string, options: string[]) => Promise<string | undefined>;
  };
  hasUI: boolean;
  isIdle: () => boolean;
  abort: () => void | Promise<void>;
  mode: "tui" | "rpc" | "json" | "print";
  cwd: string;
  agent: OmpAgentInfo;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  waitForIdle: () => Promise<void>;
  sessionManager: {
    getSessionId: () => string;
    getBranch: () => OmpBranchEntry[];
  };
}

type StoredHandler = (event: unknown, ctx: unknown) => unknown;
type CommandDef = {
  description: string;
  handler: (args: string, ctx: OmpStructuralContext) => Promise<void> | void;
};

export class OmpBundleDriver {
  readonly messages: {
    message: { customType: string; content: string; display?: boolean };
    options?: { deliverAs?: string };
  }[] = [];
  readonly userMessages: { content: string; options?: { deliverAs?: "steer" | "followUp" } }[] = [];
  readonly notifies: { message: string; level?: string }[] = [];
  readonly labelCalls: unknown[][] = [];
  readonly execCalls: { cmd: string; args: string[]; opts?: { cwd?: string; timeout?: number } }[] = [];
  aborts = 0;

  private readonly handlers = new Map<string, StoredHandler[]>();
  private readonly bus = new EventEmitter();
  private readonly journal = new Map<string, OmpBranchEntry>();
  private commandDef: CommandDef | undefined;
  private sessionId: string;
  private serial = 0;
  private callSerial = 0;
  private branch: OmpBranchEntry[] = [];
  readonly ctx: OmpStructuralContext;

  private constructor(
    private readonly opts: OmpDriverOptions,
    bundle: Record<string, unknown>,
  ) {
    this.sessionId = opts.sessionId ?? "omp-e2e-session";

    const admit = (entries: OmpBranchEntry[]): OmpBranchEntry[] =>
      entries.map((entry, index, all) => {
        let id = entry.id;
        if (id === undefined) {
          do {
            id = `${this.sessionId}-entry-${++this.serial}`;
          } while (this.journal.has(id));
        }
        const prevId = index > 0 ? all[index - 1]?.id ?? null : null;
        const row: OmpBranchEntry = structuredClone({
          ...entry,
          id,
          parentId: entry.parentId === undefined ? prevId : entry.parentId,
        });
        all[index] = row;
        this.journal.set(id, row);
        return row;
      });

    const useBranch = (entries: OmpBranchEntry[]): void => {
      this.branch = admit([...entries]);
    };

    const append = (entry: OmpBranchEntry): OmpBranchEntry => {
      const prevId = this.branch.at(-1)?.id ?? null;
      const [row] = admit([{ ...entry, parentId: prevId }]);
      if (row) this.branch.push(row);
      return structuredClone(row!);
    };

    useBranch(opts.branch ?? []);

    this.ctx = {
      ui: {
        notify: (message, level) => {
          this.notifies.push({ message, level });
        },
        confirm: async (title, message) => (opts.confirm ? await opts.confirm(title, message) : false),
        select: async (title, options) => (opts.select ? await opts.select(title, options) : undefined),
      },
      hasUI: opts.hasUI ?? true,
      isIdle: () => true,
      abort: () => {
        this.aborts++;
      },
      mode: "tui",
      cwd: opts.cwd,
      agent: opts.agent ?? { kind: "main", id: "main", name: "main", depth: 0 },
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimer: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
      waitForIdle: async () => {},
      sessionManager: {
        getSessionId: () => this.sessionId,
        getBranch: () => structuredClone(this.branch),
      },
    };

    const api: OmpStructuralAPI = {
      events: {
        on: (topic, handler) => {
          this.bus.on(topic, handler);
          return () => {
            this.bus.off(topic, handler);
          };
        },
        emit: (topic, payload) => {
          this.bus.emit(topic, payload);
        },
      },
      on: (event, handler) => {
        this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
      },
      registerCommand: (name, def) => {
        if (name === "reflex") this.commandDef = def;
      },
      setLabel: (...args) => {
        this.labelCalls.push(args);
      },
      exec: async (cmd, args, execOpts) => {
        this.execCalls.push({ cmd, args, opts: execOpts });
        return opts.exec ? await opts.exec(cmd, args, execOpts) : { code: 1, stdout: "", stderr: "" };
      },
      sendMessage: (message, options) => {
        this.messages.push({ message, options });
      },
      sendUserMessage: (content, options) => {
        this.userMessages.push({ content, options });
      },
      appendEntry: (customType, data) => {
        append({ type: "custom", customType, data });
      },
    };

    const hasCustomOptions =
      opts.now !== undefined ||
      opts.runId !== undefined ||
      opts.newWriterId !== undefined ||
      opts.judge !== undefined ||
      opts.providers !== undefined;

    runWithDriverEnvSync(opts, () => {
      if (!opts.useDefaultExport && hasCustomOptions && typeof bundle.createReflexExtension === "function") {
        const factory = bundle.createReflexExtension as (extOpts?: Record<string, unknown>) => (p: OmpStructuralAPI) => void;
        const ext = factory({
          ...(opts.now !== undefined ? { now: opts.now } : {}),
          ...(opts.runId !== undefined ? { runId: opts.runId } : {}),
          ...(opts.newWriterId !== undefined ? { newWriterId: opts.newWriterId } : {}),
          ...(opts.judge !== undefined ? { judge: opts.judge } : {}),
          ...(opts.providers !== undefined ? { providers: opts.providers } : {}),
        });
        ext(api);
      } else if (typeof bundle.default === "function") {
        (bundle.default as (p: OmpStructuralAPI) => void)(api);
      } else {
        throw new Error("OMP bundle does not export default or createReflexExtension function");
      }
    });

    this.appendBranchEntry = append;
    this.replaceBranch = useBranch;
  }

  static async create(opts: OmpDriverOptions): Promise<OmpBundleDriver> {
    return runWithDriverEnv(opts, async () => {
      const repoRoot = opts.repoRoot ?? opts.sandbox?.repoRoot ?? DEFAULT_REPO_ROOT;
      const distRelPath = opts.distRelPath ?? "dist/reflex.js";
      const bundle = await loadExtensionBundle(repoRoot, distRelPath);
      return new OmpBundleDriver(opts, bundle);
    });
  }

  private readonly appendBranchEntry: (entry: OmpBranchEntry) => OmpBranchEntry;
  private readonly replaceBranch: (entries: OmpBranchEntry[]) => void;

  registeredEvents(): string[] {
    return [...this.handlers.keys()];
  }

  emitBus(topic: string, payload?: unknown): void {
    this.bus.emit(topic, payload);
  }

  async emit(event: string, ev: unknown = {}): Promise<OmpEmitResult> {
    return runWithDriverEnv(this.opts, async () => {
      let result: unknown;
      const startingAborts = this.aborts;
      for (const h of this.handlers.get(event) ?? []) {
        const reply = await h(ev, this.ctx);
        if (reply !== undefined) result = reply;
      }
      const out = result as OmpEmitResult;
      if (event === "before_agent_start" && this.aborts !== startingAborts) return undefined;
      if (event === "before_agent_start" && out && typeof out === "object" && "message" in out) {
        for (const h of this.handlers.get("message_start") ?? []) {
          await h({ message: { role: "custom", ...out.message } }, this.ctx);
        }
      }
      return out;
    });
  }

  async start(extra: Record<string, unknown> = {}): Promise<void> {
    await this.emit("session_start", extra);
  }

  async switchSession(nextSessionId?: string): Promise<void> {
    if (nextSessionId) this.sessionId = nextSessionId;
    await this.emit("session_switch", {});
  }

  async branchSession(entries: OmpBranchEntry[]): Promise<void> {
    this.replaceBranch(entries);
    await this.emit("session_branch", { reason: "branch" });
  }

  async shutdown(): Promise<void> {
    await this.emit("session_shutdown", {});
  }

  async input(text: string, source = "tui"): Promise<OmpEmitResult> {
    return this.emit("input", { text, source });
  }

  async prompt(prompt: string, systemPrompt: string[] = ["system"]): Promise<OmpEmitResult> {
    return this.emit("before_agent_start", { prompt, systemPrompt });
  }

  async toolCall(
    toolName: string,
    input: Record<string, unknown>,
    toolCallId = `call-${++this.callSerial}`,
  ): Promise<{ result: OmpEmitResult; callId: string }> {
    this.appendBranchEntry({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: input }],
      },
    });
    const result = await this.emit("tool_call", { toolName, toolCallId, input });
    return { result, callId: toolCallId };
  }

  async toolResult(
    toolName: string,
    input: Record<string, unknown>,
    contentText: string,
    opts: { toolCallId?: string; isError?: boolean; details?: Record<string, unknown> } = {},
  ): Promise<OmpEmitResult> {
    return this.emit("tool_result", {
      toolName,
      toolCallId: opts.toolCallId,
      input,
      isError: opts.isError ?? false,
      content: [{ type: "text", text: contentText }],
      details: opts.details,
    });
  }

  async turnStart(): Promise<void> {
    await this.emit("turn_start", {});
  }

  async turnEnd(): Promise<void> {
    await this.emit("turn_end", {});
  }

  async messageEnd(message: {
    role: string;
    customType?: string;
    content?: unknown;
    details?: unknown;
  }): Promise<void> {
    await this.emit("message_end", { message });
  }

  async stop(text = "Done."): Promise<OmpEmitResult> {
    return this.emit("session_stop", { text });
  }

  async command(args: string): Promise<void> {
    if (!this.commandDef) throw new Error("/reflex command not registered");
    await runWithDriverEnv(this.opts, async () => {
      await this.commandDef!.handler(args, this.ctx);
    });
  }

  entries(): OmpBranchEntry[] {
    return structuredClone(this.branch);
  }

  lastNotify(): string | undefined {
    return this.notifies.at(-1)?.message;
  }
}

export async function startOmpDriver(opts: OmpDriverOptions): Promise<OmpBundleDriver> {
  const driver = await OmpBundleDriver.create(opts);
  await driver.start();
  return driver;
}

// ---------------------------------------------------------------------------
// Vanilla Pi Extension Driver (`dist/reflex-pi.js`)
// ---------------------------------------------------------------------------

export interface PiDriverOptions {
  cwd: string;
  home?: string;
  osHome?: string;
  sandbox?: E2ESandboxInterface;
  repoRoot?: string;
  distRelPath?: string;
  sessionId?: string;
  hasUI?: boolean;
  withAgent?: boolean;
  providers?: unknown[];
  env?: Record<string, string | undefined>;
}

export class PiBundleDriver {
  readonly messages: unknown[] = [];
  readonly notifies: { message: string; level?: string }[] = [];
  readonly labelCalls: unknown[][] = [];
  private readonly handlers = new Map<string, StoredHandler[]>();
  private commandDef: { description: string; handler: (args: string, ctx: unknown) => Promise<void> | void } | undefined;
  private readonly ctx: Record<string, unknown>;
  private readonly branch: OmpBranchEntry[] = [];

  private constructor(
    private readonly opts: PiDriverOptions,
    bundle: Record<string, unknown>,
  ) {
    const sessionId = opts.sessionId ?? "pi-e2e-session";
    this.ctx = {
      ui: {
        notify: (message: string, level?: string) => {
          this.notifies.push({ message, level });
        },
        confirm: async () => false,
        select: async () => undefined,
      },
      hasUI: opts.hasUI ?? true,
      cwd: opts.cwd,
      ...(opts.withAgent ? { agent: { kind: "main", id: "main", name: "main", depth: 0 } } : {}),
      sessionManager: {
        getSessionId: () => sessionId,
        getBranch: () => structuredClone(this.branch),
      },
    };

    const api = {
      on: (event: string, handler: StoredHandler) => {
        this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
      },
      registerCommand: (
        name: string,
        def: { description: string; handler: (args: string, ctx: unknown) => Promise<void> | void },
      ) => {
        if (name === "reflex") this.commandDef = def;
      },
      // Stock Pi 1.7.0 setLabel is 2-arity: (entryId, label)
      setLabel: (entryId: string, label: string) => {
        this.labelCalls.push([entryId, label]);
      },
      sendMessage: (msg: unknown) => {
        this.messages.push(msg);
      },
      appendEntry: (customType: string, data?: unknown) => {
        this.branch.push({ type: "custom", customType, data });
      },
    };

    runWithDriverEnvSync(opts, () => {
      if (opts.providers !== undefined && typeof bundle.createReflexPiExtension === "function") {
        const factory = bundle.createReflexPiExtension as (extOpts?: Record<string, unknown>) => (p: typeof api) => void;
        factory({ providers: opts.providers })(api);
        return;
      }
      const entry = typeof bundle.default === "function" ? bundle.default : bundle.createReflexPiExtension;
      if (typeof entry !== "function") {
        throw new Error("Pi bundle does not export default or createReflexPiExtension function");
      }
      (entry as (p: typeof api) => void)(api);
    });
  }

  static async create(opts: PiDriverOptions): Promise<PiBundleDriver> {
    return runWithDriverEnv(opts, async () => {
      const repoRoot = opts.repoRoot ?? opts.sandbox?.repoRoot ?? DEFAULT_REPO_ROOT;
      const distRelPath = opts.distRelPath ?? "dist/reflex-pi.js";
      const bundle = await loadExtensionBundle(repoRoot, distRelPath);
      return new PiBundleDriver(opts, bundle);
    });
  }

  registeredEvents(): string[] {
    return [...this.handlers.keys()];
  }

  async emit(event: string, ev: unknown = {}): Promise<unknown> {
    return runWithDriverEnv(this.opts, async () => {
      let result: unknown;
      for (const h of this.handlers.get(event) ?? []) {
        const reply = await h(ev, this.ctx);
        if (reply !== undefined) result = reply;
      }
      return result;
    });
  }

  async command(args: string): Promise<void> {
    if (!this.commandDef) throw new Error("/reflex command not registered on Pi driver");
    await runWithDriverEnv(this.opts, async () => {
      await this.commandDef!.handler(args, this.ctx);
    });
  }
}

export async function startPiDriver(opts: PiDriverOptions): Promise<PiBundleDriver> {
  const driver = await PiBundleDriver.create(opts);
  await driver.emit("session_start", {});
  return driver;
}

// ---------------------------------------------------------------------------
// Claude Code Subprocess Driver (`dist/reflex-cc.js`)
// ---------------------------------------------------------------------------

export type CCHookEvent =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "PostToolBatch"
  | "Stop"
  | "SessionEnd";

export interface CCHookOutput {
  hookSpecificOutput?: Record<string, unknown>;
  decision?: string;
  reason?: string;
  systemMessage?: string;
  [key: string]: unknown;
}

export interface CCCliResult extends ProcessResult {
  json?: CCHookOutput;
}

export interface CCDriverOptions {
  sandbox: E2ESandboxInterface;
  cwd?: string;
  sessionId?: string;
  transcriptPath?: string;
  distRelPath?: string;
  timeoutMs?: number;
}

export class CCCliDriver {
  readonly sandbox: E2ESandboxInterface;
  readonly cwd: string;
  readonly sessionId: string;
  readonly transcriptPath: string;
  readonly distRelPath: string;
  readonly timeoutMs: number;
  private callSerial = 0;

  constructor(opts: CCDriverOptions) {
    this.sandbox = opts.sandbox;
    this.cwd = opts.cwd ?? opts.sandbox.repo;
    this.sessionId = opts.sessionId ?? "cc-e2e-session";
    this.transcriptPath = opts.transcriptPath ?? resolve(opts.sandbox.home, "transcript-absent.jsonl");
    this.distRelPath = opts.distRelPath ?? "dist/reflex-cc.js";
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async exec(
    args: readonly string[],
    stdin?: string,
    extraEnv: Record<string, string | undefined> = {},
  ): Promise<CCCliResult> {
    const res = await runNodeBundle(this.sandbox.repoRoot, this.distRelPath, args, {
      cwd: this.cwd,
      env: this.sandbox.env(extraEnv),
      stdin,
      timeoutMs: this.timeoutMs,
    });
    let json: CCHookOutput | undefined;
    if (res.stdout.trim().startsWith("{")) {
      try {
        json = JSON.parse(res.stdout) as CCHookOutput;
      } catch {
        // non-JSON output
      }
    }
    return { ...res, json };
  }

  async hook(
    event: CCHookEvent,
    extra: Record<string, unknown> = {},
    extraEnv: Record<string, string | undefined> = {},
  ): Promise<CCCliResult> {
    const payload = JSON.stringify({
      session_id: this.sessionId,
      cwd: this.cwd,
      hook_event_name: event,
      transcript_path: this.transcriptPath,
      ...extra,
    });
    return this.exec(["hook", event], payload, extraEnv);
  }

  async sessionStart(
    opts: { source?: string; agentId?: string; transcriptPath?: string } = {},
    extraEnv: Record<string, string | undefined> = {},
  ): Promise<CCCliResult> {
    return this.hook(
      "SessionStart",
      {
        ...(opts.source ? { source: opts.source } : {}),
        ...(opts.agentId ? { agent_id: opts.agentId } : {}),
        ...(opts.transcriptPath ? { transcript_path: opts.transcriptPath } : {}),
      },
      extraEnv,
    );
  }

  async prompt(
    promptText: string,
    opts: { agentId?: string } = {},
    extraEnv: Record<string, string | undefined> = {},
  ): Promise<CCCliResult> {
    return this.hook(
      "UserPromptSubmit",
      {
        prompt: promptText,
        ...(opts.agentId ? { agent_id: opts.agentId } : {}),
      },
      extraEnv,
    );
  }

  async preToolUse(
    toolName: string,
    toolInput: Record<string, unknown>,
    opts: { toolUseId?: string; agentId?: string } = {},
    extraEnv: Record<string, string | undefined> = {},
  ): Promise<CCCliResult & { callId: string }> {
    const callId = opts.toolUseId ?? `cc-call-${++this.callSerial}`;
    const res = await this.hook(
      "PreToolUse",
      {
        tool_name: toolName,
        tool_input: toolInput,
        tool_use_id: callId,
        ...(opts.agentId ? { agent_id: opts.agentId } : {}),
      },
      extraEnv,
    );
    return { ...res, callId };
  }

  async postToolUse(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolResponse: unknown,
    opts: { toolUseId?: string; agentId?: string } = {},
    extraEnv: Record<string, string | undefined> = {},
  ): Promise<CCCliResult> {
    return this.hook(
      "PostToolUse",
      {
        tool_name: toolName,
        tool_input: toolInput,
        tool_response: toolResponse,
        ...(opts.toolUseId ? { tool_use_id: opts.toolUseId } : {}),
        ...(opts.agentId ? { agent_id: opts.agentId } : {}),
      },
      extraEnv,
    );
  }

  async postToolUseFailure(
    toolName: string,
    toolInput: Record<string, unknown>,
    error: string,
    opts: { toolUseId?: string; agentId?: string; isInterrupt?: boolean } = {},
    extraEnv: Record<string, string | undefined> = {},
  ): Promise<CCCliResult> {
    return this.hook(
      "PostToolUseFailure",
      {
        tool_name: toolName,
        tool_input: toolInput,
        error,
        ...(opts.isInterrupt !== undefined ? { is_interrupt: opts.isInterrupt } : {}),
        ...(opts.toolUseId ? { tool_use_id: opts.toolUseId } : {}),
        ...(opts.agentId ? { agent_id: opts.agentId } : {}),
      },
      extraEnv,
    );
  }

  async postToolBatch(
    opts: { agentId?: string; toolCalls?: unknown[] } = {},
    extraEnv: Record<string, string | undefined> = {},
  ): Promise<CCCliResult> {
    return this.hook(
      "PostToolBatch",
      {
        tool_calls: opts.toolCalls ?? [],
        ...(opts.agentId ? { agent_id: opts.agentId } : {}),
      },
      extraEnv,
    );
  }

  async stop(
    lastAssistantMessage = "Done.",
    opts: { stopHookActive?: boolean; agentId?: string } = {},
    extraEnv: Record<string, string | undefined> = {},
  ): Promise<CCCliResult> {
    return this.hook(
      "Stop",
      {
        last_assistant_message: lastAssistantMessage,
        ...(opts.stopHookActive !== undefined ? { stop_hook_active: opts.stopHookActive } : {}),
        ...(opts.agentId ? { agent_id: opts.agentId } : {}),
      },
      extraEnv,
    );
  }

  async sessionEnd(
    opts: { agentId?: string } = {},
    extraEnv: Record<string, string | undefined> = {},
  ): Promise<CCCliResult> {
    return this.hook("SessionEnd", opts.agentId ? { agent_id: opts.agentId } : {}, extraEnv);
  }

  async status(dir = this.cwd, extraEnv: Record<string, string | undefined> = {}): Promise<CCCliResult> {
    return this.exec(["status", dir], undefined, extraEnv);
  }

  async trust(dir = this.cwd, extraEnv: Record<string, string | undefined> = {}): Promise<CCCliResult> {
    return this.exec(["trust", dir], undefined, extraEnv);
  }

  async pause(extraEnv: Record<string, string | undefined> = {}): Promise<CCCliResult> {
    return this.exec(["pause"], undefined, extraEnv);
  }

  async resume(extraEnv: Record<string, string | undefined> = {}): Promise<CCCliResult> {
    return this.exec(["resume"], undefined, extraEnv);
  }

  async settings(scriptPath?: string, extraEnv: Record<string, string | undefined> = {}): Promise<CCCliResult> {
    return this.exec(scriptPath ? ["settings", scriptPath] : ["settings"], undefined, extraEnv);
  }
}

export function createCCDriver(opts: CCDriverOptions): CCCliDriver {
  return new CCCliDriver(opts);
}

export function ccHookSpecific(out: CCHookOutput | undefined): Record<string, unknown> | undefined {
  if (!out || typeof out.hookSpecificOutput !== "object" || out.hookSpecificOutput === null) return undefined;
  return out.hookSpecificOutput;
}

export function ccIsBlocked(out: CCHookOutput | undefined): boolean {
  if (!out) return false;
  if (out.decision === "block") return true;
  return ccHookSpecific(out)?.permissionDecision === "deny";
}

export function ccIsAsk(out: CCHookOutput | undefined): boolean {
  return ccHookSpecific(out)?.permissionDecision === "ask";
}

export function ccBlockReason(out: CCHookOutput | undefined): string | undefined {
  if (!out) return undefined;
  if (typeof out.reason === "string") return out.reason;
  const spec = ccHookSpecific(out);
  return typeof spec?.permissionDecisionReason === "string" ? spec.permissionDecisionReason : undefined;
}

export function ccAdditionalContext(out: CCHookOutput | undefined): string | undefined {
  const spec = ccHookSpecific(out);
  return typeof spec?.additionalContext === "string" ? spec.additionalContext : undefined;
}

// ---------------------------------------------------------------------------
// Codex CLI Subprocess Driver (`dist/reflex-hook.js`) & Unified CLI (`dist/reflex-cli.js`)
// ---------------------------------------------------------------------------

export interface CodexDriverOptions {
  sandbox: E2ESandboxInterface;
  cwd?: string;
  sessionId?: string;
  distRelPath?: string;
  timeoutMs?: number;
}

export class CodexCliDriver {
  readonly sandbox: E2ESandboxInterface;
  readonly cwd: string;
  readonly sessionId: string;
  readonly distRelPath: string;
  readonly timeoutMs: number;

  constructor(opts: CodexDriverOptions) {
    this.sandbox = opts.sandbox;
    this.cwd = opts.cwd ?? opts.sandbox.repo;
    this.sessionId = opts.sessionId ?? "codex-e2e-session";
    this.distRelPath = opts.distRelPath ?? "dist/reflex-hook.js";
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async hook(
    event: string,
    payload: Record<string, unknown> = {},
    extraEnv: Record<string, string | undefined> = {},
  ): Promise<CCCliResult> {
    const body = JSON.stringify({
      session_id: this.sessionId,
      cwd: this.cwd,
      hook_event_name: event,
      ...payload,
    });
    const res = await runNodeBundle(this.sandbox.repoRoot, this.distRelPath, ["hook", event], {
      cwd: this.cwd,
      env: this.sandbox.env(extraEnv),
      stdin: body,
      timeoutMs: this.timeoutMs,
    });
    let json: CCHookOutput | undefined;
    if (res.stdout.trim().startsWith("{")) {
      try {
        json = JSON.parse(res.stdout) as CCHookOutput;
      } catch {
        // non-JSON output
      }
    }
    return { ...res, json };
  }
}

export function createCodexDriver(opts: CodexDriverOptions): CodexCliDriver {
  return new CodexCliDriver(opts);
}

export async function runHookStdin(
  repoRoot: string,
  distRelPath: string,
  event: string,
  payload: unknown,
  opts: Omit<RunProcessOptions, "stdin"> = {},
): Promise<ProcessResult> {
  const stdin = typeof payload === "string" ? payload : JSON.stringify(payload);
  return runNodeBundle(repoRoot, distRelPath, ["hook", event], {
    ...opts,
    stdin,
  });
}

export async function runCli(
  repoRoot: string,
  args: readonly string[],
  opts: RunProcessOptions = {},
): Promise<ProcessResult> {
  return runNodeBundle(repoRoot, "dist/reflex-cli.js", args, opts);
}

// ---------------------------------------------------------------------------
// Script CLI Helpers (`scripts/*.ts`)
// ---------------------------------------------------------------------------

export async function runFlowCheck(
  repoRoot: string,
  args: readonly string[],
  opts: RunProcessOptions = {},
): Promise<ProcessResult> {
  return runBunScript(repoRoot, "scripts/flow-check.ts", args, opts);
}

export async function runCompileSkill(
  repoRoot: string,
  args: readonly string[],
  opts: RunProcessOptions = {},
): Promise<ProcessResult> {
  return runBunScript(repoRoot, "scripts/compile-skill.ts", args, opts);
}

export async function runCcSkillLint(
  repoRoot: string,
  args: readonly string[],
  opts: RunProcessOptions = {},
): Promise<ProcessResult> {
  return runBunScript(repoRoot, "scripts/cc-skill-lint.ts", args, opts);
}

export async function runFlowReplay(
  repoRoot: string,
  args: readonly string[],
  opts: RunProcessOptions = {},
): Promise<ProcessResult> {
  return runBunScript(repoRoot, "scripts/flow-replay.ts", args, opts);
}

export async function runFlowReplayOmp(
  repoRoot: string,
  args: readonly string[],
  opts: RunProcessOptions = {},
): Promise<ProcessResult> {
  return runBunScript(repoRoot, "scripts/flow-replay-omp.ts", args, opts);
}

export async function runFlowTune(
  repoRoot: string,
  args: readonly string[],
  opts: RunProcessOptions = {},
): Promise<ProcessResult> {
  return runBunScript(repoRoot, "scripts/flow-tune.ts", args, opts);
}

export async function runRecursiveTune(
  repoRoot: string,
  args: readonly string[],
  opts: RunProcessOptions = {},
): Promise<ProcessResult> {
  return runBunScript(repoRoot, "scripts/recursive-tune.ts", args, opts);
}
