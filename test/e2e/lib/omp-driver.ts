import { EventEmitter } from "node:events";
import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { createReflexExtension } from "../../../src/omp/index.ts";
import type { FlowRuntime } from "../../../src/runtime/index.ts";
import type { SessionState } from "../../../src/omp/state.ts";
import type { FlowSnapshot } from "../../../src/types.ts";

export type OmpBranchEntry = {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  customType?: string;
  data?: unknown;
  message?: SessionEntry["message"];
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
  | { additionalContext: string }
  | { handled: true }
  | { text: string; images?: unknown[] }
  | { continue: true; additionalContext: string }
  | { decision: "block"; reason: string }
  | { message: { customType: string; content: string; display?: boolean } }
  | undefined;

export interface OmpDriverOptions {
  cwd: string;
  home?: string;
  sessionId?: string;
  hasUI?: boolean;
  confirm?: (title: string, message: string) => boolean | Promise<boolean>;
  select?: (title: string, options: string[]) => string | undefined | Promise<string | undefined>;
  agent?: OmpAgentInfo;
  branch?: OmpBranchEntry[];
  exec?: (cmd: string, args: string[], opts?: { cwd?: string; timeout?: number }) => { code: number; stdout: string; stderr: string };
  now?: () => number;
  runId?: () => string;
  newWriterId?: () => string;
}

type StoredHandler = (event: unknown, ctx: unknown) => unknown;
type CommandDef = { description: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void };

export class OmpDriver {
  readonly messages: { message: { customType: string; content: string; display?: boolean }; options?: { deliverAs?: string } }[] = [];
  readonly userMessages: { content: string; options?: { deliverAs?: "steer" | "followUp" } }[] = [];
  readonly notifies: { message: string; level?: string }[] = [];

  private readonly handlers = new Map<string, StoredHandler[]>();
  private readonly bus = new EventEmitter();
  private readonly journal = new Map<string, OmpBranchEntry>();
  private commandDef: CommandDef | undefined;
  private sessionId: string;
  private serial = 0;
  private callSerial = 0;
  private aborts = 0;
  private branch: OmpBranchEntry[] = [];
  private observedState: SessionState | undefined;
  private observedFlows: FlowRuntime | undefined;
  readonly ctx: ExtensionCommandContext;

  constructor(private readonly opts: OmpDriverOptions) {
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
      abort: () => { this.aborts++; },
      mode: "tui",
      cwd: opts.cwd,
      agent: opts.agent ?? { kind: "main", id: "main", name: "main", depth: 0 },
      setTimeout: () => 0,
      clearTimer: () => {},
      waitForIdle: async () => {},
      sessionManager: {
        getSessionId: () => this.sessionId,
        getBranch: () => structuredClone(this.branch) as unknown as SessionEntry[],
      },
    };

    const api: ExtensionAPI = {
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
      on: ((event: string, handler: StoredHandler) => {
        this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
      }) as ExtensionAPI["on"],
      registerCommand: (_name, def) => {
        this.commandDef = def;
      },
      setLabel: () => {},
      exec: async (cmd, args, execOpts) => (opts.exec ? opts.exec(cmd, args, execOpts) : { code: 1, stdout: "", stderr: "" }),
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

    const ext = createReflexExtension({
      now: opts.now,
      runId: opts.runId,
      newWriterId: opts.newWriterId,
      observe: (state, flows) => {
        this.observedState = state;
        this.observedFlows = flows;
      },
    });
    ext(api);

    this.appendBranchEntry = append;
    this.replaceBranch = useBranch;
  }

  private readonly appendBranchEntry: (entry: OmpBranchEntry) => OmpBranchEntry;
  private readonly replaceBranch: (entries: OmpBranchEntry[]) => void;

  private async runWithEnv<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.opts.home) return fn();
    const prevReflexHome = process.env.REFLEX_HOME;
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevPaused = process.env.REFLEX_PAUSED;
    process.env.REFLEX_HOME = this.opts.home;
    process.env.HOME = this.opts.home;
    process.env.USERPROFILE = this.opts.home;
    delete process.env.REFLEX_PAUSED;
    try {
      return await fn();
    } finally {
      if (prevReflexHome === undefined) delete process.env.REFLEX_HOME;
      else process.env.REFLEX_HOME = prevReflexHome;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevPaused === undefined) delete process.env.REFLEX_PAUSED;
      else process.env.REFLEX_PAUSED = prevPaused;
    }
  }

  async emit(event: string, ev: unknown): Promise<OmpEmitResult> {
    return this.runWithEnv(async () => {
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

  async start(): Promise<void> {
    await this.emit("session_start", {});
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

  async messageEnd(message: { role: string; customType?: string; content?: unknown; details?: unknown }): Promise<void> {
    await this.emit("message_end", { message });
  }

  async stop(text = "Done."): Promise<OmpEmitResult> {
    return this.emit("session_stop", { text });
  }

  async command(args: string): Promise<void> {
    if (!this.commandDef) throw new Error("/reflex command not registered");
    await this.runWithEnv(async () => {
      await this.commandDef!.handler(args, this.ctx);
    });
  }

  entries(): OmpBranchEntry[] {
    return structuredClone(this.branch);
  }

  flowSnapshots(): FlowSnapshot[] {
    return this.observedFlows?.snapshot() ?? [];
  }

  flowSummary(): string[] {
    return this.observedFlows?.summary() ?? [];
  }

  isPaused(): boolean {
    return this.observedState?.paused ?? false;
  }

  lastNotify(): string | undefined {
    return this.notifies.at(-1)?.message;
  }
}

export async function startOmpDriver(opts: OmpDriverOptions): Promise<OmpDriver> {
  const driver = new OmpDriver(opts);
  await driver.start();
  return driver;
}
