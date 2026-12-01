// Minimal ambient typing for the slice of the OMP extension API Reflex uses.
// OMP's loader resolves "@oh-my-pi/pi-coding-agent" in-process at runtime; the real
// package is not a dependency here (it pulls native ML deps). Return types below are
// narrowed to the results this extension actually returns, verified against the
// supported host docs (omp://extensions.md, 18.x). Keep this file in sync with the
// handlers in src/omp/index.ts.
declare module "@oh-my-pi/pi-coding-agent" {
  export interface ExtensionUIContext {
    notify(message: string, level?: "info" | "warning" | "error"): void;
    confirm(title: string, message: string): Promise<boolean>;
    select(title: string, options: string[]): Promise<string | undefined>;
  }

  export interface ExtensionContext {
    ui: ExtensionUIContext;
    hasUI: boolean;
    /** false while the host has a prompt in flight (streaming or preparing); optional: older hosts may lack it */
    isIdle?(): boolean;
    /** Cancels an in-flight preparation or turn. Do not await it inside a preparation hook. */
    abort(): void | Promise<void>;
    mode: "tui" | "rpc" | "json" | "print";
    cwd: string;
    agent: { kind: "main" | "sub"; id: string; name: string; depth: number; parentId?: string };
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimer(handle: unknown): void;
    sessionManager: SessionManager;
  }

  /** Supported 18.x host source: packages/ai/src/types.ts and catalog/src/types.ts.
   * Optional for older hosts; absent usage/identity means unmeasured, not zero.
   * cost is catalog-priced in the supported host, so Reflex tags it as estimate. */
  export interface HostMessage {
    role: string;
    content?: string | Array<{ type: string; [key: string]: unknown }>;
    responseId?: string;
    provider?: string;
    model?: string;
    stopReason?: string;
    timestamp?: number;
    usage?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      totalTokens?: number;
      cost?: { total?: number };
    };
  }

  /** 18.x shared-events.ts; payload fields remain optional for older hosts. */
  export interface TurnEndEvent {
    message?: HostMessage;
  }

  /** Persisted session entry as getBranch() returns it (omp://session.md entry taxonomy). */
  export interface SessionEntry {
    type: string;
    /** Stable persisted identity (session-manager.ts appendMessage). */
    id?: string;
    /** present on custom rows (pi.appendEntry / pi.sendMessage) */
    customType?: string;
    /** extension state for rows written via pi.appendEntry */
    data?: unknown;
    /** assistant message content contains the branch's attempted toolCall blocks */
    message?: HostMessage;
  }

  export interface SessionManager {
    getSessionId(): string;
    /** entries of the current session branch, oldest first */
    getBranch(): SessionEntry[];
  }

  export interface ExtensionCommandContext extends ExtensionContext {
    waitForIdle(): Promise<void>;
  }

  export interface ExecResult {
    code: number;
    stdout: string;
    stderr: string;
    killed?: boolean;
  }

  export interface ToolCallEvent {
    toolName: string;
    toolCallId?: string;
    input: Record<string, unknown>;
  }

  export interface ToolResultEvent {
    toolName: string;
    toolCallId?: string;
    input: Record<string, unknown>;
    isError?: boolean;
    content: Array<{ type: string; text?: string }>;
    details?: Record<string, unknown>;
  }

  /** Finalized lifecycle snapshot; custom async-result messages carry their host envelope unchanged. */
  export interface MessageEndEvent {
    message: { role: string; customType?: string; content?: unknown; details?: unknown; [key: string]: unknown };
  }

  export interface BeforeAgentStartEvent {
    prompt: string;
    systemPrompt: string[];
  }

  /** Submission-ingress event; a handler may rewrite the text or stop dispatch entirely. */
  export interface InputEvent {
    text: string;
    images?: unknown[];
    source: string;
  }

  export interface SessionStopEvent {
    /** final assistant text for the turn, when available */
    text?: string;
  }

  /** Result unions the host documents for these events (subset this extension returns). */
  export type InputResult = { handled: true } | { text: string; images?: unknown[] } | void;
  export type ToolCallResult = { block: true; reason: string } | { additionalContext: string; input?: Record<string, unknown> } | { input: Record<string, unknown> } | void;
  export type ToolResultResult = { additionalContext: string } | void;
  export type SessionStopResult =
    | { decision: "block"; reason: string }
    | { continue: true; additionalContext: string }
    | void;
  /** Host contract (types.ts BeforeAgentStartEventResult): the returned message is
    * appended once after the original batch, so the model sees it in the live turn. */
  export type BeforeAgentStartResult = { message: { customType: string; content: string; display?: boolean } } | void;

  export interface ExtensionAPI {
    events: {
      on(topic: string, handler: (payload: unknown) => void): () => void;
      emit(topic: string, payload: unknown): void;
    };
    on(event: "session_start", handler: (event: Record<string, unknown>, ctx: ExtensionContext) => void | Promise<void>): void;
    on(event: "session_switch", handler: (event: Record<string, unknown>, ctx: ExtensionContext) => void | Promise<void>): void;
    on(event: "session_branch", handler: (event: Record<string, unknown>, ctx: ExtensionContext) => void | Promise<void>): void;
    on(event: "session_tree", handler: (event: Record<string, unknown>, ctx: ExtensionContext) => void | Promise<void>): void;
    on(event: "session_before_compact" | "session_compact", handler: (event: Record<string, unknown>, ctx: ExtensionContext) => void): void;
    on(event: "session_shutdown", handler: (event: Record<string, unknown>, ctx: ExtensionContext) => void | Promise<void>): void;
    on(event: "before_agent_start", handler: (event: BeforeAgentStartEvent, ctx: ExtensionContext) => BeforeAgentStartResult | Promise<BeforeAgentStartResult>): void;
    on(event: "message_start", handler: (event: { message: { role: string; customType?: string; content?: unknown } }, ctx: ExtensionContext) => void): void;
    on(event: "input", handler: (event: InputEvent, ctx: ExtensionContext) => InputResult | Promise<InputResult>): void;
    on(event: "message_end", handler: (event: MessageEndEvent, ctx: ExtensionContext) => void): void;
    on(event: "tool_call", handler: (event: ToolCallEvent, ctx: ExtensionContext) => ToolCallResult | Promise<ToolCallResult>): void;
    on(event: "tool_result", handler: (event: ToolResultEvent, ctx: ExtensionContext) => ToolResultResult | Promise<ToolResultResult>): void;
    on(event: "turn_start", handler: (event: Record<string, unknown>, ctx: ExtensionContext) => void): void;
    on(event: "turn_end", handler: (event: TurnEndEvent, ctx: ExtensionContext) => void): void;
    on(event: "session_stop", handler: (event: SessionStopEvent, ctx: ExtensionContext) => SessionStopResult | Promise<SessionStopResult>): void;
    registerCommand(
      name: string,
      def: { description: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void },
    ): void;
    setLabel(label: string): void;
    exec(cmd: string, args: string[], opts?: { timeout?: number; cwd?: string; signal?: AbortSignal }): Promise<ExecResult>;
    /** persist extension state into the current session branch; rows reappear via ctx.sessionManager.getBranch() */
    appendEntry<T>(customType: string, data?: T): void;
    /** Append passive flow context without manufacturing a tool result or starting another turn. */
    sendMessage(message: { customType: string; content: string; display?: boolean }, options?: { deliverAs?: "nextTurn" }): void;
    /** submit text as a user prompt (no slash-command expansion); idle → starts a turn, streaming → queues a steer */
    sendUserMessage(content: string, options?: { deliverAs?: "steer" | "followUp" }): void;
  }
}
