// Self-contained structural types for stock Vanilla Pi (@earendil-works/pi-coding-agent@1.7.0 / @mariozechner/pi-coding-agent).
// Zero external module imports so src/pi passes reflex's zero-dependency conformance checks.

export interface PiExtensionUIContext {
  notify(message: string, level?: "info" | "warning" | "error"): void;
  confirm(title: string, message: string): Promise<boolean>;
  select(title: string, options: string[]): Promise<string | undefined>;
}

export interface PiAgentInfo {
  kind?: "main" | "sub";
  id?: string;
  name?: string;
  depth?: number;
  parentId?: string;
}

export interface PiContentPart {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface PiHostMessage {
  role: string;
  customType?: string;
  content?: string | PiContentPart[];
  responseId?: string;
  provider?: string;
  model?: string;
  stopReason?: string;
  timestamp?: number;
  usage?: unknown;
  details?: unknown;
  [key: string]: unknown;
}

export interface PiSessionEntry {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  customType?: string;
  data?: unknown;
  message?: PiHostMessage;
  task?: string;
  summary?: string;
  firstKeptEntryId?: string;
  tokensBefore?: number;
}

export interface PiSessionManager {
  getSessionId(): string;
  getBranch(): PiSessionEntry[];
  getEntries?(): PiSessionEntry[];
  getLabel?(entryId: string): string | undefined;
}

export interface PiModelRef {
  id?: string;
  provider?: string;
}

export interface PiExtensionContext {
  ui?: PiExtensionUIContext;
  hasUI: boolean;
  isIdle?(): boolean;
  abort?(): void | Promise<void>;
  shutdown?(): void;
  mode?: "tui" | "rpc" | "json" | "print";
  cwd: string;
  agent?: PiAgentInfo;
  model?: PiModelRef;
  sessionManager: PiSessionManager;
  signal?: AbortSignal;
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

export interface PiExtensionCommandContext extends PiExtensionContext {
  waitForIdle?(): Promise<void>;
}

export interface PiExecResult {
  code: number;
  stdout: string;
  stderr: string;
  killed?: boolean;
  truncated?: boolean;
}

export interface PiSessionStartEvent {
  reason?: "startup" | "reload" | "new" | "resume" | "fork";
  previousSessionFile?: string;
}

export interface PiSessionShutdownEvent {
  reason?: "quit" | "reload" | "new" | "resume" | "fork";
  targetSessionFile?: string;
}

export interface PiInputEvent {
  text: string;
  images?: unknown[];
  source?: "interactive" | "rpc" | "extension" | string;
  streamingBehavior?: "steer" | "followUp";
}

export type PiInputResult =
  | { action: "handled" }
  | { action: "transform"; text: string; images?: unknown[] }
  | { action: "continue" }
  | void;

export interface PiBeforeAgentStartEvent {
  messageType?: "user" | "custom";
  prompt?: string;
  images?: unknown[];
  message?: unknown;
  systemPrompt?: string | string[];
}

export type PiBeforeAgentStartResult =
  | { message?: { customType: string; content: string; display?: boolean }; systemPrompt?: string }
  | void;

export interface PiToolCallEvent {
  toolName: string;
  toolCallId?: string;
  input: Record<string, unknown>;
  parentToolCallId?: string;
}

export type PiToolCallResult =
  | { block: true; reason?: string; terminate?: boolean }
  | { input: Record<string, unknown> }
  | void;

export interface PiToolResultEvent {
  toolName: string;
  toolCallId?: string;
  input?: Record<string, unknown>;
  content: PiContentPart[];
  details?: Record<string, unknown>;
  structuredContent?: unknown;
  isError?: boolean;
  usage?: unknown;
  parentToolCallId?: string;
}

export type PiToolResultResult =
  | {
      content?: PiContentPart[];
      details?: Record<string, unknown>;
      structuredContent?: unknown;
      isError?: boolean;
      usage?: unknown;
    }
  | void;

export interface PiAgentEndEvent {
  messages?: PiHostMessage[];
}

export type PiBoundaryEntry =
  | { type: "custom_message"; customType: string; content: string; display?: boolean; details?: unknown }
  | { type: "custom"; customType: string; data?: unknown }
  | Record<string, unknown>;

export interface PiAgentBeforeSettleEvent {
  entries?: PiBoundaryEntry[];
  continue?: boolean;
  messages?: PiHostMessage[];
}

export type PiAgentBeforeSettleResult =
  | { entries?: PiBoundaryEntry[]; continue?: boolean }
  | void;

export interface PiTurnEndEvent {
  turnIndex?: number;
  message?: PiHostMessage;
  toolResults?: unknown[];
}

export interface PiModelSelectEvent {
  model?: PiModelRef;
  previousModel?: PiModelRef;
  source?: "set" | "cycle";
}

export interface PiExtensionAPI {
  events?: {
    on(topic: string, handler: (payload: unknown) => void): () => void;
    emit?(topic: string, payload: unknown): void;
  };
  on(event: "session_start", handler: (event: PiSessionStartEvent, ctx: PiExtensionContext) => void | Promise<void>): void;
  on(event: "session_tree", handler: (event: Record<string, unknown>, ctx: PiExtensionContext) => void | Promise<void>): void;
  on(event: "session_before_compact" | "session_compact", handler: (event: Record<string, unknown>, ctx: PiExtensionContext) => void): void;
  on(event: "session_shutdown", handler: (event: PiSessionShutdownEvent, ctx: PiExtensionContext) => void | Promise<void>): void;
  on(event: "model_select", handler: (event: PiModelSelectEvent, ctx: PiExtensionContext) => void): void;
  on(event: "input", handler: (event: PiInputEvent, ctx: PiExtensionContext) => PiInputResult | Promise<PiInputResult>): void;
  on(event: "before_agent_start", handler: (event: PiBeforeAgentStartEvent, ctx: PiExtensionContext) => PiBeforeAgentStartResult | Promise<PiBeforeAgentStartResult>): void;
  on(event: "agent_start", handler: (event: Record<string, unknown>, ctx: PiExtensionContext) => void): void;
  on(event: "agent_end", handler: (event: PiAgentEndEvent, ctx: PiExtensionContext) => void): void;
  on(event: "agent_before_settle", handler: (event: PiAgentBeforeSettleEvent, ctx: PiExtensionContext) => PiAgentBeforeSettleResult | Promise<PiAgentBeforeSettleResult>): void;
  on(event: "turn_start", handler: (event: Record<string, unknown>, ctx: PiExtensionContext) => void): void;
  on(event: "turn_end", handler: (event: PiTurnEndEvent, ctx: PiExtensionContext) => void): void;
  on(event: "tool_call", handler: (event: PiToolCallEvent, ctx: PiExtensionContext) => PiToolCallResult | Promise<PiToolCallResult>): void;
  on(event: "tool_result", handler: (event: PiToolResultEvent, ctx: PiExtensionContext) => PiToolResultResult | Promise<PiToolResultResult>): void;
  registerCommand(
    name: string,
    def: { description: string; handler: (args: string, ctx: PiExtensionCommandContext) => Promise<void> | void },
  ): void;
  setLabel?(entryId: string, label: string | undefined): void;
  exec?(cmd: string, args: string[], opts?: { timeout?: number; cwd?: string; signal?: AbortSignal }): Promise<PiExecResult>;
  appendEntry<T>(customType: string, data?: T): void;
  sendMessage(message: { customType: string; content: string; display?: boolean }, options?: { deliverAs?: "nextTurn" | "steer" | "followUp"; triggerTurn?: boolean }): void;
  sendUserMessage?(content: string, options?: { deliverAs?: "steer" | "followUp" }): void;
}
