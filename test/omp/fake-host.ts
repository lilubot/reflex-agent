// Minimal OMP host double shared by adapter conformance and model tests.

import { expect } from "bun:test";
import { EventEmitter } from "node:events";
import type { ExtensionAPI, SessionEntry } from "@oh-my-pi/pi-coding-agent";

export type StoredHandler = (event: unknown, ctx: unknown) => unknown;
export type CommandDef = { description: string; handler: (args: string, ctx: unknown) => unknown };
export type SentMessage = { message: { customType: string; content: string; display?: boolean }; options?: { deliverAs?: string } };
/** Inputs may be old id-less fixtures; the host assigns their journal paths on admission. */
export type BranchEntry = {
  type: string; id?: string; parentId?: string | null; timestamp?: string;
  customType?: string; data?: unknown; message?: SessionEntry["message"];
  summary?: string; firstKeptEntryId?: string; tokensBefore?: number;
  task?: string;
};
export type Ctx = {
  ui: { notify(message: string, level?: string): void; confirm(title: string, message: string): Promise<boolean>; select(title: string, options: string[]): Promise<string | undefined> };
  hasUI: boolean;
  isIdle(): boolean;
  abort(): void;
  mode: "tui";
  cwd: string;
  agent: { kind: "main" | "sub"; id: string; name: string; depth: number; parentId?: string };
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  sessionManager: { getSessionId(): string; getBranch(): BranchEntry[] };
};
export type EmitResult =
  | { block: boolean; reason: string }
  | { additionalContext: string }
  | { input: Record<string, unknown> }
  | { handled: boolean }
  | { continue: boolean; additionalContext: string }
  | { decision: string; reason: string }
  | { message: { customType: string; content: string; display?: boolean } }
  | undefined;

/** A tool block whose payload Reflex held (#7484): body first, hold note, attribution last. */
export function heldBlock(body: string, rule: string, tool = "edit"): { block: true; reason: string } {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return { block: true, reason: expect.stringMatching(new RegExp(`^${esc(body)}\\n\\nreflex held this ${tool} call as [0-9a-f]{8}\\. [^\\n]+\\n— reflex ${esc(rule)}$`)) };
}

export function makePi(cwd: string, opts: { hasUI?: boolean; confirm?: () => boolean; branch?: BranchEntry[]; sessionId?: string } = {}) {
  const handlers = new Map<string, StoredHandler[]>();
  const bus = new EventEmitter();
  const messages: SentMessage[] = [];
  const notifies: string[] = [];
  const journal = new Map<string, BranchEntry>();
  let command: CommandDef | undefined;
  let sessionId = opts.sessionId ?? "session-main";
  let serial = 0;
  let branch: BranchEntry[] = [];
  let modelContext: BranchEntry[] = [];
  let aborts = 0;
  const admit = (entries: BranchEntry[]): BranchEntry[] => entries.map((entry, index, all) => {
    let id = entry.id;
    if (id === undefined) {
      do { id = `${sessionId}-entry-${++serial}`; } while (journal.has(id));
    }
    const row = structuredClone({ ...entry, id, parentId: entry.parentId === undefined ? (index ? all[index - 1]!.id : null) : entry.parentId });
    all[index] = row;
    journal.set(id, row);
    return row;
  });
  const useBranch = (entries: BranchEntry[]): void => {
    branch = admit([...entries]);
    modelContext = structuredClone(branch);
  };
  const append = (entry: BranchEntry): BranchEntry => {
    const [row] = admit([{ ...entry, parentId: branch.at(-1)?.id ?? null }]);
    branch.push(row!);
    modelContext.push(structuredClone(row!));
    return structuredClone(row!);
  };
  useBranch(opts.branch ?? []);
  const ctx: Ctx = {
    ui: {
      notify: (message) => { notifies.push(message); },
      confirm: async () => (opts.confirm ? opts.confirm() : false),
      select: async () => undefined,
    },
    hasUI: opts.hasUI ?? true,
    // Accepted prompt preparations are immediately delivered below.
    isIdle: () => true,
    abort: () => { aborts++; },
    mode: "tui", cwd,
    agent: { kind: "main", id: "main", name: "main", depth: 0 },
    setTimeout: () => 0,
    clearTimer: () => { },
    sessionManager: { getSessionId: () => sessionId, getBranch: () => structuredClone(branch) },
  };
  const pi = {
    events: {
      on: (topic: string, handler: (payload: unknown) => void) => {
        bus.on(topic, handler);
        return () => { bus.off(topic, handler); };
      },
      emit: (topic: string, payload: unknown) => { bus.emit(topic, payload); },
    },
    on: (event: string, handler: StoredHandler) => { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
    registerCommand: (_name: string, def: CommandDef) => { command = def; },
    setLabel: () => { },
    exec: async () => ({ code: 1, stdout: "", stderr: "" }),
    sendMessage: (message: SentMessage["message"], options?: SentMessage["options"]) => { messages.push({ message, options }); },
    appendEntry: (customType: string, data: unknown) => { append({ type: "custom", customType, data }); },
  };
  const emit = async (event: string, ev: unknown, c: Ctx = ctx): Promise<EmitResult> => {
    let result: unknown;
    const startingAborts = aborts;
    for (const h of handlers.get(event) ?? []) {
      const reply = await h(ev, c);
      if (reply !== undefined) result = reply;
    }
    const out = result as EmitResult;
    if (event === "before_agent_start" && aborts !== startingAborts) return undefined;
    if (event === "before_agent_start" && out && "message" in out) {
      for (const h of handlers.get("message_start") ?? []) await h({ message: { role: "custom", ...out.message } }, c);
    }
    return out;
  };
  const select = (id: string, inclusive: boolean): BranchEntry[] => {
    const path: BranchEntry[] = [];
    let row = journal.get(id);
    if (!row) throw new Error(`Unknown journal entry ${id}`);
    if (!inclusive) row = row.parentId ? journal.get(row.parentId) : undefined;
    while (row) {
      path.push(row);
      row = row.parentId ? journal.get(row.parentId) : undefined;
    }
    return path.reverse();
  };
  return {
    pi: pi as unknown as ExtensionAPI,
    command: () => command,
    messages, notifies, ctx, emit, append, useBranch,
    aborts: () => aborts,
    entries: (): BranchEntry[] => structuredClone(branch),
    modelEntries: (): BranchEntry[] => structuredClone(modelContext),
    branchBefore: async (id: string) => {
      useBranch(select(id, false));
      return emit("session_branch", { reason: "branch", targetId: id });
    },
    forkAfter: async (id: string, nextSessionId = `${sessionId}-fork-${++serial}`) => {
      const selected = select(id, true);
      sessionId = nextSessionId;
      useBranch(selected);
      return emit("session_branch", { reason: "fork", targetId: id });
    },
    compact: async () => {
      const before = await emit("session_before_compact", {});
      if (before !== undefined) throw new Error("Reflex before-compact must not replace or cancel compaction");
      const entry = append({ type: "compaction", summary: "Synthetic model summary; FACT ready=yes is not producer output.", firstKeptEntryId: branch.at(-1)?.id, tokensBefore: 100 });
      modelContext = [entry];
      return emit("session_compact", {});
    },
  };
}
