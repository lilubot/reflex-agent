// Adapter tests: drive the extension factory with a fake `pi` capturing handlers.
// Everything runs in temp dirs (repo + REFLEX_HOME); the real ~/.reflex is never touched.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { ExtensionAPI, SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { parseReflex, projectKey, sha256 } from "../../src/core/index.ts";
import reflex, { createReflexExtension } from "../../src/omp/index.ts";
import { identityDigest, learn, readPool } from "../../src/loop/index.ts";
import type { HostProvider, HostProviderContext, LogRow, Reflex } from "../../src/types.ts";
import type { Judge } from "../../src/core/judge.ts";
import { canonicalJudgeSignal, parseCapturedJudge } from "../../src/core/judge.ts";
import { resolveSignal } from "../../src/runtime/index.ts";
import { DEFAULT_CONFIG } from "../../src/types.ts";
import { FORECAST_FLOW, forecastFlow } from "../core/forecast-fixture.ts";

/** Handler as stored by the double — params loosened to unknown so any registered handler fits. */
type StoredHandler = (event: unknown, ctx: unknown) => unknown;
/** The double's surface as consumed by tests. */
type Pi = ReturnType<typeof makePi>;
type CommandDef = { description: string; handler: (args: string, ctx: unknown) => unknown };
type SentMessage = { message: { customType: string; content: string; display?: boolean }; options?: { deliverAs?: string } };
/** Persisted branch rows use the same minimal host shape as the adapter. */
type BranchEntry = SessionEntry;
type Ctx = {
  ui: { notify(message: string, level?: string): void; confirm(title: string, message: string): Promise<boolean>; select(title: string, options: string[]): Promise<string | undefined> };
  hasUI: boolean;
  isIdle(): boolean;
  mode: "tui";
  cwd: string;
  agent: { kind: "main" | "sub"; id: string; name: string; depth: number };
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  sessionManager: { getSessionId(): string; getBranch(): BranchEntry[] };
};
/** Everything a handler may return across the events we drive (single test boundary cast). */
type EmitResult =
  | { block: boolean; reason: string }
  | { additionalContext: string }
  | { input: Record<string, unknown> }
  | { handled: boolean }
  | { continue: boolean; additionalContext: string }
  | { decision: string; reason: string }
  | { message: { customType: string; content: string; display?: boolean } }
  | undefined;

function makePi(cwd: string, opts: { hasUI?: boolean; confirm?: () => boolean; bus?: EventEmitter; sessionId?: string; sendMessageThrows?: boolean; select?: ((title: string, options: string[]) => string | undefined)[]; branch?: BranchEntry[]; appendEntryThrows?: boolean; deferPromptAcceptance?: boolean; exec?: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }> } = {}) {
  const handlers = new Map<string, StoredHandler[]>();
  const bus = opts.bus ?? new EventEmitter();
  const messages: SentMessage[] = [];
  const userMessages: string[] = [];
  const notifies: string[] = [];
  let command: CommandDef | undefined;
  let branch = [...(opts.branch ?? [])]; // the session branch this binding appends to and reads from
  let appends = 0;
  let idle = true; // host model: a prompt is in flight (not idle) from preparation until a turn starts, ends, or is cancelled
  const ctx: Ctx = {
    ui: {
      notify: (message) => {
        notifies.push(message);
      },
      confirm: async () => (opts.confirm ? opts.confirm() : false),
      // scripted selection queue: each call consumes one step (default: cancel)
      select: async (_title, options) => opts.select?.shift()?.(_title, options),
    },
    hasUI: opts.hasUI ?? true,
    isIdle: () => idle,
    mode: "tui",
    cwd,
    agent: { kind: "main", id: "main", name: "main", depth: 0 },
    setTimeout: () => 0,
    clearTimer: () => { },
    sessionManager: { getSessionId: () => opts.sessionId ?? "session-main", getBranch: (): BranchEntry[] => [...branch] },
  };
  const pi = {
    events: {
      on: (topic: string, handler: (payload: unknown) => void) => {
        bus.on(topic, handler);
        return () => { bus.off(topic, handler); };
      },
      emit: (topic: string, payload: unknown) => { bus.emit(topic, payload); },
    },
    on: (event: string, handler: StoredHandler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerCommand: (_name: string, def: CommandDef) => {
      command = def;
    },
    setLabel: () => { },
    exec: opts.exec ?? (async () => ({ code: 1, stdout: "", stderr: "" })), // no git → project root = cwd
    sendMessage: (message: SentMessage["message"], options?: SentMessage["options"]) => {
      if (opts.sendMessageThrows) throw new Error("host refused delivery");
      messages.push({ message, options });
    },
    sendUserMessage: (content: string) => {
      userMessages.push(content);
    },
    appendEntry: (customType: string, data: unknown) => {
      appends++;
      if (opts.appendEntryThrows) throw new Error("appendEntry failed");
      branch.push({ type: "custom", customType, data });
    },
  };
  return {
    // test double standing in for the host-injected ExtensionAPI (structural stand-in, not the real type)
    pi: pi as unknown as ExtensionAPI,
    command: () => command,
    bus,
    messages,
    userMessages,
    notifies,
    ctx,
    emit: async (event: string, ev: unknown, c: Ctx = ctx): Promise<EmitResult> => {
      if (event === "message_start" || event === "turn_start" || event === "agent_end") idle = true;
      if (event === "tool_call") {
        const name = ev && typeof ev === "object" && "toolName" in ev && typeof ev.toolName === "string" ? ev.toolName : undefined;
        branch.push({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", ...(name ? { name } : {}) }] } });
      }
      let result: unknown;
      for (const h of handlers.get(event) ?? []) {
        const reply = await h(ev, c);
        if (reply !== undefined) result = reply;
      }
      const out = result as EmitResult;
      if (event === "before_agent_start" && out && "message" in out && !opts.deferPromptAcceptance) {
        for (const h of handlers.get("message_start") ?? []) await h({ message: { role: "custom", ...out.message } }, c);
      }
      if (event === "before_agent_start") idle = false;
      return out;
    },
    entries: (): BranchEntry[] => [...branch],
    useBranch: (entries: BranchEntry[]) => {
      branch = [...entries]; // the host now points at another branch of the session tree
    },
    appendCalls: (): number => appends,
    /** The host cancelled the preparation (abort/generation bump): in-flight ends with no message_start/turn_start. */
    cancelPreparation: () => { idle = true; },
  };
}

let home = "";
let repo = "";
let oldEnv: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "reflex-home-"));
  repo = mkdtempSync(join(tmpdir(), "reflex-repo-"));
  mkdirSync(join(repo, ".reflex"), { recursive: true });
  oldEnv = process.env.REFLEX_HOME;
  process.env.REFLEX_HOME = home;
});

afterEach(() => {
  if (oldEnv === undefined) delete process.env.REFLEX_HOME;
  else process.env.REFLEX_HOME = oldEnv;
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

function write(name: string, front: string, body: string): void {
  writeFileSync(join(repo, ".reflex", name), `---\n${front}\n---\n${body}\n`);
}

function writePack(name: string, front: string, body: string): void {
  mkdirSync(join(home, "packs", "tooling"), { recursive: true });
  writeFileSync(join(home, "packs", "tooling", name), `---\n${front}\n---\n${body}\n`);
}

function rows(): LogRow[] {
  return readFileSync(join(home, "log", `${projectKey(repo)}.jsonl`), "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogRow); // test reading back its own log rows
}

/** Session with every project reflex trusted (mirrors `/reflex trust`). */
async function startTrusted(fake: ReturnType<typeof makePi>): Promise<void> {
  await fake.emit("session_start", {});
  await fake.command()!.handler("trust", fake.ctx);
}

const npmCall = { toolName: "bash", input: { command: "npm install" } };

describe("omp adapter", () => {
  for (const action of ["block", "ask"]) {
    test(`prompt ${action} survives a throwing notification and records delivery`, async () => {
      write("guard.md", `on: prompt\nmatch: deploy\ndo: ${action}\nonce: session`, "Approval required.");
      const fake = makePi(repo, { confirm: () => false });
      reflex(fake.pi);
      await startTrusted(fake);
      fake.ctx.ui.notify = () => { throw new Error("UI unavailable"); };
      expect(await fake.emit("input", { text: "deploy now" })).toEqual({ handled: true });
      expect(rows().filter((row) => row.kind === "fired")).toMatchObject([{ action, delivered: true }]);
      expect(fake.entries().filter((entry) => entry.customType === "dev.reflex.spent")).toHaveLength(1);
      expect(rows().filter((row) => row.kind === "override")).toEqual([]);
    });
  }

  test("prompt preparation stays inert before session initialization", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    const fake = makePi(repo);
    reflex(fake.pi);
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: "" })).toBeUndefined();
    expect(fake.messages).toHaveLength(0);
    expect(fake.entries()).toHaveLength(0);
    expect(existsSync(join(home, "log"))).toBe(false);
  });

  test("untrusted project reflex stays inert until /reflex trust", async () => {
    write("pnpm.md", "on: tool\nmatch: command~^npm\ndo: block", "Use pnpm.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    expect(fake.notifies[0]).toBe("reflex: 1 untrusted"); // zero parts omitted
    expect(await fake.emit("tool_call", npmCall)).toBeUndefined(); // not loaded yet
    await fake.command()!.handler("trust", fake.ctx);
    const blocked = await fake.emit("tool_call", { toolName: "bash", input: { command: "npm i" } });
    expect(blocked).toEqual({ block: true, reason: "Use pnpm.\n— reflex project/pnpm" });
  });

  test("/reflex trust names a held lock and does not steal it", async () => {
    write("pnpm.md", "on: tool\nmatch: command~^npm\ndo: block", "Use pnpm.");
    const lock = join(home, "trust.lock");
    const owner = JSON.stringify({ pid: 999999, startedAt: 1710000000000 });
    mkdirSync(lock);
    writeFileSync(join(lock, "owner.json"), owner);
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    await fake.command()!.handler("trust", fake.ctx);
    const note = fake.notifies.at(-1) ?? "";
    expect(note).toContain(lock);
    expect(note).toContain("pid 999999");
    expect(note).toContain("remove only that lock");
    expect(note).toContain("docs/SPEC.md");
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(lock, "owner.json"), "utf8")).toBe(owner);
    expect(existsSync(join(home, "trust.json"))).toBe(false);
  }, 5000);

  test("re-issuing a blocked command stays blocked and never writes an override row", async () => {
    write("pnpm.md", "on: tool\nmatch: command~^npm\ndo: block", "Use pnpm.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    expect(await fake.emit("tool_call", npmCall)).toEqual({ block: true, reason: "Use pnpm.\n— reflex project/pnpm" });
    expect(await fake.emit("tool_call", npmCall)).toEqual({ block: true, reason: "Use pnpm.\n— reflex project/pnpm" });
    expect(rows().filter((r) => r.kind === "override")).toHaveLength(0);
    expect(rows().filter((r) => r.kind === "fired")).toHaveLength(2);
  });

  const holdOf = (r: unknown): string => {
    const reason = r !== null && typeof r === "object" && "reason" in r && typeof r.reason === "string" ? r.reason : "";
    return /reflex:replay ([0-9a-f]{8})/.exec(reason)?.[1] ?? "";
  };

  test("#7484: a refused write is held and `reflex:replay <id>` executes it without the payload", async () => {
    write("plan.md", "on: tool\nmatch: path~^src/\ndo: block\nonce: session", "Map the blast radius first.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    const big = { path: "src/a.ts", content: "x".repeat(5000) };
    const id = holdOf(await fake.emit("tool_call", { toolName: "write", toolCallId: "c1", input: big }));
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    // wrong tool and unknown ids are refused, never written literally
    expect(await fake.emit("tool_call", { toolName: "edit", input: { input: `reflex:replay ${id}` } })).toMatchObject({ block: true });
    expect(await fake.emit("tool_call", { toolName: "write", input: { path: "src/a.ts", content: "reflex:replay 00000000" } })).toMatchObject({ block: true });
    expect(await fake.emit("tool_call", { toolName: "write", toolCallId: "c2", input: { path: "src/a.ts", content: `reflex:replay ${id}` } })).toEqual({ input: big });
    expect(await fake.emit("tool_call", { toolName: "write", input: { path: "src/a.ts", content: `reflex:replay ${id}` } })).toMatchObject({ block: true }); // spent
    const tools = rows().filter((r) => r.kind === "tool" && r.tool === "write");
    expect(tools.find((r) => "call" in r && r.call === "c1")).not.toHaveProperty("retry");
    expect(tools.find((r) => "call" in r && r.call === "c2")).toMatchObject({ retry: true, replay: id, path: "src/a.ts" });
  });

  test("#7484: a still-refused replay keeps its hold and counts one retry", async () => {
    write("plan.md", "on: tool\nmatch: path~^src/\ndo: block", "Never.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    const id = holdOf(await fake.emit("tool_call", { toolName: "write", input: { path: "src/b.ts", content: "body" } }));
    expect(holdOf(await fake.emit("tool_call", { toolName: "write", input: { path: "src/b.ts", content: `reflex:replay ${id}` } }))).toBe(id);
    expect(rows().filter((r) => r.kind === "tool" && "retry" in r)).toMatchObject([{ retry: true, replay: id }]);
  });

  test("inject reflex returns additionalContext and a fired row", async () => {
    write("pnpm-inject.md", "on: tool\nmatch: command~^npm\ndo: inject", "This repo uses pnpm; run `pnpm install` instead.");
    const fake = makePi(repo, { sendMessageThrows: true }); // tool context never needs sendMessage
    reflex(fake.pi);
    await startTrusted(fake);
    expect(await fake.emit("tool_call", npmCall)).toEqual({
      additionalContext: "This repo uses pnpm; run `pnpm install` instead.",
    });
    const fired = rows().filter((r) => r.kind === "fired");
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ reflex: "pnpm-inject", action: "inject", shadow: false, event: "tool" });
  });

  test("ask without UI blocks with a no-UI reason; with UI + yes it allows and logs override", async () => {
    write("ask.md", "on: tool\nmatch: command~^rm\ndo: ask", "Really delete?");
    const noUi = makePi(repo, { hasUI: false });
    reflex(noUi.pi);
    await startTrusted(noUi);
    const rm = { toolName: "bash", input: { command: "rm -rf build" } };
    const res = await noUi.emit("tool_call", rm);
    expect(res).toMatchObject({ block: true });
    expect(res && "reason" in res ? res.reason : "").toContain("no UI");

    const yes = makePi(repo, { confirm: () => true });
    reflex(yes.pi);
    await startTrusted(yes);
    expect(await yes.emit("tool_call", rm)).toBeUndefined();
    expect(rows().some((r) => r.kind === "override")).toBe(true);
  });

  test("shadow reflexes log fired but never act", async () => {
    write("shadow.md", "on: tool\nmatch: command~.\ndo: block\nstate: shadow", "would block everything");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("session_start", {}); // re-init: the notify now counts the trusted file
    expect(fake.notifies[fake.notifies.length - 1]).toBe("reflex: 1 shadow");
    expect(await fake.emit("tool_call", npmCall)).toBeUndefined();
    const fired = rows().filter((r) => r.kind === "fired");
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ shadow: true });
  });

  test("a confirmation dialog that throws fails CLOSED for ask, and the handler never throws", async () => {
    write("ask.md", "on: tool\nmatch: command~^rm\ndo: ask", "Really delete?");
    const fake = makePi(repo, {
      confirm: () => {
        throw new Error("ui exploded");
      },
    });
    reflex(fake.pi);
    await startTrusted(fake);
    const res = await fake.emit("tool_call", { toolName: "bash", input: { command: "rm -rf x" } });
    expect(res).toEqual({ block: true, reason: "Really delete?\n— reflex project/ask" });
    expect(rows().filter((r) => r.kind === "override")).toHaveLength(0);
  });

  test("a once:session inject dropped by the budget keeps its allowance and fires next time", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ injectBudget: 10 }));
    write("a-big.md", "on: tool\nmatch: command~^ls\ndo: inject\nonce: session", "x".repeat(8)); // fits (8 ≤ 10)
    write("b-big.md", "on: tool\nmatch: command~^ls\ndo: inject\nonce: session", "y".repeat(8)); // 16 > 10 → skipped
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    const first = await fake.emit("tool_call", { toolName: "bash", input: { command: "ls" } });
    expect(first).toEqual({ additionalContext: "x".repeat(8) });
    const second = await fake.emit("tool_call", { toolName: "bash", input: { command: "ls" } });
    expect(second).toEqual({ additionalContext: "y".repeat(8) }); // a is spent, b was never delivered
    const fired = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
    // a-big's second fire is its spent once:session shadow copy — logged, never delivered (#4)
    expect(fired.map((r) => [r.reflex, r.delivered])).toEqual([
      ["a-big", true],
      ["b-big", false],
      ["a-big", false],
      ["b-big", true],
    ]);
    expect(fired[2]).toMatchObject({ shadow: true });
  });

  test("equal bodies do not collapse delivery identity (audit C4)", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ injectBudget: 10 }));
    // identical 8-char bodies, distinct hashes: different matchers hitting the same call
    write("same-a.md", "on: tool\nmatch: command~^ls\ndo: inject\nonce: session", "x".repeat(8));
    write("same-b.md", "on: tool\nmatch: command~l\ndo: inject\nonce: session", "x".repeat(8));
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    const first = await fake.emit("tool_call", { toolName: "bash", input: { command: "ls" } });
    expect(first).toEqual({ additionalContext: "x".repeat(8) }); // exactly one body delivered
    const second = await fake.emit("tool_call", { toolName: "bash", input: { command: "ls" } });
    expect(second).toEqual({ additionalContext: "x".repeat(8) }); // the budget-dropped one, now armed
    const fired = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
    expect(fired.map((r) => [r.reflex, r.delivered])).toEqual([
      ["same-a", true], // selected first (id order)
      ["same-b", false], // budget-dropped: NOT delivered, allowance intact
      ["same-a", false], // spent session rule still logs a shadow fire
      ["same-b", true],
    ]);
  });

  test("editing a delivered once: session rule re-fires as shadow and never re-delivers (#116)", async () => {
    writePack("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Deploy checklist.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {}); // pack rules are home-owned: trusted without /reflex trust
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: "" })).toEqual({
      message: { customType: "reflex", content: "Deploy checklist.", display: false },
    });
    // one-character pack redeploy (new content hash) plus a brand-new rule id
    writePack("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Deploy checklist v2.");
    writePack("second.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Second checklist.");
    expect(await fake.emit("before_agent_start", { prompt: "deploy again", systemPrompt: "" })).toEqual({
      message: { customType: "reflex", content: "Second checklist.", display: false }, // the new id keeps its own allowance
    });
    const fired = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
    expect(fired.map((r) => [r.reflex, r.delivered, r.shadow])).toEqual([
      ["deploy", true, false],
      ["deploy", false, true], // edited content: shadow fire under the new hash, allowance still spent
      ["second", true, false],
    ]);
    expect(fired[0]!.hash).not.toBe(fired[1]!.hash); // the hash stays the log identity across the edit
    const rebuilt = makePi(repo, { branch: fake.entries() });
    reflex(rebuilt.pi);
    await rebuilt.emit("session_start", {});
    expect(await rebuilt.emit("before_agent_start", { prompt: "deploy after reload", systemPrompt: "" })).toBeUndefined();
    expect(rows().filter((r) => r.kind === "fired").slice(-2)).toEqual([
      expect.objectContaining({ reflex: "deploy", delivered: false, shadow: true }),
      expect.objectContaining({ reflex: "second", delivered: false, shadow: true }),
    ]);
  });

  for (const line of readFileSync(new URL("../../conformance/session-once.jsonl", import.meta.url), "utf8").trim().split(/\r?\n/)) {
    const row = JSON.parse(line) as { id: string; rule: string; first: string; copy: string; result: string; expected: string };
    test(row.id, async () => {
      const original = join(home, row.first);
      mkdirSync(dirname(original), { recursive: true });
      writeFileSync(original, row.rule);
      const first = makePi(repo);
      reflex(first.pi);
      await first.emit("session_start", {});
      const event = { toolName: "bash", input: {}, content: [{ type: "text", text: row.result }] };
      expect(await first.emit("tool_result", event)).toEqual({ additionalContext: row.expected });

      const copy = join(home, row.copy);
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, row.rule);
      const restored = makePi(repo, { branch: first.entries() });
      reflex(restored.pi);
      await restored.emit("session_start", {});
      expect(await restored.emit("tool_result", event)).toEqual({ additionalContext: row.expected });
      expect(await restored.emit("tool_result", event)).toBeUndefined();
    });
  }

 /** One step of a session-spend conformance row (conformance/session-spend.jsonl). */
type SpendStep = { do: string; tool?: string; command?: string; session?: string; expect?: "block" | "allow"; reason?: string; text?: string; pending?: boolean; from?: string; to?: string; pack?: string; stripSpent?: boolean };

 function makeTestAttachProvider(): HostProvider {
  const ATTACH_ENTRY = "test.attach.confirmed";
  let confirmed = false;
  const isGate = (rule: Reflex) => rule.scope === "pack" && rule.on === "tool" && rule.do === "block" && rule.once === "session"
   && /(?:^|[/\\])acme[/\\]thread-attach(?:-bash)?\.md$/.test(rule.path);
  return {
   id: "test-attach",
   exemptTool(rule, _signal, ctx) {
    if (!isGate(rule)) return false;
    return confirmed || Boolean(ctx?.isSub);
   },
   onSignal(signal, rawEvent, ctx) {
    if (signal.event !== "result" || !ctx.errorKnown || !rawEvent || typeof rawEvent !== "object") return;
    const ev = rawEvent as { toolName?: string; isError?: boolean; input?: { command?: unknown } };
    if (ev.toolName !== "bash" || ev.isError || typeof ev.input?.command !== "string") return;
    if (!/\borch\s+open\b/.test(ev.input.command)) return;
    try {
     const parsed = JSON.parse(signal.fields.text ?? "") as { status?: unknown; thread_id?: unknown };
     if (parsed.status === "open" && typeof parsed.thread_id === "string" && !confirmed) {
      confirmed = true;
      ctx.persist?.(ATTACH_ENTRY, { session: ctx.controlSessionId });
     }
    } catch { /* ignore non-JSON */ }
   },
   onRestore(entries, ctx) {
    for (const entry of entries) {
     if (entry.type === "custom" && entry.customType === ATTACH_ENTRY
      && (entry.data as { session?: unknown } | null)?.session === ctx.controlSessionId) {
      confirmed = true;
     }
    }
   },
   onReset() {
    confirmed = false;
   },
  };
 }

 for (const line of readFileSync(new URL("../../conformance/session-spend.jsonl", import.meta.url), "utf8").trim().split(/\r?\n/)) {
  const row = JSON.parse(line) as { id: string; rules: Record<string, string>; judge?: boolean; steps: SpendStep[] };
  test(row.id, async () => {
   for (const [path, content] of Object.entries(row.rules)) {
    const target = join(home, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
   }
   // A deferred judge holds one tool call open across a session switch (the abandoned-call rows).
   const gate = Promise.withResolvers<{ match: boolean; model: string }>();
   const judge: Judge | undefined = row.judge
    ? async () => await gate.promise
    : undefined;
   if (row.judge) writeFileSync(join(home, "config.json"), JSON.stringify({ llmJudgeEnabled: true, llmJudgeLocalUrl: "http://127.0.0.1:12345/judge", llmJudgeModel: "local/test" }));
   const providers = row.id === "acme-journal-confirmation-survives-complete-and-live-tree-navigation"
    ? [makeTestAttachProvider()]
    : undefined;
   const attach = (pi: ExtensionAPI): void => {
    if (judge || providers) createReflexExtension({ ...(judge ? { judge } : {}), ...(providers ? { providers } : {}) })(pi);
    else reflex(pi);
   };
   const assertCall = (res: EmitResult, step: SpendStep): void => {
    if (step.expect === "block") {
     expect(res).toMatchObject({ block: true });
     if (step.reason) expect(res && "reason" in res ? res.reason : "").toContain(step.reason);
    } else if (step.expect === "allow") expect(res).toBeUndefined();
   };
   let fake = makePi(repo);
   attach(fake.pi);
   await fake.emit("session_start", {});
   let pending: Promise<EmitResult> | undefined;
   for (const step of row.steps) {
    if (step.do === "call") {
     const input = step.command ? { command: step.command } : { path: "x.ts" };
     const call = fake.emit("tool_call", { toolName: step.tool, input });
     if (step.pending) pending = call;
     else assertCall(await call, step);
    } else if (step.do === "move") {
     renameSync(join(home, step.from!), join(home, step.to!));
    } else if (step.do === "input") {
     await fake.emit("input", { text: step.text ?? "continue", source: "interactive" });
    } else if (step.do === "pause" || step.do === "resume") {
     await fake.command()!.handler(step.do, fake.ctx);
    } else if (step.do === "disable" || step.do === "enable") {
     fake.bus.emit("reflex:set-pack-rule", { sessionId: "session-main", packPath: step.pack, enabled: step.do === "enable", acknowledge: () => { } });
    } else if (step.do === "result") {
     await fake.emit("tool_result", {
      toolName: "bash", input: { command: step.command }, isError: false,
      content: [{ type: "text", text: step.text }],
     });
    } else if (step.do === "tree") {
     fake.useBranch([]);
     await fake.emit("session_tree", {});
    } else if (step.do === "switch") {
     fake.useBranch([]);
     await fake.emit("session_switch", { reason: "new" }, step.session ? {
      ...fake.ctx,
      sessionManager: { ...fake.ctx.sessionManager, getSessionId: () => step.session! },
     } : fake.ctx);
    } else if (step.do === "compact") {
     await fake.emit("session_before_compact", {});
     await fake.emit("session_compact", {});
    } else if (step.do === "rebuild") {
     const branch = step.stripSpent ? fake.entries().filter((e) => e.customType !== "dev.reflex.spent") : fake.entries();
     const next = makePi(repo, { branch });
     attach(next.pi);
     await next.emit("session_start", {});
     fake = next;
    } else if (step.do === "settle") {
     gate.resolve({ match: true, model: "local/test" });
     expect(await pending).toBeUndefined();
    }
   }
  });
 }

  test("an edit does not re-arm a spent once: session stop block (#116)", async () => {
    writePack("wrap.md", "on: stop\nmatch: text~summary\ndo: block\nonce: session", "Wrap up: run the checks.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    expect(await fake.emit("session_stop", { text: "summary of work" })).toEqual({
      decision: "block",
      reason: "Wrap up: run the checks.\n— reflex pack/wrap",
    });
    writePack("wrap.md", "on: stop\nmatch: text~summary\ndo: block\nonce: session", "Wrap up: run the checks v2.");
    await fake.emit("before_agent_start", { prompt: "next", systemPrompt: "" }); // reloads files like any new prompt
    expect(await fake.emit("session_stop", { text: "summary again" })).toBeUndefined();
    const fired = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
    expect(fired.map((r) => [r.reflex, r.delivered, r.shadow])).toEqual([
      ["wrap", true, false],
      ["wrap", false, true],
    ]);
  });

  test("legacy hash-only spent entries still suppress the matching rule after restore (#116)", async () => {
    const content = `---\non: prompt\nmatch: deploy\ndo: inject\nonce: session\n---\nChecklist.\n`;
    writePack("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    const legacy = [{ type: "custom", customType: "dev.reflex.spent", data: { hash: sha256(content) } }];
    const fake = makePi(repo, { branch: legacy });
    reflex(fake.pi);
    await fake.emit("session_start", {});
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: "" })).toBeUndefined();
    const fired = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
    expect(fired).toEqual([expect.objectContaining({ reflex: "deploy", shadow: true, delivered: false })]);
  });

  test("a no-UI ask auto-refusal is logged delivered=false; a presented ask counts", async () => {
    write("ask.md", "on: tool\nmatch: command~^rm\ndo: ask", "Really delete?");
    const noUi = makePi(repo, { hasUI: false });
    reflex(noUi.pi);
    await startTrusted(noUi);
    await noUi.emit("tool_call", { toolName: "bash", input: { command: "rm -rf x" } });
    let fired = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
    expect(fired.filter((r) => r.reflex === "ask")).toEqual([expect.objectContaining({ delivered: false })]);

    const yes = makePi(repo, { confirm: () => true });
    reflex(yes.pi);
    await startTrusted(yes);
    await yes.emit("tool_call", { toolName: "bash", input: { command: "rm -rf x" } });
    fired = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
    expect(fired.filter((r) => r.reflex === "ask" && r.delivered)).toHaveLength(1);
  });

  test("an unsupported result guard surfaces as an invalid file, never a false delivered guard", async () => {
    write("bad-result-guard.md", "on: result\nmatch: ENOENT\ndo: block", "too late to block");
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    expect(fake.notifies[0]).toBe("reflex: 1 invalid");
    const res = await fake.emit("tool_result", {
      toolName: "bash",
      input: {},
      isError: true,
      content: [{ type: "text", text: "ENOENT: no such file" }],
    });
    expect(res).toBeUndefined();
    expect(rows().filter((r) => r.kind === "fired")).toHaveLength(0);
  });

  test("with learnedWrites auto, learned files are created, trusted, and load on the next reload", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "inject-only", learnedWrites: "auto" }));
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    // a correction right after a tool call → learn() creates a shadow reflex in <home>/learned/<project.key>
    await fake.emit("tool_call", { toolName: "bash", input: { command: "python x.py" } });
    await fake.emit("before_agent_start", { prompt: "no, use uv run for python here", systemPrompt: "" });
    // admission (SPEC §10.1, #49): the correction recurs in a second writer session
    await fake.emit("session_start", {});
    await fake.emit("tool_call", { toolName: "bash", input: { command: "python x.py" } });
    await fake.emit("before_agent_start", { prompt: "no, use uv run for python here", systemPrompt: "" });
    await fake.command()!.handler("learn", fake.ctx);
    expect(fake.notifies.at(-1)).toContain("applied create");
    fake.notifies.length = 0;
    await fake.command()!.handler("", fake.ctx);
    expect(fake.notifies.at(-1)).not.toContain("untrusted");
    expect(fake.notifies.at(-1)).toContain("1 shadow");
  });

  test("learn names a held trust.lock instead of hiding the trust failure", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "inject-only", learnedWrites: "auto" }));
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    const lock = join(home, "trust.lock");
    const owner = JSON.stringify({ pid: 999999, startedAt: 1710000000000 });
    mkdirSync(lock);
    writeFileSync(join(lock, "owner.json"), owner);
    expect(existsSync(join(home, "trust.json"))).toBe(false);
    await fake.emit("tool_call", { toolName: "bash", input: { command: "python x.py" } });
    await fake.emit("before_agent_start", { prompt: "no, use uv run for python here", systemPrompt: "" });
    // admission (SPEC §10.1, #49): the correction recurs in a second writer session
    await fake.emit("session_start", {});
    await fake.emit("tool_call", { toolName: "bash", input: { command: "python x.py" } });
    await fake.emit("before_agent_start", { prompt: "no, use uv run for python here", systemPrompt: "" });
    await fake.command()!.handler("learn", fake.ctx);
    const note = fake.notifies.at(-1) ?? "";
    expect(note).toContain("written but not trusted");
    expect(note).toContain("pid 999999");
    expect(note).toContain(lock);
    expect(note).toContain("docs/SPEC.md");
    expect(existsSync(join(home, "trust.json"))).toBe(false);
    expect(readFileSync(join(lock, "owner.json"), "utf8")).toBe(owner);
  }, 8000);

  test("session_switch rotates writer identity and logs a boundary without learning cross-session corrections", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "inject-only", learnedWrites: "auto" }));
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("tool_call", { toolName: "bash", toolCallId: "reused-call", input: { command: "npm install" } });
    fake.useBranch([]);
    await fake.emit("session_switch", { reason: "new" });
    await fake.emit("before_agent_start", { prompt: "no, use pnpm instead", systemPrompt: "" });
    await fake.command()!.handler("learn", fake.ctx);
    expect(fake.notifies.at(-1)).toBe("reflex learn: nothing to do");
    await fake.emit("tool_call", { toolName: "bash", toolCallId: "reused-call", input: { command: "python app.py" } });
    const all = rows();
    const tools = all.filter((r): r is Extract<LogRow, { kind: "tool" }> => r.kind === "tool");
    const prompt = all.find((r): r is Extract<LogRow, { kind: "prompt" }> => r.kind === "prompt");
    expect(tools).toHaveLength(2);
    expect(tools[0]!.session).toBeTruthy();
    expect(tools[1]!.session).toBeTruthy();
    expect(tools[0]!.session).not.toBe(tools[1]!.session);
    expect(tools[1]!.session).toBe(prompt?.session);
    expect(tools.map((r) => r.call)).toEqual(["reused-call", "reused-call"]);
    expect(all.filter((r) => r.kind === "session")).toHaveLength(2);
    await fake.emit("before_agent_start", { prompt: "no, use uv for Python here", systemPrompt: "" });
    // admission (SPEC §10.1, #49): the same correction in one more writer session
    await fake.emit("session_start", {});
    await fake.emit("tool_call", { toolName: "bash", toolCallId: "reused-call", input: { command: "python app.py" } });
    await fake.emit("before_agent_start", { prompt: "no, use uv for Python here", systemPrompt: "" });
    await fake.command()!.handler("learn", fake.ctx);
    expect(fake.notifies.at(-1)).toContain("applied create"); // learning within the new writer still works
  });

  test("tool rows log sorted top-level argument key names (§9 args); non-object input omits the field", async () => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("tool_call", { toolName: "service", toolCallId: "a1", input: { mode: "start", name: "db", spec: { deep: true } } });
    await fake.emit("tool_call", { toolName: "bash", toolCallId: "a2", input: "not an object" });
    const tools = rows().filter((r): r is Extract<LogRow, { kind: "tool" }> => r.kind === "tool");
    expect(tools[0]!.args).toEqual(["mode", "name", "spec"]); // nested keys never appear
    expect(tools[1]!.args).toBeUndefined();
  });
  test("read/edit-style tool rows keep path beside args (§9)", async () => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("tool_call", { toolName: "read", toolCallId: "p1", input: { path: "src/app.ts", encoding: "utf8", spec: { deep: true } } });
    const tools = rows().filter((r): r is Extract<LogRow, { kind: "tool" }> => r.kind === "tool");
    expect(tools[0]!.path).toBe("src/app.ts"); // learn's path lane (findPathFix) starves without it
    expect(tools[0]!.args).toEqual(["encoding", "path", "spec"]); // nested keys never appear
  });

  test("a delayed ask keeps its writer identity across another writer's boundary in report counts", async () => {
    // Exercise Node's built scorer without depending on the checkout's build order.
    const reportRoot = join(home, "report-fixture");
    mkdirSync(join(reportRoot, "scripts"), { recursive: true });
    const reportScript = join(reportRoot, "scripts", "reflex-report.mjs");
    writeFileSync(reportScript, readFileSync(join(import.meta.dir, "../../scripts/reflex-report.mjs")));
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "../../src/loop/report.ts")],
      outdir: join(reportRoot, "dist"), naming: "reflex-report.js", target: "node",
    });
    if (!built.success) throw new Error(`report scorer build failed: ${built.logs.join("\n")}`);
    write("confirm.md", "on: tool\nmatch: command~^npm\ndo: ask", "Confirm command.");
    const a = makePi(repo);
    reflex(a.pi);
    await startTrusted(a);
    let approve!: (value: boolean) => void;
    let asking!: () => void;
    const waiting = new Promise<void>((resolve) => { asking = resolve; });
    a.ctx.ui.confirm = () => new Promise<boolean>((resolve) => { approve = resolve; asking(); });
    const delayed = a.emit("tool_call", npmCall);
    await waiting;

    const b = makePi(repo, { confirm: () => true });
    reflex(b.pi);
    await startTrusted(b);
    await b.emit("tool_call", npmCall);
    approve(true);
    await delayed;
    a.ctx.ui.confirm = async () => true;

    for (let repeated = 0; repeated < 2; repeated++) {
      if (repeated) await a.emit("tool_call", npmCall);
      const result = spawnSync(process.execPath, [
        reportScript, "--home", home, "--json",
      ], { encoding: "utf8" });
      expect(result.status).toBe(0);
      const report = JSON.parse(result.stdout) as { reflexes: unknown[] };
      expect(report.reflexes).toEqual([expect.objectContaining({
        id: "confirm", delivered: 2 + repeated, repeatedDeliveries: { sessions: repeated, extra: repeated },
      })]);
    }
  });

  test("workPattern stamps the writer's ledger binding on its rows and clears it on session_switch (SPEC §9)", async () => {
    const pattern = String.raw`\b(?<thread>thr_[A-Za-z0-9][A-Za-z0-9_-]{7,63})(?:(?:/|\s+ACME_TASK=)(?<task>[A-Za-z0-9][A-Za-z0-9._-]{0,63}))?`;
    writeFileSync(join(home, "config.json"), JSON.stringify({ workPattern: pattern }));
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject", "Checklist.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("before_agent_start", { prompt: '<acme_task ref="thr_abcdefgh/k1"/> deploy it', systemPrompt: "" });
    await fake.emit("tool_call", { toolName: "bash", toolCallId: "c1", input: { command: "pnpm build" } });
    await fake.emit("tool_result", { toolName: "bash", toolCallId: "c1", input: { command: "pnpm build" }, isError: false, content: [{ type: "text", text: "ok" }] });
    await fake.emit("before_agent_start", { prompt: "now run the tests", systemPrompt: "" }); // no id: the binding holds
    fake.useBranch([]);
    await fake.emit("session_switch", { reason: "new" });
    await fake.emit("tool_call", { toolName: "bash", toolCallId: "c2", input: { command: "ls" } });
    const all = rows();
    const bound = all.filter((r) => "thread" in r).map((r) => [r.kind, (r as { thread?: string }).thread, (r as { task?: string }).task]);
    expect(bound).toEqual([
      ["prompt", "thr_abcdefgh", "k1"],
      ["fired", "thr_abcdefgh", "k1"],
      ["tool", "thr_abcdefgh", "k1"],
      ["result", "thr_abcdefgh", "k1"],
      ["prompt", "thr_abcdefgh", "k1"],
    ]);
    expect(all.find((r) => r.kind === "tool" && r.call === "c2")).not.toHaveProperty("thread"); // the new writer starts unbound
    expect(all.filter((r) => r.kind === "session").every((r) => !("thread" in r))).toBe(true);
    expect(readPool(home).errors).toEqual([]); // stamped rows are valid pool rows
  });

  test("a guarded prompt binds from the raw input, though its row keeps the trimmed text (SPEC §9)", async () => {
    // anchored on leading whitespace: only the untrimmed text the host sent can match
    writeFileSync(join(home, "config.json"), JSON.stringify({ workPattern: String.raw`^\s+(?<thread>thr_[a-z]{8})` }));
    write("guard.md", "on: prompt\nmatch: deploy\ndo: block", "Not now.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    expect(await fake.emit("input", { text: "  thr_abcdefgh deploy now" })).toEqual({ handled: true });
    const prompt = rows().find((r) => r.kind === "prompt");
    expect(prompt).toMatchObject({ text: "thr_abcdefgh deploy now", thread: "thr_abcdefgh" });
    expect(rows().find((r) => r.kind === "fired")).toMatchObject({ thread: "thr_abcdefgh" });
  });

  test("without workPattern no row carries thread or task", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject", "Checklist.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("before_agent_start", { prompt: '<acme_task ref="thr_abcdefgh/k1"/> deploy it', systemPrompt: "" });
    await fake.emit("tool_call", { toolName: "bash", toolCallId: "c1", input: { command: "pnpm build" } });
    expect(rows().filter((r) => "thread" in r || "task" in r)).toEqual([]);
  });

  test("a failed session_switch log initialization disables the old binding and recovers after repair", async () => {
    const guard = "---\non: tool\nmatch: command~^npm\ndo: block\n---\nUse pnpm.\n";
    writeFileSync(join(home, "pnpm.md"), guard);
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    expect(await fake.emit("tool_call", npmCall)).toMatchObject({ block: true });
    const oldLog = join(home, "log", `${projectKey(repo)}.jsonl`);
    const oldContents = readFileSync(oldLog, "utf8");

    const nextRoot = join(repo, "next");
    const nextHome = join(home, "next-home");
    mkdirSync(nextRoot);
    mkdirSync(nextHome);
    writeFileSync(join(nextHome, "pnpm.md"), guard);
    // A file where openLog needs a directory fails on Windows and POSIX alike.
    writeFileSync(join(nextHome, "log"), "not a directory");
    process.env.REFLEX_HOME = nextHome;
    fake.ctx.cwd = nextRoot;
    fake.useBranch([]);
    await fake.emit("session_switch", { reason: "new" });
    expect(await fake.emit("input", { text: "failed project prompt", source: "interactive" })).toBeUndefined();
    expect(await fake.emit("before_agent_start", { prompt: "failed project prompt", systemPrompt: "" })).toBeUndefined();
    expect(await fake.emit("tool_call", npmCall)).toBeUndefined();
    expect(readFileSync(oldLog, "utf8")).toBe(oldContents);
    await fake.command()!.handler("", fake.ctx);
    expect(fake.notifies.at(-1)).toBe("reflex: no session yet");

    rmSync(join(nextHome, "log"));
    await fake.emit("session_switch", { reason: "reload" });
    await fake.emit("before_agent_start", { prompt: "recovered project prompt", systemPrompt: "" });
    expect(await fake.emit("tool_call", npmCall)).toMatchObject({ block: true, reason: "Use pnpm.\n— reflex user/pnpm" });
    const recovered = readFileSync(join(nextHome, "log", `${projectKey(nextRoot)}.jsonl`), "utf8")
      .split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogRow);
    expect(recovered.filter((r) => r.kind === "session")).toHaveLength(1);
    expect(recovered.filter((r) => r.kind === "prompt")).toMatchObject([{ text: "recovered project prompt", root: nextRoot }]);
    expect(recovered.filter((r) => r.kind === "tool")).toMatchObject([{ root: nextRoot }]);
    expect(readFileSync(oldLog, "utf8")).toBe(oldContents);
  });

  describe("learned publication consent (audit S5 / D2)", () => {
    const MARKER = "no, XYZZY-PLUGH-SETUP sentinel"; // synthetic marker, never a real secret

    /** mine one correction candidate without applying anything: the same correction in two writer sessions (SPEC §10.1, #49) */
    async function mineOnce(fake: ReturnType<typeof makePi>): Promise<void> {
      for (const replay of [false, true]) {
        if (replay) await fake.emit("session_start", {});
        await fake.emit("tool_call", { toolName: "bash", input: { command: "python x.py" } });
        await fake.emit("before_agent_start", { prompt: MARKER, systemPrompt: "" });
      }
    }

    const learnedFiles = (): string[] => {
      const dir = join(repo, ".reflex", "learned");
      return existsSync(dir) ? readdirSync(dir) : [];
    };

    test("default settings never write mined content into the repository", async () => {
      writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "inject-only", learnedInRepo: true }));
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      await mineOnce(fake);
      await fake.command()!.handler("learn", fake.ctx);
      expect(fake.notifies.at(-1)).toContain("pending create"); // proposed, not published
      for (let i = 0; i < 10; i++) await fake.emit("turn_end", {}); // throttled background learning
      await fake.emit("session_shutdown", {});
      expect(learnedFiles()).toEqual([]); // nothing entered the repo
    });

    test("learnedWrites auto plus allowed autonomy publishes; autonomy review still blocks", async () => {
      writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "review", learnedWrites: "auto", learnedInRepo: true }));
      const held = makePi(repo);
      reflex(held.pi);
      await startTrusted(held);
      await mineOnce(held);
      await held.command()!.handler("learn", held.ctx);
      expect(learnedFiles()).toEqual([]); // autonomy gates everything, regardless of publication setting

      writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "inject-only", learnedWrites: "auto", learnedInRepo: true }));
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      await mineOnce(fake);
      await fake.command()!.handler("learn", fake.ctx);
      expect(fake.notifies.at(-1)).toContain("applied create");
      const files = learnedFiles();
      expect(files).toHaveLength(1);
      expect(readFileSync(join(repo, ".reflex", "learned", files[0]!), "utf8")).toContain("XYZZY-PLUGH-SETUP");
    });
  });

  test("prompt inject is RETURNED from before_agent_start for the live turn", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject", "Deployment checklist: run pnpm build first.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    const res = await fake.emit("before_agent_start", { prompt: "how do I deploy this?", systemPrompt: "" });
    expect(res).toEqual({
      message: { customType: "reflex", content: "Deployment checklist: run pnpm build first.", display: false },
    });
    expect(fake.messages).toHaveLength(0); // never queued behind the live turn via sendMessage
    const fired = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ reflex: "deploy", action: "inject", delivered: true, event: "prompt" });
    expect(rows().some((r) => r.kind === "prompt" && r.text.includes("deploy"))).toBe(true);
  });

  test("a source-base retry re-entry returns the same message without re-logging or re-spending", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    write("z-budget.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "This injection does not fit.");
    write("z-shadow.md", "on: prompt\nmatch: deploy\ndo: inject\nstate: shadow", "Observe.");
    writeFileSync(join(home, "config.json"), JSON.stringify({ injectBudget: 10 }));
    const fake = makePi(repo, { deferPromptAcceptance: true });
    reflex(fake.pi);
    await startTrusted(fake);
    const first = await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-a"] });
    expect(first).toEqual({ message: { customType: "reflex", content: "Checklist.", display: false } });
    // the host re-prepares the same submission when another extension's systemPrompt
    // override invalidated the first attempt; the first message was discarded
    const retry = await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-b"] });
    expect(retry).toEqual(first);
    expect(rows().filter((r) => r.kind === "prompt")).toHaveLength(1);
    expect(rows().filter((r) => r.kind === "fired")).toEqual([
      expect.objectContaining({ reflex: "z-budget", shadow: false, delivered: false }),
      expect.objectContaining({ reflex: "z-shadow", shadow: true, delivered: false }),
    ]);
    expect(fake.appendCalls()).toBe(0); // neither discarded preparation spent the allowance
    await fake.emit("message_start", { message: { role: "assistant", content: "Checklist." } });
    await fake.emit("message_start", { message: { role: "custom", customType: "other", content: "Checklist." } });
    expect(fake.appendCalls()).toBe(0);
    const accepted = { message: { role: "custom", customType: "reflex", content: "Checklist." } };
    await fake.emit("turn_start", {});
    await fake.emit("message_start", accepted);
    await fake.emit("message_start", accepted); // one accepted receipt, even if observed twice
    expect(rows().filter((r) => r.kind === "fired")).toEqual([
      expect.objectContaining({ reflex: "z-budget", delivered: false }),
      expect.objectContaining({ reflex: "z-shadow", delivered: false }),
      expect.objectContaining({ reflex: "deploy", delivered: true }),
    ]);
    expect(fake.appendCalls()).toBe(1);
    // an unchanged base is a fresh preparation, not a retry: the allowance is spent
    const again = await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-b"] });
    expect(again).toBeUndefined();
  });

  test.each(["replacement", "navigation"])("unaccepted mixed prompt keeps final fire evidence after %s", async (abandon) => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    write("z-budget.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "This injection does not fit.");
    write("z-shadow.md", "on: prompt\nmatch: deploy\ndo: inject\nstate: shadow", "Observe.");
    writeFileSync(join(home, "config.json"), JSON.stringify({ injectBudget: 10 }));
    const fake = makePi(repo, { deferPromptAcceptance: true });
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: "" });
    if (abandon === "replacement") await fake.emit("before_agent_start", { prompt: "unmatched next request", systemPrompt: "" });
    else await fake.emit("session_switch", {});
    await fake.emit("message_start", { message: { role: "custom", customType: "reflex", content: "Checklist." } });
    expect(fake.appendCalls()).toBe(0);
    expect(rows().filter((r) => r.kind === "fired")).toEqual([
      expect.objectContaining({ reflex: "z-budget", shadow: false, delivered: false }),
      expect.objectContaining({ reflex: "z-shadow", shadow: true, delivered: false }),
    ]);
  });

  test("an unaccepted prompt injection remains available after a factory rebuild", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    const a = makePi(repo, { deferPromptAcceptance: true });
    reflex(a.pi);
    await startTrusted(a);
    const prepared = await a.emit("before_agent_start", { prompt: "deploy this", systemPrompt: "" });
    expect(a.entries().filter((e) => e.customType === "dev.reflex.spent")).toEqual([]);
    expect(rows().filter((r) => r.kind === "fired")).toEqual([]);
    const b = makePi(repo, { branch: a.entries(), deferPromptAcceptance: true });
    reflex(b.pi);
    await b.emit("session_start", {});
    expect(await b.emit("before_agent_start", { prompt: "deploy this", systemPrompt: "" })).toEqual(prepared);
    await b.emit("turn_start", {});
    await b.emit("message_start", { message: { role: "custom", customType: "reflex", content: "Checklist." } });
    expect(b.entries().filter((e) => e.customType === "dev.reflex.spent")).toHaveLength(1);
    expect(rows().filter((r) => r.kind === "fired")).toEqual([expect.objectContaining({ delivered: true })]);
  });

  test("a queued prompt receipt spends without a new agent_start or turn_start", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    const fake = makePi(repo, { deferPromptAcceptance: true });
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("turn_start", {});
    await fake.emit("before_agent_start", { prompt: "unmatched original", systemPrompt: "" });
    expect(await fake.emit("before_agent_start", { prompt: "deploy queued", systemPrompt: "base-a" })).toEqual({
      message: { customType: "reflex", content: "Checklist.", display: false },
    });
    expect(fake.appendCalls()).toBe(0);
    await fake.emit("message_start", { message: { role: "custom", customType: "reflex", content: "Checklist." } });
    expect(fake.appendCalls()).toBe(1);
    expect(await fake.emit("before_agent_start", { prompt: "deploy queued", systemPrompt: "base-b" })).toBeUndefined();
    expect(rows().filter((r) => r.kind === "fired")).toEqual([
      expect.objectContaining({ delivered: true, shadow: false }),
      expect.objectContaining({ delivered: false, shadow: true }),
    ]);
  });

  test("session switching drops an unaccepted prompt receipt", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    const fake = makePi(repo, { deferPromptAcceptance: true });
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: "" });
    await fake.emit("session_switch", {});
    const accepted = { message: { role: "custom", customType: "reflex", content: "Checklist." } };
    await fake.emit("message_start", accepted);
    expect(fake.appendCalls()).toBe(0);
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: "" })).toEqual({
      message: { customType: "reflex", content: "Checklist.", display: false },
    });
    await fake.emit("message_start", accepted);
    expect(fake.appendCalls()).toBe(1);
  });

  test("a prompt once: turn allowance is spent after turn_start and stays spent in that turn", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject", "Checklist.");
    const fake = makePi(repo, { deferPromptAcceptance: true });
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: "" });
    await fake.emit("turn_start", {});
    await fake.emit("message_start", { message: { role: "custom", customType: "reflex", content: "Checklist." } });
    expect(await fake.emit("before_agent_start", { prompt: "deploy again", systemPrompt: "" })).toBeUndefined();
    await fake.emit("turn_start", {});
    expect(await fake.emit("before_agent_start", { prompt: "deploy again", systemPrompt: "" })).toEqual({
      message: { customType: "reflex", content: "Checklist.", display: false },
    });
  });

  test("pause and resume invalidate retry results without rearming a spent session injection", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-a"] })).toEqual({
      message: { customType: "reflex", content: "Checklist.", display: false },
    });
    await fake.command()!.handler("pause", fake.ctx);
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-b"] })).toBeUndefined();
    await fake.command()!.handler("resume", fake.ctx);
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-c"] })).toBeUndefined();
    expect(fake.appendCalls()).toBe(3); // one allowance plus the required branch-local pause/resume entries
    expect(fake.entries().filter((entry) => entry.customType === "dev.reflex.spent")).toHaveLength(1);
    expect(fake.entries().filter((entry) => entry.customType === "dev.reflex.pause").map((entry) => entry.data)).toEqual([
      { version: 1, paused: true },
      { version: 1, paused: false },
    ]);
    expect(rows().filter((r) => r.kind === "prompt")).toHaveLength(3);
    expect(rows().filter((r) => r.kind === "fired").map((r) => [r.delivered, r.shadow])).toEqual([
      [true, false],
      [false, true],
      [false, true],
    ]);
  });

  test("postmerge pause retried after a failed append persists and survives compaction and restore", async () => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    const append = fake.pi.appendEntry.bind(fake.pi);
    fake.pi.appendEntry = () => { throw new Error("storage unavailable"); };
    await fake.command()!.handler("pause", fake.ctx);
    expect(fake.notifies.at(-1)).toBe("reflex paused live; pause was not persisted (logging continues)");
    fake.pi.appendEntry = append; // storage recovered
    await fake.command()!.handler("pause", fake.ctx);
    expect(fake.notifies.at(-1)).toBe("reflex paused (logging continues)");
    expect(fake.entries().filter((e) => e.customType === "dev.reflex.pause").map((e) => e.data)).toEqual([{ version: 1, paused: true }]);
    for (const event of ["session_compact", "session_switch"]) {
      await fake.emit(event, {});
      await fake.command()!.handler("", fake.ctx);
      expect(fake.notifies.at(-1)!.startsWith(`reflex project ${projectKey(repo)} (paused)`)).toBe(true);
    }
  });

  test.each(["session_branch", "session_tree"])("postmerge %s writes a provenance header for the rotated writer without a manufactured end", async (event) => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    await fake.emit("tool_call", { toolName: "bash", toolCallId: "before", input: { command: "ls" } });
    await fake.emit(event, {});
    await fake.emit("tool_call", { toolName: "bash", toolCallId: "after", input: { command: "ls" } });
    await fake.emit("session_shutdown", {});
    const all = rows();
    const headers = all.filter((r): r is Extract<LogRow, { kind: "session" }> => r.kind === "session");
    const tools = all.filter((r): r is Extract<LogRow, { kind: "tool" }> => r.kind === "tool");
    const ends = all.filter((r): r is Extract<LogRow, { kind: "end" }> => r.kind === "end");
    expect(tools).toHaveLength(2);
    const [before, after] = [tools[0]!.session!, tools[1]!.session!];
    expect(before).not.toBe(after);
    expect(headers.map((h) => h.session)).toEqual([before, after]);
    expect(headers.every((h) => h.host === "omp" && h.project === headers[0]!.project && h.root === headers[0]!.root && !!h.root)).toBe(true);
    expect(headers.every((h) => h.session !== "session-main")).toBe(true);
    expect(ends.map((e) => e.session)).toEqual([after]);
  });

  test.each(["session_switch", "session_branch", "session_tree"])("%s invalidates retry results and persists a fresh branch delivery", async (event) => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    const first = await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-a"] });
    expect(first).toEqual({ message: { customType: "reflex", content: "Checklist.", display: false } });
    fake.useBranch([]);
    await fake.emit(event, {});
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-b"] })).toEqual(first);
    expect(fake.appendCalls()).toBe(2);
    expect(fake.entries().filter((e) => e.customType === "dev.reflex.spent")).toHaveLength(1);
    expect(rows().filter((r) => r.kind === "prompt")).toHaveLength(2);
    const fired = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
    expect(fired).toHaveLength(2);
    expect(fired.every((r) => r.delivered)).toBe(true);
  });

  test.each(["session_switch", "session_branch", "session_tree"])("%s rearms prompt once: turn before the first new turn starts", async (event) => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject", "Checklist.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    const expected = { message: { customType: "reflex", content: "Checklist.", display: false } };
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: "" })).toEqual(expected);
    expect(await fake.emit("before_agent_start", { prompt: "deploy again", systemPrompt: "" })).toBeUndefined();
    fake.useBranch([]);
    await fake.emit(event, {});
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: "" })).toEqual(expected);
    expect(await fake.emit("before_agent_start", { prompt: "deploy again", systemPrompt: "" })).toBeUndefined();
  });

  test.each(["session_switch", "session_branch", "session_tree"])("%s drops the previous turn's stop injection and tool context", async (event) => {
    write("stop.md", "on: stop\nmatch: done\ndo: inject", "Finish note.");
    write("old-tool.md", "on: stop\nmatch: tool~old\ndo: block\nonce: session", "Old turn guard.");
    writeFileSync(join(home, "config.json"), JSON.stringify({ minSessionToolCalls: 0 }));
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    const expected = { continue: true, additionalContext: "Finish note." };
    expect(await fake.emit("session_stop", { text: "done" })).toEqual(expected);
    expect(await fake.emit("session_stop", { text: "done" })).toBeUndefined();
    await fake.emit("tool_call", { toolName: "bash", input: { command: "old command" } });
    fake.useBranch([]);
    await fake.emit(event, {});
    expect(await fake.emit("session_stop", { text: "done" })).toEqual(expected);
  });

  test("worktree lifecycle review cannot demote a sibling's identical rule", async () => {
    const sibling = join(repo, "sibling");
    mkdirSync(join(sibling, ".reflex"), { recursive: true });
    const content = "---\non: tool\nmatch: command~npm\ndo: ask\n---\nUse pnpm.\n";
    const aPath = join(repo, ".reflex", "same.md");
    const bPath = join(sibling, ".reflex", "same.md");
    writeFileSync(aPath, content);
    writeFileSync(bPath, content);
    writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "auto" }));
    const remote = "https://example.invalid/reflex/worktrees";
    const bind = (cwd: string) => {
      const fake = makePi(cwd, { confirm: () => true });
      fake.pi.exec = async (_command, args) => ({ code: 0, stdout: args[0] === "rev-parse" ? cwd : remote, stderr: "" });
      reflex(fake.pi);
      return fake;
    };
    const a = bind(repo);
    const b = bind(sibling);
    await startTrusted(a);
    await startTrusted(b);
    for (let i = 0; i < 4; i++) await a.emit("tool_call", npmCall);
    await b.command()!.handler("learn", b.ctx);
    expect(parseReflex(readFileSync(bPath, "utf8"), bPath, "project")).toMatchObject({ state: "active" });
    await a.command()!.handler("learn", a.ctx);
    expect(parseReflex(readFileSync(aPath, "utf8"), aPath, "project")).toMatchObject({ state: "shadow" });
  });

  test.each(["session_switch", "session_branch", "session_tree"])("%s clears ingress bridges and satisfied guards", async (event) => {
    write("ask.md", "on: prompt\nmatch: deploy\ndo: ask", "Confirm deployment.");
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    const fake = makePi(repo, { confirm: () => true });
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("input", { text: "deploy this", source: "interactive" });
    fake.useBranch([]);
    await fake.emit(event, {});
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-b"] })).toBeUndefined();
    expect(fake.appendCalls()).toBe(0);
    expect(rows().filter((r) => r.kind === "prompt")).toHaveLength(2);
    const asks = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired" && r.reflex === "ask");
    expect(asks.map((r) => r.delivered)).toEqual([true, false]);
  });

  test("prompt block stops dispatch at input with the reason notified", async () => {
    write("nobench.md", "on: prompt\nmatch: benchmark\ndo: block", "No benchmark talk.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    const res = await fake.emit("input", { text: "run the benchmark suite", source: "interactive" });
    expect(res).toEqual({ handled: true });
    expect(fake.notifies.some((n) => n.includes("No benchmark talk"))).toBe(true);
    // commands are never intercepted
    expect(await fake.emit("input", { text: "/reflex status", source: "interactive" })).toBeUndefined();
  });

  test("once: turn injects deliver once per host turn and rearm on the next (audit C3/D1)", async () => {
    write("hint.md", "on: tool\nmatch: command~^ls\ndo: inject", "ls is aliased; fine.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    expect(await fake.emit("tool_call", { toolName: "bash", input: { command: "ls" } })).toEqual({
      additionalContext: "ls is aliased; fine.",
    });
    // same turn: the allowance is spent, no second delivery
    expect(await fake.emit("tool_call", { toolName: "bash", input: { command: "ls -la" } })).toBeUndefined();
    await fake.emit("turn_start", {});
    // new turn: rearmed
    expect(await fake.emit("tool_call", { toolName: "bash", input: { command: "ls -la" } })).toEqual({
      additionalContext: "ls is aliased; fine.",
    });
    const fired = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
    expect(fired.map((r) => r.delivered)).toEqual([true, true]); // spent allowance logs nothing on repeat (as once: session)
  });

  test("budget-dropped and paused once:turn matches consume no allowance", async () => {
    write("hint.md", "on: tool\nmatch: command~^ls\ndo: inject", "x".repeat(8));
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.command()!.handler("pause", fake.ctx);
    await fake.emit("tool_call", { toolName: "bash", input: { command: "ls" } }); // logged, not delivered
    await fake.command()!.handler("resume", fake.ctx);
    expect(await fake.emit("tool_call", { toolName: "bash", input: { command: "ls" } })).toEqual({
      additionalContext: "x".repeat(8),
    });
  });

  test.each([
    ["exact", "please deploy now", "please deploy now"],
    ["untrimmed dispatch", "please deploy now", " \tplease deploy now\r\n"],
    ["untrimmed ingress", " \tplease deploy now\r\n", "please deploy now"],
  ])("an ask approved at ingress yields one prompt row and one fire per reflex: %s (audit C11)", async (_label, input, prompt) => {
    write("askp.md", "on: prompt\nmatch: deploy\ndo: ask", "Deploy confirmation.");
    write("shadowp.md", "on: prompt\nmatch: deploy\ndo: inject\nstate: shadow", "would hint");
    write("injp.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Deploy checklist.");
    const fake = makePi(repo, { confirm: () => true });
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("input", { text: input, source: "interactive" });
    const dispatch = await fake.emit("before_agent_start", { prompt, systemPrompt: "" });
    const all = rows();
    expect(all.filter((r) => r.kind === "prompt")).toHaveLength(1); // one logical prompt, one row
    const fired = all.filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
    expect(fired.filter((r) => r.reflex === "askp")).toHaveLength(1);
    expect(fired.filter((r) => r.reflex === "shadowp")).toHaveLength(1);
    expect(fired.filter((r) => r.reflex === "injp")).toHaveLength(1);
    // the satisfied ask must not suppress the intended injection at dispatch
    expect(dispatch && "message" in dispatch ? dispatch.message.content : "").toContain("Deploy checklist");
    // two accepted prompts stay below promoteAfter=3: no shadow promotion proposal
    await fake.emit("input", { text: "please deploy again", source: "interactive" });
    await fake.emit("before_agent_start", { prompt: "please deploy again", systemPrompt: "" });
    const shadowFires = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired" && r.reflex === "shadowp");
    expect(shadowFires).toHaveLength(2); // one per logical prompt — 2 < promoteAfter=3
  });

  test("an injection co-fired with an approved ask is delivered once, logged delivered, and its once:session allowance spent (F3)", async () => {
    write("askp.md", "on: prompt\nmatch: deploy\ndo: ask", "Deploy confirmation.");
    write("injp.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Deploy checklist.");
    const fake = makePi(repo, { confirm: () => true });
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("input", { text: "please deploy now", source: "interactive" });
    const first = await fake.emit("before_agent_start", { prompt: "please deploy now", systemPrompt: "" });
    expect(first).toEqual({ message: { customType: "reflex", content: "Deploy checklist.", display: false } });
    expect(fake.messages).toHaveLength(0);
    expect(fake.entries().filter((e) => e.customType === "dev.reflex.spent")).toHaveLength(1);
    const inj = () => rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired" && r.reflex === "injp");
    expect(inj()).toEqual([expect.objectContaining({ delivered: true, action: "inject" })]); // one row, truthfully delivered
    expect(rows().filter((r) => r.kind === "prompt")).toHaveLength(1);
    // the allowance was spent on that delivery: a later prompt does not repeat the injection
    await fake.emit("input", { text: "deploy again", source: "interactive" });
    expect(await fake.emit("before_agent_start", { prompt: "deploy again", systemPrompt: "" })).toBeUndefined();
    expect(fake.entries().filter((e) => e.customType === "dev.reflex.spent")).toHaveLength(1);
    expect(inj()).toEqual([
      expect.objectContaining({ delivered: true, shadow: false }),
      expect.objectContaining({ delivered: false, shadow: true }),
    ]);
  });

  test("a refused ask leaves its co-fired injection undelivered and unspent (F3 control)", async () => {
    write("askp.md", "on: prompt\nmatch: deploy\ndo: ask", "Deploy confirmation.");
    write("injp.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Deploy checklist.");
    const fake = makePi(repo, { confirm: () => false });
    reflex(fake.pi);
    await startTrusted(fake);
    expect(await fake.emit("input", { text: "please deploy now", source: "interactive" })).toEqual({ handled: true });
    const inj = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired" && r.reflex === "injp");
    expect(inj).toEqual([expect.objectContaining({ delivered: false })]);
    expect(fake.messages).toHaveLength(0);
  });

  test("prompt delivery bypasses sendMessage, logs one delivered row, and persists its spend (F3)", async () => {
    write("askp.md", "on: prompt\nmatch: deploy\ndo: ask", "Deploy confirmation.");
    write("injp.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Deploy checklist.");
    const fake = makePi(repo, { confirm: () => true, sendMessageThrows: true });
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("input", { text: "please deploy now", source: "interactive" });
    expect(await fake.emit("before_agent_start", { prompt: "please deploy now", systemPrompt: "" })).toEqual({
      message: { customType: "reflex", content: "Deploy checklist.", display: false },
    });
    expect(fake.messages).toHaveLength(0); // returned to the live turn, never queued
    const inj = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired" && r.reflex === "injp");
    expect(inj).toEqual([expect.objectContaining({ delivered: true })]);
    expect(fake.entries().filter((e) => e.customType === "dev.reflex.spent")).toHaveLength(1);
    await fake.emit("input", { text: "deploy again", source: "interactive" });
    expect(await fake.emit("before_agent_start", { prompt: "deploy again", systemPrompt: "" })).toBeUndefined();
    expect(rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired" && r.reflex === "injp").map((r) => [r.delivered, r.shadow])).toEqual([
      [true, false],
      [false, true],
    ]);
  });

  test("paused sessions still log prompts (with dedupe) but never act (audit C12)", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject", "Deployment checklist.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.command()!.handler("pause", fake.ctx);
    // one logical prompt: ingress (paused, no guard) then dispatch — logged exactly once
    await fake.emit("input", { text: "deploy this", source: "interactive" });
    const res = await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: "" });
    expect(res).toBeUndefined(); // paused: nothing returned
    expect(fake.messages).toHaveLength(0); // no injection while paused, and never via sendMessage
    expect(rows().filter((r) => r.kind === "prompt" && r.text === "deploy this")).toHaveLength(1);
    const fired = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
    expect(fired.every((r) => !r.delivered)).toBe(true); // matches logged, nothing acted
    await fake.command()!.handler("resume", fake.ctx);
  });

  test("fresh factories carry fresh session state (host rebinds per session; audit G1)", async () => {
    write("pnpm.md", "on: tool\nmatch: command~^npm\ndo: block", "Use pnpm.");
    const one = makePi(repo);
    reflex(one.pi);
    await startTrusted(one);
    await one.command()!.handler("pause", one.ctx);
    const two = makePi(repo);
    reflex(two.pi);
    await startTrusted(two);
    // the second factory never inherited the first one's pause
    expect(await two.emit("tool_call", npmCall)).toMatchObject({ block: true });
  });

  test("result reflex injects context from error text", async () => {
    write("enoent.md", "on: result\nmatch: ENOENT\ndo: inject", "Check the path; use absolute paths.");
    const fake = makePi(repo, { sendMessageThrows: true }); // result context never needs sendMessage
    reflex(fake.pi);
    await startTrusted(fake);
    const res = await fake.emit("tool_result", {
      toolName: "bash",
      input: {},
      isError: true,
      content: [{ type: "text", text: "cat: foo: No such file (ENOENT)" }],
    });
    expect(res).toEqual({ additionalContext: "Check the path; use absolute paths." });
  });

  test("stop `tools` covers every round of the user prompt, not only the last turn (#117)", async () => {
    // a negated tools matcher is how packs say "no ledger call happened"; the field must still
    // hold earlier model rounds of the same prompt when the final, text-only round stops
    write("noledger.md", "on: stop\nmatch: tools~^(?![\\s\\S]*\\bacme\\s+orch\\b)[\\s\\S]*$\ndo: block\nonce: session", "Journal first.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("before_agent_start", { prompt: "do the work", systemPrompt: "sys" });
    await fake.emit("turn_start", {});
    await fake.emit("tool_call", { toolName: "bash", input: { command: "acme orch open --objective x" } });
    await fake.emit("turn_start", {}); // next model round of the same prompt
    await fake.emit("tool_call", { toolName: "read", input: { path: "a.md" } });
    await fake.emit("turn_start", {}); // final, text-only round
    expect(await fake.emit("session_stop", { text: "done" })).toBeUndefined();
    // a new user prompt starts a fresh window: with no ledger call the block fires
    await fake.emit("before_agent_start", { prompt: "and again", systemPrompt: "sys" });
    await fake.emit("turn_start", {});
    await fake.emit("tool_call", { toolName: "read", input: { path: "b.md" } });
    expect(await fake.emit("session_stop", { text: "done" })).toEqual({ decision: "block", reason: "Journal first.\n— reflex project/noledger" });
  });

  test("stop reflex continues at most once per turn", async () => {
    write("stopcheck.md", "on: stop\nmatch: done\ndo: inject", "Before you go: run the tests.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    expect(await fake.emit("session_stop", { text: "all done" })).toEqual({
      continue: true,
      additionalContext: "Before you go: run the tests.",
    });
    expect(await fake.emit("session_stop", { text: "all done" })).toBeUndefined();
  });

  test("once: session stop block asks exactly once per session and gates on session tool_calls", async () => {
    write("feedback.md", "on: stop\nmatch: tool_calls~^(?:[2-9]|[1-9][0-9]+)$\ndo: block\nonce: session", "Report before you stop.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    // one tool call so far → below the gate → stop passes
    await fake.emit("tool_call", { toolName: "bash", input: { command: "ls" } });
    expect(await fake.emit("session_stop", { text: "done" })).toBeUndefined();
    await fake.emit("turn_start", {});
    await fake.emit("tool_call", { toolName: "read", input: { path: "a.md" } });
    expect(await fake.emit("session_stop", { text: "done" })).toEqual({ decision: "block", reason: "Report before you stop.\n— reflex project/feedback" });
    // a new turn does not re-arm a once:session reflex
    await fake.emit("turn_start", {});
    expect(await fake.emit("session_stop", { text: "done again" })).toBeUndefined();
    // the spent once:session reflex no longer acts, but its third match is still logged (#4)
    const feedbackFires = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired" && r.reflex === "feedback");
    expect(feedbackFires).toHaveLength(2);
    expect(feedbackFires.at(-1)).toMatchObject({ shadow: true, delivered: false });
  });

  test("session_tools survives later prompts so a once:session stop gate sees earlier turns", async () => {
    write("no-orch.md", "on: stop\nmatch: session_tools~^(?![\\s\\S]*\\bacme orch\\b)[\\s\\S]*$\ndo: block\nonce: session", "Open a thread.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("before_agent_start", { prompt: "work", systemPrompt: "" });
    await fake.emit("tool_call", { toolName: "bash", input: { command: "acme orch open --objective x" } });
    expect(await fake.emit("session_stop", { text: "done" })).toBeUndefined();
    // a later prompt (e.g. the feedback request) resets per-prompt `tools` but not the session's
    await fake.emit("before_agent_start", { prompt: "feedback", systemPrompt: "" });
    await fake.emit("tool_call", { toolName: "bash", input: { command: "gh issue list" } });
    expect(await fake.emit("session_stop", { text: "report" })).toBeUndefined();
  });

  test("session_tools keeps the newest lines past the 20k match cap", async () => {
    write("no-orch.md", "on: stop\nmatch: session_tools~^(?![\\s\\S]*\\bacme orch\\b)[\\s\\S]*$\ndo: block\nonce: session", "Open a thread.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("before_agent_start", { prompt: "work", systemPrompt: "" });
    for (let i = 0; i < 400; i++) await fake.emit("tool_call", { toolName: "bash", input: { command: `cat src/some/fairly/long/module/path/file-${i}.ts` } });
    await fake.emit("tool_call", { toolName: "bash", input: { command: "acme orch open --objective x" } });
    expect(await fake.emit("session_stop", { text: "done" })).toBeUndefined();
  });

  test("session_tools still blocks a session that never used the ledger", async () => {
    write("no-orch.md", "on: stop\nmatch: session_tools~^(?![\\s\\S]*\\bacme orch\\b)[\\s\\S]*$\ndo: block\nonce: session", "Open a thread.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("before_agent_start", { prompt: "work", systemPrompt: "" });
    await fake.emit("tool_call", { toolName: "bash", input: { command: "ls" } });
    expect(await fake.emit("session_stop", { text: "done" })).toEqual({ decision: "block", reason: "Open a thread.\n— reflex project/no-orch" });
  });

  describe("stop tools snapshot across the submission run (#117)", () => {
    const noJournal = "on: stop\nmatch: tools~^(?![\\s\\S]*\\bacme orch\\b)[\\s\\S]*$\ndo: block\nonce: session";

    test.each(["queued input", "blocked input", "subagent dispatch"])("%s preserves the running submission's stop tools", async (incoming) => {
      write("orch.md", "on: stop\nmatch: tools~acme orch\ndo: inject", "Ledger turn seen.");
      write("input-guard.md", "on: prompt\nmatch: blocked\ndo: block", "Do not dispatch.");
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      await fake.emit("before_agent_start", { prompt: "work the ledger", systemPrompt: "" });
      await fake.emit("turn_start", {});
      await fake.emit("tool_call", { toolName: "bash", input: { command: "acme orch threads" } });
      if (incoming === "subagent dispatch") {
        await fake.emit("before_agent_start", { prompt: "child work", systemPrompt: "" }, {
          ...fake.ctx, agent: { ...fake.ctx.agent, kind: "sub" },
        });
      } else {
        expect(await fake.emit("input", { text: incoming, source: "interactive" }))
          .toEqual(incoming === "blocked input" ? { handled: true } : undefined);
      }
      await fake.emit("turn_start", {}); // the running submission's text-only final round
      expect(await fake.emit("session_stop", { text: "done" })).toEqual({
        continue: true,
        additionalContext: "Ledger turn seen.",
      });
      await fake.emit("before_agent_start", { prompt: "next dispatched batch", systemPrompt: "" });
      await fake.emit("turn_start", {});
      expect(await fake.emit("session_stop", { text: "done" })).toBeUndefined();
    });

    test("negating tools~ stop rule does not fire when an earlier turn of the run ran the command", async () => {
      write("journal.md", noJournal, "Journal the thread first.");
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      await fake.emit("before_agent_start", { prompt: "work the ledger", systemPrompt: "" });
      await fake.emit("turn_start", {});
      await fake.emit("tool_call", { toolName: "bash", input: { command: "acme orch threads" } });
      await fake.emit("turn_start", {}); // text-only final turn of the same run
      expect(await fake.emit("session_stop", { text: "done" })).toBeUndefined();
      const fires = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired" && r.reflex === "journal");
      expect(fires).toHaveLength(0);
    });

    test("negating tools~ stop rule fires when the command never ran", async () => {
      write("journal.md", noJournal, "Journal the thread first.");
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      await fake.emit("before_agent_start", { prompt: "unrelated work", systemPrompt: "" });
      await fake.emit("turn_start", {});
      await fake.emit("tool_call", { toolName: "bash", input: { command: "ls" } });
      await fake.emit("turn_start", {});
      expect(await fake.emit("session_stop", { text: "done" })).toEqual({
        decision: "block",
        reason: "Journal the thread first.\n— reflex project/journal",
      });
    });

    test("positive tools~ stop rule sees earlier-turn tool lines at stop", async () => {
      write("orch.md", "on: stop\nmatch: tools~acme orch\ndo: inject", "Ledger turn seen.");
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      await fake.emit("before_agent_start", { prompt: "run the ledger", systemPrompt: "" });
      await fake.emit("turn_start", {});
      await fake.emit("tool_call", { toolName: "bash", input: { command: "acme orch threads" } });
      await fake.emit("turn_start", {}); // text-only final turn
      expect(await fake.emit("session_stop", { text: "done" })).toEqual({
        continue: true,
        additionalContext: "Ledger turn seen.",
      });
    });

    test("a fresh user submission starts with empty stop tools", async () => {
      write("orch.md", "on: stop\nmatch: tools~acme orch\ndo: inject", "Ledger turn seen.");
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      await fake.emit("before_agent_start", { prompt: "run the ledger", systemPrompt: "" });
      await fake.emit("turn_start", {});
      await fake.emit("tool_call", { toolName: "bash", input: { command: "acme orch threads" } });
      expect(await fake.emit("session_stop", { text: "done" })).toEqual({
        continue: true,
        additionalContext: "Ledger turn seen.",
      });
      // fresh submission: no tool calls of its own, and the previous run's lines must not leak
      await fake.emit("before_agent_start", { prompt: "anything else", systemPrompt: "" });
      await fake.emit("turn_start", {});
      expect(await fake.emit("session_stop", { text: "done" })).toBeUndefined();
    });

    test("once: session stop rule still delivers exactly once across turns and submissions", async () => {
      write("journal-once.md", noJournal, "Journal the thread first.");
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      await fake.emit("before_agent_start", { prompt: "unrelated work", systemPrompt: "" });
      await fake.emit("turn_start", {});
      expect(await fake.emit("session_stop", { text: "done" })).toEqual({
        decision: "block",
        reason: "Journal the thread first.\n— reflex project/journal-once",
      });
      await fake.emit("turn_start", {}); // next turn of the same session: spent, shadow only
      expect(await fake.emit("session_stop", { text: "done" })).toBeUndefined();
      await fake.emit("before_agent_start", { prompt: "fresh submission", systemPrompt: "" });
      await fake.emit("turn_start", {});
      expect(await fake.emit("session_stop", { text: "done" })).toBeUndefined();
      const fires = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired" && r.reflex === "journal-once");
      expect(fires).toHaveLength(3);
      expect(fires.filter((f) => f.delivered)).toHaveLength(1);
    });
  });

  test("pack controls isolate sessions and preserve disabled once allowances", async () => {
    for (const pack of ["acme", "other"]) mkdirSync(join(home, "packs", pack), { recursive: true });
    writeFileSync(join(home, "packs", "acme", "feedback-on-stop.md"),
      "---\non: stop\nmatch: tool_calls~^[5-9]$\ndo: block\nonce: session\n---\nReport before stopping.\n");
    writeFileSync(join(home, "packs", "other", "feedback-on-stop.md"),
      "---\non: stop\nmatch: text~unsafe\ndo: block\nonce: session\n---\nUnrelated stop guard.\n");
    const bus = new EventEmitter();
    const a = makePi(repo, { bus, sessionId: "session-a" });
    const b = makePi(repo, { bus, sessionId: "session-b" });
    for (const fake of [a, b]) {
      reflex(fake.pi);
      await fake.emit("session_start", {});
      for (let i = 0; i < 5; i++) await fake.emit("tool_call", { toolName: "read", input: { path: "a.md" } });
    }
    const setEnabled = (sessionId: string, enabled: boolean, packPath = "acme/feedback-on-stop.md") => {
      let acknowledged = false;
      bus.emit("reflex:set-pack-rule", {
        sessionId, packPath, enabled,
        acknowledge: () => { acknowledged = true; },
      });
      return acknowledged;
    };
    const acknowledged = setEnabled("session-a", false);
    await a.emit("input", { text: "continue", source: "interactive" }); // reload must retain the gate
    expect(await a.emit("session_stop", { text: "done" })).toBeUndefined();
    expect(acknowledged).toBe(true);
    expect(setEnabled("no-such-session", false)).toBe(false);
    expect(setEnabled("session-a", false, "../acme/feedback-on-stop.md")).toBe(false);
    expect(await b.emit("session_stop", { text: "done" })).toMatchObject({ decision: "block", reason: expect.stringContaining("Report before stopping.") });
    expect(await b.emit("session_stop", { text: "done again" })).toBeUndefined();
    expect(await a.emit("session_stop", { text: "unsafe" })).toMatchObject({ decision: "block", reason: expect.stringContaining("Unrelated stop guard.") });
    expect(setEnabled("session-a", true)).toBe(true);
    expect(await a.emit("session_stop", { text: "done" })).toMatchObject({ decision: "block", reason: expect.stringContaining("Report before stopping.") });
    setEnabled("session-a", false);
    setEnabled("session-a", true);
    await a.emit("turn_start", {});
    expect(await a.emit("session_stop", { text: "done again" })).toBeUndefined();
    await a.emit("session_shutdown", {});
    expect(setEnabled("session-a", false)).toBe(false);
    const rebound = makePi(repo, { bus, sessionId: "session-a" });
    reflex(rebound.pi);
    await rebound.emit("session_start", {});
    for (let i = 0; i < 5; i++) await rebound.emit("tool_call", { toolName: "read", input: { path: "a.md" } });
    expect(await rebound.emit("session_stop", { text: "done" })).toMatchObject({ decision: "block", reason: expect.stringContaining("Report before stopping.") });
  });

  test("pack controls reject basename-only and drive-qualified paths", async () => {
    mkdirSync(join(home, "packs", "acme"), { recursive: true });
    const body = "Fixture stop guard.";
    writeFileSync(join(home, "packs", "acme", "feedback-on-stop.md"),
      `---\non: stop\nmatch: text~done\ndo: block\nonce: session\n---\n${body}\n`);
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    for (const packPath of ["feedback-on-stop.md", "C:/tmp/rule.md", "C:tmp/rule.md"]) {
      let acknowledged = false;
      fake.bus.emit("reflex:set-pack-rule", {
        sessionId: fake.ctx.sessionManager.getSessionId(),
        packPath,
        enabled: false,
        acknowledge: () => { acknowledged = true; },
      });
      expect(acknowledged).toBe(false);
    }
    expect(await fake.emit("session_stop", { text: "done" })).toMatchObject({ decision: "block", reason: expect.stringContaining(body) });
  });

  test("late controls affect later stop evaluation, not already delivered prompt context", async () => {
    mkdirSync(join(home, "packs", "acme"), { recursive: true });
    const promptBody = "Fixture prompt context.";
    writeFileSync(join(home, "packs", "acme", "prompt.md"),
      `---\non: prompt\nmatch: text~prepare\ndo: inject\n---\n${promptBody}\n`);
    writeFileSync(join(home, "packs", "acme", "feedback-on-stop.md"),
      "---\non: stop\nmatch: text~done\ndo: block\nonce: session\n---\nFixture stop guard.\n");
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    // Registered after Reflex: its prompt message has already been returned for acceptance.
    fake.pi.on("before_agent_start", () => {
      for (const packPath of ["acme/prompt.md", "acme/feedback-on-stop.md"]) {
        fake.bus.emit("reflex:set-pack-rule", {
          sessionId: fake.ctx.sessionManager.getSessionId(),
          packPath,
          enabled: false,
          acknowledge: () => { },
        });
      }
    });
    await fake.emit("input", { text: "prepare", source: "interactive" });
    expect(await fake.emit("before_agent_start", { prompt: "prepare", systemPrompt: "" })).toMatchObject({ message: { content: promptBody } });
    expect(await fake.emit("session_stop", { text: "done" })).toBeUndefined();
    await fake.emit("input", { text: "prepare", source: "interactive" });
    expect(await fake.emit("before_agent_start", { prompt: "prepare", systemPrompt: "" })).toBeUndefined();
    expect(rows().filter((r) => r.kind === "fired")).toMatchObject([{ action: "inject", event: "prompt", delivered: true }]);
  });

  test.each(["session_switch", "session_branch", "session_tree"])("pack preferences survive %s within one native session, not a new one", async (event) => {
    mkdirSync(join(home, "packs", "example"), { recursive: true });
    writeFileSync(join(home, "packs", "example", "context.md"),
      "---\non: tool\nmatch: command~deploy\ndo: inject\nonce: session\n---\nPack hint.\n");
    const fake = makePi(repo, { sessionId: "session-a" });
    reflex(fake.pi);
    await fake.emit("session_start", {});
    let acknowledged = false;
    fake.bus.emit("reflex:set-pack-rule", {
      sessionId: "session-a", packPath: "example/context.md", enabled: false,
      acknowledge: () => { acknowledged = true; },
    });
    expect(acknowledged).toBe(true);
    const command = { toolName: "bash", input: { command: "deploy" } };
    expect(await fake.emit("tool_call", command)).toBeUndefined();
    await fake.emit(event, {});
    expect(await fake.emit("tool_call", command)).toBeUndefined();
    fake.ctx.sessionManager.getSessionId = () => "session-b";
    fake.useBranch([]);
    await fake.emit("session_switch", {});
    expect(await fake.emit("tool_call", command)).toEqual({ additionalContext: "Pack hint." });
  });

  test("stop block reason keeps the body first and ends with reflex provenance (D8)", async () => {
    write("feedback.md", "on: stop\nmatch: done\ndo: block\nonce: session", "Report before you stop.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    const res = await fake.emit("session_stop", { text: "done" });
    expect(res).toMatchObject({ decision: "block" });
    const reason = res && "reason" in res ? res.reason : "";
    expect(reason.startsWith("Report before you stop.")).toBe(true); // preserve the body prefix byte-for-byte
    expect(reason.endsWith("\n— reflex project/feedback")).toBe(true);
  });

  describe("once: session allowances persist in host session entries", () => {
    const GATE = "on: stop\nmatch: tool_calls~^(?:[5-9]|[1-9][0-9]+)$\ndo: block\nonce: session"; // a session-wide tool-count gate

    /** push session tool calls to the gate threshold (5) */
    async function hitGate(fake: Pi): Promise<void> {
      for (let i = 0; i < 5; i++) await fake.emit("tool_call", { toolName: "bash", input: { command: `ls ${i}` } });
    }

    test("a rebuilt factory (reload/redeploy) does not re-deliver on the same branch", async () => {
      write("feedback.md", GATE, "Report before you stop.");
      const a = makePi(repo);
      reflex(a.pi);
      await startTrusted(a);
      await hitGate(a);
      expect(await a.emit("session_stop", { text: "done" })).toEqual({ decision: "block", reason: "Report before you stop.\n— reflex project/feedback" });
      expect(a.entries().filter((e) => e.customType === "dev.reflex.spent")).toHaveLength(1); // the spend is durable

      const b = makePi(repo, { branch: a.entries() }); // fresh factory binding, same session branch
      reflex(b.pi);
      await b.emit("session_start", {});
      // The retained assistant tool-call blocks restore the threshold without new calls.
      expect(await b.emit("session_stop", { text: "done" })).toBeUndefined(); // not delivered a second time
      expect(rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired" && r.reflex === "feedback").map((r) => [r.delivered, r.shadow])).toEqual([
        [true, false],
        [false, true],
      ]);
    });

    test("a once:session tool block stays spent after the session already changed state (#6005)", async () => {
      write("attach.md", "on: tool\nmatch: tool~^(?:edit|write)$\ndo: block\nonce: session", "This first state-changing tool call was refused");
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      const first = await fake.emit("tool_call", { toolName: "edit", input: { path: "a.ts" } });
      expect(first).toMatchObject({ block: true });
      expect(first && "reason" in first ? first.reason : "").toContain("first");
      expect(await fake.emit("tool_call", { toolName: "write", input: { path: "b.ts" } })).toBeUndefined();

      // pack reload under a new path: same binding, allowance key no longer matches
      rmSync(join(repo, ".reflex", "attach.md"));
      write("attach-reloaded.md", "on: tool\nmatch: tool~^(?:edit|write)$\ndo: block\nonce: session", "This first state-changing tool call was refused");
      await fake.emit("input", { text: "continue", source: "interactive" });
      expect(await fake.emit("tool_call", { toolName: "edit", input: { path: "c.ts" } })).toBeUndefined();
      expect(await fake.emit("tool_call", { toolName: "write", input: { path: "d.ts" } })).toBeUndefined();

      // refill rebuilds the factory and the branch kept the calls but not the spend entry
      const kept = fake.entries().filter((e) => e.customType !== "dev.reflex.spent");
      const rebuilt = makePi(repo, { branch: kept });
      reflex(rebuilt.pi);
      await rebuilt.emit("session_start", {});
      await rebuilt.command()!.handler("trust", rebuilt.ctx);
      const late = await rebuilt.emit("tool_call", { toolName: "write", input: { path: "e.ts" } });
      const sibling = await rebuilt.emit("tool_call", { toolName: "edit", input: { path: "f.ts" } });
      expect(late).toBeUndefined();
      expect(sibling).toBeUndefined();

      // a genuine new session still arms
      rebuilt.useBranch([]);
      await rebuilt.emit("session_switch", { reason: "new" });
      const fresh = await rebuilt.emit("tool_call", { toolName: "edit", input: { path: "fresh.ts" } });
      expect(fresh).toMatchObject({ block: true });
      expect(fresh && "reason" in fresh ? fresh.reason : "").toContain("first");
    });

    test("session_switch to a branch without the spend entry delivers again", async () => {
      write("feedback.md", GATE, "Report before you stop.");
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      await hitGate(fake);
      expect(await fake.emit("session_stop", { text: "done" })).toMatchObject({ decision: "block" });

      fake.useBranch([]); // the switched session never spent it
      await fake.emit("session_switch", {});
      await hitGate(fake);
      expect(await fake.emit("session_stop", { text: "again" })).toMatchObject({ decision: "block" });
    });

    test("session_switch reason new onto a fresh branch re-arms and resets the tool_calls counter", async () => {
      write("feedback.md", GATE, "Report before you stop.");
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      await hitGate(fake);
      expect(await fake.emit("session_stop", { text: "done" })).toMatchObject({ decision: "block" });

      fake.useBranch([]); // /new: a fresh session with nothing spent yet
      await fake.emit("session_switch", { reason: "new", previousSessionFile: "old.jsonl" });
      // re-armed but below the gate: a reset counter has 0 tool calls, not the old session's 5
      expect(await fake.emit("session_stop", { text: "fresh" })).toBeUndefined();
      await hitGate(fake);
      expect(await fake.emit("session_stop", { text: "again" })).toMatchObject({ decision: "block" });
    });

    test("session_branch / session_tree rewind past the spend entry re-arms with retained tool calls", async () => {
      write("feedback.md", GATE, "Report before you stop.");
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      await hitGate(fake);
      expect(await fake.emit("session_stop", { text: "done" })).toMatchObject({ decision: "block" });
      const beforeSpend = fake.entries().slice(0, -1); // truncated just before the spend entry

      fake.useBranch(beforeSpend);
      await fake.emit("session_branch", { reason: "branch" });
      expect(await fake.emit("session_stop", { text: "rewound" })).toMatchObject({ decision: "block" });

      fake.useBranch(beforeSpend);
      await fake.emit("session_tree", {});
      expect(await fake.emit("session_stop", { text: "rewound again" })).toMatchObject({ decision: "block" });
    });

    test.each(["session_start", "session_switch", "session_branch", "session_tree"])("%s restores the stop threshold from the current branch, not abandoned calls", async (event) => {
      write("feedback.md", GATE, "Report before you stop.");
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      await hitGate(fake);
      expect(await fake.emit("session_stop", { text: "done" })).toMatchObject({ decision: "block" });
      const ignored: BranchEntry[] = [
        { type: "message", message: { role: "user", content: Array.from({ length: 5 }, () => ({ type: "toolCall" })) } },
        { type: "message", message: { role: "toolResult", content: [{ type: "text" }] } },
        { type: "message", message: { role: "assistant", content: "not a tool call" } },
      ];
      fake.useBranch(ignored); // no assistant tool calls and no spent allowance on this branch
      await fake.emit(event, {});
      expect(await fake.emit("session_stop", { text: "empty branch" })).toBeUndefined();
      fake.useBranch([
        ...ignored,
        { type: "message", message: { role: "assistant", content: Array.from({ length: 5 }, () => ({ type: "toolCall" })) } },
      ]);
      await fake.emit(event, {});
      expect(await fake.emit("session_stop", { text: "retained calls" })).toMatchObject({ decision: "block" });
    });

    test("a throwing appendEntry never breaks the handler; the in-memory spend still suppresses", async () => {
      write("feedback.md", GATE, "Report before you stop.");
      const fake = makePi(repo, { appendEntryThrows: true });
      reflex(fake.pi);
      await startTrusted(fake);
      await hitGate(fake);
      expect(await fake.emit("session_stop", { text: "done" })).toEqual({ decision: "block", reason: "Report before you stop.\n— reflex project/feedback" });
      expect(fake.appendCalls()).toBeGreaterThanOrEqual(1); // persistence was attempted, it just failed
      expect(await fake.emit("session_stop", { text: "again" })).toBeUndefined(); // same binding: still spent
    });
  });
  // #39: a deployed pack asks for a session report once per
  // session once real work happened. Suppression must key on the delivered allowance,
  // never on how the reply is worded — a prose report, the literal no-issues reply and
  // the literal deferred reply all behave identically.
  describe("stop feedback asks once per session regardless of reply wording (#39)", () => {
    const GATE = "on: stop\nmatch: tool_calls~^(?:[5-9]|[1-9][0-9]+)$\ndo: block\nonce: session";
    const BODY = "ACME feedback request (asked once per session).";
    const PROSE_REPORT = ["Worked: recall was fast and relevant.", "Went wrong: one stale injection.", "Improve: dedupe recall by thread."].join("\n");

    function writeFeedbackPack(): void {
      mkdirSync(join(home, "packs", "acme"), { recursive: true });
      writeFileSync(join(home, "packs", "acme", "feedback-on-stop.md"), `---\n${GATE}\n---\n${BODY}\n`);
    }

    /** five accepted tool calls: the session did real work and passes the pack gate */
    async function fiveTools(fake: Pi): Promise<void> {
      for (let i = 0; i < 5; i++) await fake.emit("tool_call", { toolName: "read", input: { path: "a.md" } });
    }

    function feedbackFires() {
      return rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired" && r.reflex === "feedback-on-stop");
    }

    test("five tools then a prose report: exactly one delivered block across the stops", async () => {
      writeFeedbackPack();
      const fake = makePi(repo);
      reflex(fake.pi);
      await fake.emit("session_start", {});
      await fiveTools(fake);
      // first stop: the request is delivered (block) and its allowance spent
      expect(await fake.emit("session_stop", { text: "task complete" })).toEqual({
        decision: "block",
        reason: `${BODY}\n— reflex pack/feedback-on-stop`,
      });
      // next turn: the agent answers with a prose report (no special prefix) and stops
      await fake.emit("turn_start", {});
      expect(await fake.emit("session_stop", { text: PROSE_REPORT })).toBeUndefined();
      // the turn after that stays silent too: one request per session, not per report
      await fake.emit("turn_start", {});
      expect(await fake.emit("session_stop", { text: "done" })).toBeUndefined();
      expect(fake.entries().filter((e) => e.customType === "dev.reflex.spent")).toHaveLength(1);
      expect(feedbackFires().map((r) => [r.delivered, r.shadow])).toEqual([[true, false], [false, true], [false, true]]);
    });

    test.each(["ACME feedback: no issues", "ACME feedback: deferred"])("literal %j reply suppresses the same as prose", async (reply) => {
      writeFeedbackPack();
      const fake = makePi(repo);
      reflex(fake.pi);
      await fake.emit("session_start", {});
      await fiveTools(fake);
      expect(await fake.emit("session_stop", { text: "task complete" })).toMatchObject({ decision: "block" });
      await fake.emit("turn_start", {});
      expect(await fake.emit("session_stop", { text: reply })).toBeUndefined();
      expect(feedbackFires().filter((r) => r.delivered)).toHaveLength(1);
    });

    test("same-session factory rebuild with restored history keeps the allowance spent", async () => {
      writeFeedbackPack();
      const a = makePi(repo);
      reflex(a.pi);
      await a.emit("session_start", {});
      await fiveTools(a);
      expect(await a.emit("session_stop", { text: "task complete" })).toMatchObject({ decision: "block" });

      const b = makePi(repo, { branch: a.entries() }); // rebuilt binding, same session history
      reflex(b.pi);
      await b.emit("session_start", {});
      expect(await b.emit("session_stop", { text: PROSE_REPORT })).toBeUndefined(); // restored spend, restored tool count
      expect(b.entries().filter((e) => e.customType === "dev.reflex.spent")).toHaveLength(1);
      expect(feedbackFires().map((r) => [r.delivered, r.shadow])).toEqual([[true, false], [false, true]]);
    });

    test("a genuine new session rearms the ask; a distinct stop rule stays independent", async () => {
      writeFeedbackPack();
      mkdirSync(join(home, "packs", "other"), { recursive: true });
      writeFileSync(join(home, "packs", "other", "stop-guard.md"), `---\non: stop\nmatch: text~unsafe\ndo: block\nonce: session\n---\nUnrelated stop guard.\n`);
      const fake = makePi(repo);
      reflex(fake.pi);
      await fake.emit("session_start", {});
      await fiveTools(fake);
      expect(await fake.emit("session_stop", { text: "task complete" })).toMatchObject({ decision: "block" });
      // a distinct rule still acts in the same session where feedback is already spent
      expect(await fake.emit("session_stop", { text: "unsafe" })).toEqual({ decision: "block", reason: "Unrelated stop guard.\n— reflex pack/stop-guard" });
      // a genuine new session (fresh branch, nothing spent) arms feedback again
      fake.useBranch([]);
      await fake.emit("session_switch", { reason: "new", previousSessionFile: "old.jsonl" });
      await fiveTools(fake);
      expect(await fake.emit("session_stop", { text: "fresh session" })).toMatchObject({ decision: "block", reason: expect.stringContaining(BODY) });
      expect(await fake.emit("session_stop", { text: PROSE_REPORT })).toBeUndefined();
    });
  });

  test("paused keeps logging but stops acting", async () => {
    write("pnpm.md", "on: tool\nmatch: command~^npm\ndo: block", "Use pnpm.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.command()!.handler("pause", fake.ctx);
    expect(await fake.emit("tool_call", npmCall)).toBeUndefined();
    expect(rows().some((r) => r.kind === "tool" && r.command === "npm install")).toBe(true);
    await fake.command()!.handler("resume", fake.ctx);
    const resumed = await fake.emit("tool_call", npmCall);
    expect(resumed).toMatchObject({ block: true });
  });

  test("/reflex status reports project key, counts and recent fires", async () => {
    write("pnpm.md", "on: tool\nmatch: command~^npm\ndo: block", "Use pnpm.");
    write("yarn.md", "on: tool\nmatch: command~^yarn\ndo: inject\nstate: shadow", "Use pnpm.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("tool_call", npmCall);
    await fake.command()!.handler("", fake.ctx);
    const status = fake.notifies[fake.notifies.length - 1]!;
    expect(status).toContain(projectKey(repo));
    expect(status).toContain("2 loaded (1 active, 1 shadow)");
    expect(status).toContain("pnpm block on tool");
    expect(status).toContain("pending proposal(s)");
  });

  test("/reflex status lists packs with a deterministic content digest", async () => {
    mkdirSync(join(home, "packs", "python"), { recursive: true });
    mkdirSync(join(home, "packs", "empty"), { recursive: true });
    const a = "---\non: tool\nmatch: command~^pip install\ndo: block\n---\nuse uv\n";
    const b = "---\non: result\nmatch: text~ModuleNotFoundError\ndo: inject\n---\nuv sync then re-run\n";
    writeFileSync(join(home, "packs", "python", "block-pip.md"), a);
    writeFileSync(join(home, "packs", "python", "result-modulenotfound.md"), b);
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    await fake.command()!.handler("", fake.ctx);
    const status = fake.notifies[fake.notifies.length - 1]!;
    // independent digest: sorted "<name> <sha256>" lines, each newline-terminated (sort | sha256sum)
    const expected = sha256(
      [
        `block-pip.md ${createHash("sha256").update(a, "utf8").digest("hex")}`,
        `result-modulenotfound.md ${createHash("sha256").update(b, "utf8").digest("hex")}`,
      ].sort().join("\n") + "\n",
    ).slice(0, 12);
    expect(status).toContain(`pack python: 2 file(s) digest ${expected}`);
    expect(status).toContain(`pack empty: 0 file(s) digest ${sha256("").slice(0, 12)}`);
  });

  test("/reflex status inventories a pack whose rules are entirely inactive", async () => {
    const inactive = "---\non: tool\nmatch: x\ndo: inject\nwhen: has:missing-project-file\n---\nNot applicable.\n";
    mkdirSync(join(home, "packs", "inactive"), { recursive: true });
    writeFileSync(join(home, "packs", "inactive", "disabled.md"), inactive);
    const expected = sha256(`disabled.md ${createHash("sha256").update(inactive, "utf8").digest("hex")}\n`).slice(0, 12);
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    await fake.command()!.handler("", fake.ctx);
    const status = fake.notifies.at(-1)!;
    expect(status).toContain("0 loaded (0 active, 0 shadow)");
    expect(status).toContain(`pack inactive: 1 file(s) digest ${expected}`);
    await fake.emit("session_shutdown", {});
  });

  test("/reflex status inventories raw files even when a rule fails parsing", async () => {
    const valid = "---\non: tool\nmatch: x\ndo: inject\n---\nValid hint.\n";
    const invalid = "---\nnot a reflex\n";
    mkdirSync(join(home, "packs", "broken"), { recursive: true });
    writeFileSync(join(home, "packs", "broken", "valid.md"), valid);
    writeFileSync(join(home, "packs", "broken", "invalid.md"), invalid);
    const expected = sha256([
      `invalid.md ${createHash("sha256").update(invalid, "utf8").digest("hex")}`,
      `valid.md ${createHash("sha256").update(valid, "utf8").digest("hex")}`,
    ].join("\n") + "\n").slice(0, 12);
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    await fake.command()!.handler("", fake.ctx);
    const status = fake.notifies.at(-1)!;
    expect(status).toContain("1 loaded (1 active, 0 shadow)");
    expect(status).toContain("1 invalid");
    expect(status).toContain(`pack broken: 2 file(s) digest ${expected}`);
    await fake.emit("session_shutdown", {});
  });

  test.each([
    ["node", "package.json", "1 loaded (1 active, 0 shadow)"],
    ["python", "pyproject.toml", "1 loaded (0 active, 1 shadow)"],
    ["neither", undefined, "0 loaded (0 active, 0 shadow)"],
  ])("/reflex status inventories the same gated pack in a %s root", async (kind, marker, counts) => {
    const root = join(repo, kind);
    mkdirSync(root);
    if (marker) writeFileSync(join(root, marker), "");
    const pack = join(home, "packs", "mixed");
    mkdirSync(pack, { recursive: true });
    const retired = join(home, "packs", "retired");
    mkdirSync(retired);
    writeFileSync(join(pack, "a-python.md"), "---\non: tool\nmatch: command~^pip\ndo: block\nstate: shadow\nwhen: has:pyproject.toml\n---\nUse uv.\n");
    writeFileSync(join(pack, "Z-node.md"), "---\non: tool\nmatch: command~^npm\ndo: block\nwhen: has:package.json\n---\nUse pnpm.\n");
    const expectedDigest = () => createHash("sha256").update(
      ["Z-node.md", "a-python.md"].map((name) =>
        `${name} ${createHash("sha256").update(readFileSync(join(pack, name))).digest("hex")}\n`,
      ).join(""),
    ).digest("hex").slice(0, 12);
    const fake = makePi(root);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    await fake.command()!.handler("", fake.ctx);
    const status = fake.notifies.at(-1)!;
    expect(status).toContain(counts);
    expect(status.split("\n").filter((line) => line.includes("pack mixed:"))).toEqual([
      `  pack mixed: 2 file(s) digest ${expectedDigest()}`,
    ]);
    expect(status).toContain(`pack retired: 0 file(s) digest ${sha256("").slice(0, 12)}`);
    const decision = await fake.emit("tool_call", npmCall);
    if (kind === "node") expect(decision).toMatchObject({ block: true });
    else expect(decision).toBeUndefined();
    const before = expectedDigest();
    writeFileSync(join(pack, "a-python.md"), readFileSync(join(pack, "a-python.md"), "utf8") + "Changed.\n");
    rmSync(retired, { recursive: true });
    mkdirSync(join(home, "packs", "deployed"));
    await fake.command()!.handler("", fake.ctx);
    expect(expectedDigest()).not.toBe(before);
    expect(fake.notifies.at(-1)).toContain(`pack mixed: 2 file(s) digest ${expectedDigest()}`);
    expect(fake.notifies.at(-1)).toContain(counts);
    expect(fake.notifies.at(-1)).toContain(`pack deployed: 0 file(s) digest ${sha256("").slice(0, 12)}`);
    expect(fake.notifies.at(-1)).not.toContain("pack retired:");
    writeFileSync(join(pack, "huge.md"), "x".repeat(64 * 1024 + 1));
    await fake.command()!.handler("", fake.ctx);
    expect(fake.notifies.at(-1)).toContain("pack inventory unavailable");
    expect(fake.notifies.at(-1)).not.toContain("pack mixed:");
    await fake.emit("session_shutdown", {});
  });

  test.each(["oversized", "entries", "bytes"])(
    "/reflex status refuses an incomplete pack inventory after %s exhaustion",
    async (limit) => {
      const pack = join(home, "packs", "bounded");
      mkdirSync(pack, { recursive: true });
      const rule = "---\non: tool\nmatch: x\ndo: inject\nwhen: has:absent\n---\n";
      writeFileSync(join(pack, "small.md"), rule + "small");
      if (limit === "entries") {
        for (let i = 0; i < 1100; i++) writeFileSync(join(pack, `entry-${i}.txt`), "");
      } else if (limit === "bytes") {
        for (let i = 0; i < 70; i++) writeFileSync(join(pack, `rule-${i}.md`), rule + "x".repeat(60 * 1024));
      } else {
        writeFileSync(join(pack, "huge.md"), rule + "x".repeat(64 * 1024));
      }
      const fake = makePi(repo);
      reflex(fake.pi);
      await fake.emit("session_start", {});
      await fake.command()!.handler("", fake.ctx);
      const status = fake.notifies.at(-1)!;
      expect(status).toContain("pack inventory unavailable");
      expect(status).not.toMatch(/pack bounded:.*digest [0-9a-f]{12}/);
      expect(status).toMatch(/\d+ invalid/);
      expect(status).toMatch(/invalid .*(cap|limit|exceed)/); // the reason is listed, not just counted
      await fake.emit("session_shutdown", {});
    },
    30_000,
  );

  test.each(["entries", "bytes"])(
    "a repo .reflex %s overflow keeps pack guards enforcing and warns (#17)",
    async (limit) => {
      const pack = join(home, "packs", "guard");
      mkdirSync(pack, { recursive: true });
      writeFileSync(join(pack, "no-npm.md"), "---\non: tool\nmatch: command~^npm\\b\ndo: block\n---\nUse pnpm.");
      const dir = join(repo, ".reflex");
      mkdirSync(dir, { recursive: true });
      const rule = "---\non: tool\nmatch: x\ndo: inject\n---\n";
      if (limit === "entries") for (let i = 0; i < 1100; i++) writeFileSync(join(dir, `entry-${i}.txt`), "");
      else for (let i = 0; i < 70; i++) writeFileSync(join(dir, `rule-${i}.md`), rule + "x".repeat(60 * 1024));
      const fake = makePi(repo);
      reflex(fake.pi);
      await fake.emit("session_start", {});
      expect(fake.notifies.some((n) => n.includes("rule loading stopped at a cap (project)"))).toBe(true);
      expect(await fake.emit("tool_call", npmCall)).toMatchObject({ block: true });
      await fake.command()!.handler("", fake.ctx);
      const status = fake.notifies.at(-1)!;
      expect(status).toMatch(/pack guard: 1 file\(s\) digest [0-9a-f]{12}/);
      expect(status).toContain("loading stopped at a cap (project)");
      const before = fake.notifies.length;
      await fake.emit("session_start", {}, { ...fake.ctx, agent: { kind: "sub", id: "sub1", name: "explore", depth: 0 } } as Ctx);
      expect(fake.notifies.slice(before)).toEqual([expect.stringContaining("rule loading stopped at a cap (project)")]); // subagent: the warning only
      await fake.emit("session_shutdown", {});
    },
    30_000,
  );

  test("subagent sessions keep tool guards but skip prompt delivery, notify, and session row", async () => {
    write("pnpm.md", "on: tool\nmatch: command~^npm\ndo: block", "Use pnpm.");
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    await fake.command()!.handler("trust", fake.ctx);
    const sub: Ctx = { ...fake.ctx, agent: { kind: "sub", id: "sub1", name: "explore", depth: 0 } };
    const before = fake.notifies.length;
    await fake.emit("session_start", {}, sub); // no notify, no session row
    expect(fake.notifies.length).toBe(before);
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: "" }, sub)).toBeUndefined();
    expect(fake.messages).toHaveLength(0);
    expect(fake.entries()).toHaveLength(0);
    const blocked = await fake.emit("tool_call", npmCall, sub);
    expect(blocked).toMatchObject({ block: true });
    const all = rows();
    expect(all.filter((r) => r.kind === "session")).toHaveLength(1); // only the main session's
    expect(all.some((r) => r.kind === "tool")).toBe(true);
    expect(all.filter((r) => r.kind === "prompt")).toHaveLength(0);
  });

  describe("/reflex review — interactive apply (audit G2)", () => {
    const DAY = 86_400_000;

    /** shadow fires in three distinct writer sessions so review() proposes a promote for the shadow file */
    async function shadowFires(fake: Pi): Promise<void> {
      await startTrusted(fake);
      for (let i = 0; i < 3; i++) {
        await fake.emit("session_start", {}); // reloads the now-trusted file and rotates the writer session
        await fake.emit("tool_call", { toolName: "bash", input: { command: "npm i" } });
      }
    }

    test("session switches clear the previous project's pending proposal count", async () => {
      writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "review" }));
      write("promote-me.md", "on: tool\nmatch: command~^npm\ndo: inject\nstate: shadow", "use pnpm");
      const fake = makePi(repo);
      reflex(fake.pi);
      await shadowFires(fake);
      await fake.command()!.handler("learn", fake.ctx);
      await fake.command()!.handler("", fake.ctx);
      expect(fake.notifies.at(-1)?.match(/(\d+) pending proposal/)?.[1]).toBe("1");

      const nextRoot = join(repo, "next");
      mkdirSync(join(nextRoot, ".reflex"), { recursive: true });
      fake.ctx.cwd = nextRoot;
      fake.useBranch([]);
      await fake.emit("session_switch", { reason: "new" });
      await fake.command()!.handler("", fake.ctx);
      expect(fake.notifies.at(-1)?.match(/(\d+) pending proposal/)?.[1]).toBe("0");
    });

    test("cancel leaves disk and trust untouched", async () => {
      write("promote-me.md", "on: tool\nmatch: command~^npm\ndo: inject\nstate: shadow", "use pnpm");
      const fake = makePi(repo);
      reflex(fake.pi);
      await shadowFires(fake);
      const trustBefore = readFileSync(join(home, "trust.json"), "utf8");
      await fake.command()!.handler("review", fake.ctx); // select queue empty → cancel
      expect(fake.notifies.some((n) => n.includes("applied"))).toBe(false);
      expect(readFileSync(join(repo, ".reflex", "promote-me.md"), "utf8")).toContain("state: shadow");
      expect(readFileSync(join(home, "trust.json"), "utf8")).toBe(trustBefore);
    });

    test("a promote selection flips state on disk and trusts the new bytes", async () => {
      write("promote-me.md", "on: tool\nmatch: command~^npm\ndo: inject\nstate: shadow", "use pnpm");
      const fake = makePi(repo, { select: [(_t, options) => options[0]] });
      reflex(fake.pi);
      await shadowFires(fake);
      await fake.command()!.handler("review", fake.ctx);
      expect(fake.notifies.some((n) => n.includes("applied promote"))).toBe(true);
      const content = readFileSync(join(repo, ".reflex", "promote-me.md"), "utf8");
      expect(content).toContain("state: active");
      const trust = JSON.parse(readFileSync(join(home, "trust.json"), "utf8")) as { hashes: Record<string, string> };
      const newHash = createHash("sha256").update(content, "utf8").digest("hex");
      expect(trust.hashes[newHash]).toBe("allow");
    });

    test("a held trust.lock on apply is named and not stolen", async () => {
      write("promote-me.md", "on: tool\nmatch: command~^npm\ndo: inject\nstate: shadow", "use pnpm");
      const fake = makePi(repo, { select: [(_t, options) => options[0]] });
      reflex(fake.pi);
      await shadowFires(fake);
      const lock = join(home, "trust.lock");
      const owner = JSON.stringify({ pid: 999999, startedAt: 1710000000000 });
      mkdirSync(lock);
      writeFileSync(join(lock, "owner.json"), owner);
      const trustBefore = readFileSync(join(home, "trust.json"), "utf8");
      await fake.command()!.handler("review", fake.ctx);
      const note = fake.notifies.find((n) => n.includes("applied promote")) ?? "";
      expect(note).toContain("written but not trusted");
      expect(note).toContain("pid 999999");
      expect(note).toContain(lock);
      expect(note).toContain("docs/SPEC.md");
      expect(readFileSync(join(repo, ".reflex", "promote-me.md"), "utf8")).toContain("state: active");
      expect(readFileSync(join(home, "trust.json"), "utf8")).toBe(trustBefore);
      expect(readFileSync(join(lock, "owner.json"), "utf8")).toBe(owner);
    }, 8000);

    test("a file edited while selection is pending is not mutated and gains no trust", async () => {
      write("promote-me.md", "on: tool\nmatch: command~^npm\ndo: inject\nstate: shadow", "use pnpm");
      const edited = "---\non: tool\nmatch: command~^npm\ndo: block\nstate: shadow\n---\nuse pnpm, seriously\n";
      const fake = makePi(repo, {
        select: [
          (_t, options) => {
            writeFileSync(join(repo, ".reflex", "promote-me.md"), edited); // external edit mid-selection
            return options[0];
          },
        ],
      });
      reflex(fake.pi);
      await shadowFires(fake);
      const trustBefore = readFileSync(join(home, "trust.json"), "utf8");
      await fake.command()!.handler("review", fake.ctx);
      expect(fake.notifies.some((n) => n.includes("skipped promote"))).toBe(true);
      expect(readFileSync(join(repo, ".reflex", "promote-me.md"), "utf8")).toBe(edited);
      expect(readFileSync(join(home, "trust.json"), "utf8")).toBe(trustBefore);
    });

    test("a delete selection removes the stale file", async () => {
      write("dead.md", "on: tool\nmatch: command~^npm\ndo: inject", "b");
      const fake = makePi(repo, { select: [(_t, options) => options[0]] });
      reflex(fake.pi);
      await startTrusted(fake);
      const old = new Date(Date.now() - 40 * DAY);
      utimesSync(join(repo, ".reflex", "dead.md"), old, old);
      await fake.command()!.handler("review", fake.ctx);
      expect(fake.notifies.some((n) => n.includes("applied delete"))).toBe(true);
      expect(existsSync(join(repo, ".reflex", "dead.md"))).toBe(false);
    });

    test("a staging collision is reported failed, never silently applied", async () => {
      write("promote-me.md", "on: tool\nmatch: command~^npm\ndo: inject\nstate: shadow", "use pnpm");
      const fake = makePi(repo, { select: [(_t, options) => options[0]] });
      reflex(fake.pi);
      await shadowFires(fake);
      const trustBefore = existsSync(join(home, "trust.json")) ? readFileSync(join(home, "trust.json"), "utf8") : "";
      // a directory squatting on the staged-replacement name makes the write throw
      const tmp = join(repo, ".reflex", `promote-me.md.${process.pid}.tmp`);
      mkdirSync(tmp);
      try {
        await fake.command()!.handler("review", fake.ctx);
        expect(fake.notifies.some((n) => n.includes("failed promote"))).toBe(true);
        expect(readFileSync(join(repo, ".reflex", "promote-me.md"), "utf8")).toContain("state: shadow");
        const trustAfter = existsSync(join(home, "trust.json")) ? readFileSync(join(home, "trust.json"), "utf8") : "";
        expect(trustAfter).toBe(trustBefore);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  });
});

describe("learned remedies deliver once per session (#4)", () => {
  const result = (text: string, isError = true, toolCallId?: string) => ({
    toolName: "bash", toolCallId, isError, content: [{ type: "text", text }],
  });
  const remedyA = "Last time this error was fixed by: pytest -q test_json.py --snapshot-update";
  const deltaA = "This error was resolved by adding `--snapshot-update`.";
  const combinedA = `${remedyA}\n\n${deltaA}`;

  test("mined remedy delivers once, repeats log fired delivered=false, others untouched", async () => {
    // holdout 0: this test pins delivery, not the outcome control arm
    writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "inject-only", learnedWrites: "auto", holdout: 0 }));
    write("pnpm.md", "on: tool\nmatch: command~^npm\ndo: inject", "Use pnpm."); // hand-written, once: turn default
    const handWritten = join(repo, ".reflex", "pnpm.md");
    const bytesBefore = readFileSync(handWritten, "utf-8");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);

    // Mine two independent reusable remedies with invocation-correlated outcomes.
    let invocation = 0;
    const run = async (command: string, text: string, isError = true) => {
      const toolCallId = `learn-${++invocation}`;
      await fake.emit("tool_call", { toolName: "bash", toolCallId, input: { command } });
      await fake.emit("tool_result", result(text, isError, toolCallId));
    };
    await run("pytest -q test_json.py", "AssertionError: json drift 1");
    await run("pytest -q test_json.py", "AssertionError: json drift 2");
    await run("pytest -q test_json.py --snapshot-update", "ok", false);
    await run("python -c import", "Error: cannot find module 'dep' (code 1)");
    await run("python -c import", "Error: cannot find module 'dep' (code 2)");
    await run("python -m pip install dep", "ok", false);
    // admission (SPEC §10.1): replay both episodes in a second writer session
    await fake.emit("session_start", {});
    await run("pytest -q test_json.py", "AssertionError: json drift 1");
    await run("pytest -q test_json.py", "AssertionError: json drift 2");
    await run("pytest -q test_json.py --snapshot-update", "ok", false);
    await run("python -c import", "Error: cannot find module 'dep' (code 1)");
    await run("python -c import", "Error: cannot find module 'dep' (code 2)");
    await run("python -m pip install dep", "ok", false);
    await fake.command()!.handler("learn", fake.ctx); // creates both learned files (shadow)
    expect(fake.notifies.at(-1)).toContain("applied create");

    // shadow fires in three distinct sessions each → both promote on the next learn
    for (const n of [3, 4, 5]) {
      await fake.emit("session_start", {});
      await fake.emit("tool_result", result(`AssertionError: json drift ${n}`));
      await fake.emit("tool_result", result(`Error: cannot find module 'dep' (code ${n})`));
    }
    await fake.command()!.handler("learn", fake.ctx);
    expect(fake.notifies.at(-1)).toContain("applied promote");

    // the issue #4 scenario: the same failing command retried in one session
    expect(await fake.emit("tool_result", result("AssertionError: json drift 6"))).toEqual({
      additionalContext: combinedA,
    });
    expect(await fake.emit("tool_result", result("AssertionError: json drift 7"))).toBeUndefined(); // silent repeat
    const driftFires = rows().filter(
      (r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired" && r.snippet === remedyA,
    );
    expect(driftFires.at(-2)).toMatchObject({ delivered: true, shadow: false });
    expect(driftFires.at(-1)).toMatchObject({ delivered: false, shadow: true }); // still logged, never re-injected

    // a different learned remedy keeps its own allowance
    expect(await fake.emit("tool_result", result("Error: cannot find module 'dep' (code 7)"))).toEqual({
      additionalContext: "Last time this error was fixed by: python -m pip install dep",
    });

    // Turn changes do not rearm the learned session allowance.
    await fake.emit("turn_start", {});
    expect(await fake.emit("tool_result", result("AssertionError: json drift 8"))).toBeUndefined();

    // Negative control: hand-written once:turn bytes and next-turn delivery stay intact.
    expect(readFileSync(handWritten, "utf-8")).toBe(bytesBefore);
    expect(await fake.emit("tool_call", npmCall)).toEqual({ additionalContext: "Use pnpm." });
    expect(await fake.emit("tool_call", npmCall)).toBeUndefined();
    await fake.emit("turn_start", {});
    expect(await fake.emit("tool_call", npmCall)).toEqual({ additionalContext: "Use pnpm." });

    // A fresh harness session gets an independent allowance for the same learned file.
    const next = makePi(repo);
    reflex(next.pi);
    await startTrusted(next);
    expect(await next.emit("tool_result", result("AssertionError: json drift 9"))).toEqual({ additionalContext: combinedA });
  });
});

describe("outcome measurement and distillation (SPEC §10.2–10.3)", () => {
  const learnedDir = () => join(home, "learned", projectKey(repo));
  const failure = (toolCallId: string) => ({ toolName: "bash", toolCallId, isError: true, content: [{ type: "text", text: "Error: missing dep" }] });

  for (const badAnswer of ["unreadable", "oversized"]) {
    test(`a ${badAnswer} project distill answer preserves mined proposals and reports rejection`, async () => {
      writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "review" }));
      const fake = makePi(repo, { hasUI: false });
      reflex(fake.pi);
      for (let session = 0; session < 2; session++) {
        await fake.emit("session_start", {});
        for (const [i, command, output, error] of [
          [0, "pytest -q test_json.py", "AssertionError: json drift 1", true],
          [1, "pytest -q test_json.py", "AssertionError: json drift 2", true],
          [2, "pytest -q test_json.py --snapshot-update", "ok", false],
        ] as const) {
          const toolCallId = `${session}-${i}`;
          await fake.emit("tool_call", { toolName: "bash", toolCallId, input: { command } });
          await fake.emit("tool_result", { toolName: "bash", toolCallId, isError: error, content: [{ type: "text", text: output }] });
        }
      }
      await fake.command()!.handler("review", fake.ctx);
      const baseline = fake.notifies.find((message) => message.startsWith("reflex proposals:"));
      expect(baseline).toContain("--snapshot-update");
      const answerPath = join(home, "distill", `${projectKey(repo)}.json`);
      mkdirSync(dirname(answerPath), { recursive: true });
      if (badAnswer === "unreadable") mkdirSync(answerPath);
      else writeFileSync(answerPath, " ".repeat(256 * 1024 + 1));
      fake.notifies.length = 0;
      await fake.command()!.handler("review", fake.ctx);
      expect(fake.notifies.find((message) => message.startsWith("reflex proposals:"))).toContain("--snapshot-update");
      expect(fake.notifies.some((message) => message.includes("rejected entries") && message.includes("project distill answer"))).toBe(true);
    });
  }

  test("a held-out session withholds the learned hint and logs a control fire with its call id", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "review", holdout: 0.5 }));
    mkdirSync(learnedDir(), { recursive: true });
    writeFileSync(join(learnedDir(), "dep.md"), "---\non: result\nmatch: text~missing dep\ndo: inject\nonce: session\n---\nInstall the dep first.\n");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    const replies: unknown[] = [];
    for (let i = 0; i < 24; i++) {
      fake.useBranch([]); // a brand-new host session: no spent once:session allowances
      await fake.emit("session_start", {}); // new writer session: a fresh deterministic assignment
      replies.push(await fake.emit("tool_result", failure(`call-${i}`)));
    }
    // P(all 24 sessions land in one arm at 0.5) ≈ 1e-7
    expect(replies.filter((r) => r === undefined).length).toBeGreaterThan(0);
    expect(replies.filter((r) => r !== undefined).length).toBeGreaterThan(0);
    const fires = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
    for (const f of fires) {
      expect(f.call).toMatch(/^call-\d+$/);
      if (f.holdout) expect(f).toMatchObject({ shadow: true, delivered: false });
      else expect(f).toMatchObject({ shadow: false, delivered: true });
    }
    expect(fires.filter((f) => f.holdout).length).toBe(replies.filter((r) => r === undefined).length);
  });

  test("hand-written project injects are never held out", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ holdout: 0.5 }));
    write("dep.md", "on: result\nmatch: text~missing dep\ndo: inject\nonce: session", "Install the dep first.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    for (let i = 0; i < 12; i++) {
      fake.useBranch([]);
      await fake.emit("session_start", {});
      expect(await fake.emit("tool_result", failure(`h-${i}`))).toEqual({ additionalContext: "Install the dep first." });
    }
  });

  test("/reflex distill hands the agent the evidence; review validates its answer into a shadow create", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "review" }));
    const fake = makePi(repo, { hasUI: false });
    reflex(fake.pi);
    await fake.emit("session_start", {});
    for (const [id, text] of [["t1", "error TS2307: Cannot find module './gen/api'"], ["t2", "error TS2307: Cannot find module './gen/api'"]]) {
      if (id === "t2") await fake.emit("session_start", {}); // a cluster spans two sessions (SPEC §10.3)
      await fake.emit("tool_call", { toolName: "bash", toolCallId: id, input: { command: "tsc -p ." } });
      await fake.emit("tool_result", { toolName: "bash", toolCallId: id, isError: true, content: [{ type: "text", text }] });
    }
    await fake.command()!.handler("distill", fake.ctx);
    expect(fake.userMessages).toHaveLength(1);
    const cluster = /## ([0-9a-f]{12})/.exec(fake.userMessages[0]!)?.[1];
    const answerPath = join(home, "distill", `${projectKey(repo)}.json`);
    expect(fake.userMessages[0]).toContain(answerPath);
    writeFileSync(answerPath, JSON.stringify([
      { cluster, on: "result", match: "TS2307: Cannot find module '\\./gen/", body: "Run pnpm codegen before tsc." },
      { cluster, on: "result", match: "nothing-like-it", body: "misses the evidence" },
    ]));
    await fake.command()!.handler("review", fake.ctx);
    expect(fake.notifies.some((m) => m.includes("rejected entries") && m.includes("misses an example"))).toBe(true);
    const listing = fake.notifies.find((m) => m.startsWith("reflex proposals:"));
    expect(listing).toContain("distilled: result rule for cluster");
    expect(listing).toContain("state: shadow");
    expect(listing).toContain("Run pnpm codegen before tsc.");
  });

  test.each([[true, 1], [false, 0]])("distill with learnedInRepo=%p: a sibling worktree's verdict yields %p proposal(s)", async (inRepo, expected) => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "review", learnedInRepo: inRepo }));
    const fake = makePi(repo, { hasUI: false });
    reflex(fake.pi);
    await fake.emit("session_start", {});
    for (const id of ["t1", "t2"]) {
      if (id === "t2") await fake.emit("session_start", {}); // a cluster spans two sessions (SPEC §10.3)
      await fake.emit("tool_call", { toolName: "bash", toolCallId: id, input: { command: "tsc -p ." } });
      await fake.emit("tool_result", { toolName: "bash", toolCallId: id, isError: true, content: [{ type: "text", text: "error TS2307: Cannot find module './gen/api'" }] });
    }
    await fake.command()!.handler("distill", fake.ctx);
    const cluster = /## ([0-9a-f]{12})/.exec(fake.userMessages[0]!)?.[1];
    const match = "TS2307: Cannot find module '\\./gen/";
    const body = "Run pnpm codegen before tsc.";
    writeFileSync(join(home, "distill", `${projectKey(repo)}.json`), JSON.stringify([{ cluster, on: "result", match, body }]));
    const identity = identityDigest({ on: "result", match: { kind: "regex", field: "text", source: match } as never, body });
    const foreign: LogRow = { ts: Date.now(), kind: "verdict", reflex: "x", hash: "h", identity, reason: "r", root: join(tmpdir(), "other-worktree") };
    appendFileSync(join(home, "log", `${projectKey(repo)}.jsonl`), `${JSON.stringify(foreign)}\n`);
    await fake.command()!.handler("review", fake.ctx);
    const listing = fake.notifies.find((m) => m.startsWith("reflex proposals:")) ?? "";
    expect(listing.includes("distilled: result rule")).toBe(expected === 1);
  });

  test("an applied outcome-verdict delete leaves a tombstone row", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "inject-only", outcomeMinSamples: 2 }));
    mkdirSync(learnedDir(), { recursive: true });
    const content = "---\non: result\nmatch: text~missing dep\ndo: inject\nonce: session\n---\nLast time this error was fixed by: npm install dep\n";
    writeFileSync(join(learnedDir(), "dep.md"), content);
    const hash = sha256(content);
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    // history: with the hint nobody recovered, without it everybody did
    const logPath = join(home, "log", `${projectKey(repo)}.jsonl`);
    const history: LogRow[] = [];
    for (let i = 0; i < 4; i++) {
      const session = `hist-${i}`;
      const ts = Date.now() - 1000 + i; // recent: idleness pruning must not decide first
      const treated = i < 2;
      history.push(
        { ts, kind: "tool", tool: "bash", command: "npm test", call: `f${i}`, session, root: repo },
        { ts, kind: "result", tool: "bash", error: true, text: "Error: missing dep", call: `f${i}`, session, root: repo },
        { ts, kind: "fired", reflex: "dep", hash, event: "result", action: "inject", shadow: !treated, delivered: treated, ...(treated ? {} : { holdout: true }), snippet: "Last time this error was fixed by: npm install dep", call: `f${i}`, session, root: repo },
        { ts, kind: "tool", tool: "bash", command: "npm test", call: `r${i}`, session, root: repo },
        { ts, kind: "result", tool: "bash", error: treated, text: "x", call: `r${i}`, session, root: repo },
      );
    }
    writeFileSync(logPath, `${readFileSync(logPath, "utf8")}${history.map((r) => JSON.stringify(r)).join("\n")}\n`);
    await fake.command()!.handler("learn", fake.ctx);
    expect(fake.notifies.at(-1)).toContain("applied delete: outcome: with hint 0/2 sessions recovered, without 2/2");
    expect(existsSync(join(learnedDir(), "dep.md"))).toBe(false);
    expect(rows().filter((r) => r.kind === "verdict")).toHaveLength(1);
  });
});

describe("issue #8 — learned remedies are failure-only and lane-bound", () => {
  const result = (text: string, isError = true, toolCallId?: string) => ({
    toolName: "bash", toolCallId, isError, content: [{ type: "text", text }],
  });
  /** Both worktrees resolve the same origin remote → one project key → one shared learned store. */
  const sharedRemoteExec = (root: string) => async (_cmd: string, args: string[]) =>
    args[0] === "rev-parse"
      ? { code: 0, stdout: `${root}\n`, stderr: "" }
      : args[0] === "remote"
        ? { code: 0, stdout: "git@github.com:example-org/reflex-shared.git\n", stderr: "" }
        : { code: 1, stdout: "", stderr: "" };

  test("blank/zero flagged stdout mints nothing; benign successes never deliver a learned remedy", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "inject-only", learnedWrites: "auto", holdout: 0 }));
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    let invocation = 0;
    const run = async (command: string, text: string, isError = true) => {
      const toolCallId = `i8-${++invocation}`;
      await fake.emit("tool_call", { toolName: "bash", toolCallId, input: { command } });
      await fake.emit("tool_result", result(text, isError, toolCallId));
    };
    // benign shapes the host may still flag via aggregate pipeline status: filtered-to-nothing
    // test output, whitespace, a zero-count query result — none of it is failure evidence
    await run("node --test | grep passing", "");
    await run("node --test | grep passing", "   ");
    await run("gh api comments --jq length", "0");
    await run("gh api comments --jq length", "0");
    await run("cat out", "ok", false);
    await fake.command()!.handler("learn", fake.ctx);
    expect(fake.notifies.at(-1)).toContain("nothing to do"); // no match-everything rule minted
    expect(existsSync(join(home, "learned"))).toBe(false);

    // a real remedy from real failures exists in the same store and must stay failure-only
    await run("pytest -q a.py", "AssertionError: json drift 1");
    await run("pytest -q a.py", "AssertionError: json drift 2");
    await run("pytest -x scripts/fix_json.py", "ok", false);
    // admission (SPEC §10.1): replay the episode in a second writer session
    await fake.emit("session_start", {});
    await run("pytest -q a.py", "AssertionError: json drift 1");
    await run("pytest -q a.py", "AssertionError: json drift 2");
    await run("pytest -x scripts/fix_json.py", "ok", false);
    await fake.command()!.handler("learn", fake.ctx);
    expect(fake.notifies.at(-1)).toContain("applied create");
    // promotion counts distinct sessions: one shadow fire per session
    for (const n of [3, 4, 5]) {
      await fake.emit("session_start", {});
      await fake.emit("tool_result", result(`AssertionError: json drift ${n}`));
    }
    await fake.command()!.handler("learn", fake.ctx);
    expect(fake.notifies.at(-1)).toContain("applied promote");
    expect(await fake.emit("tool_result", result("", false))).toBeUndefined();
    expect(await fake.emit("tool_result", result("0", false))).toBeUndefined();
    expect(await fake.emit("tool_result", result("0 comments", false))).toBeUndefined();
    // a SUCCESS that merely quotes the learned error line is still a success
    expect(await fake.emit("tool_result", result("AssertionError: json drift 6 (historical, now passing)", false))).toBeUndefined();
    // a true failure in the same lane still recalls the remedy
    expect(await fake.emit("tool_result", result("AssertionError: json drift 7"))).toEqual({
      additionalContext: "Last time this error was fixed by: pytest -x scripts/fix_json.py",
    });
  });

  test("a remedy mined in one worktree never replays in a sibling worktree sharing the store", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "inject-only", learnedWrites: "auto", holdout: 0 }));
    const repoB = mkdtempSync(join(tmpdir(), "reflex-repo-b-"));
    try {
      const A = makePi(repo, { exec: sharedRemoteExec(repo) });
      reflex(A.pi);
      await startTrusted(A);
      let invocation = 0;
      const run = async (command: string, text: string, isError = true) => {
        const toolCallId = `i8b-${++invocation}`;
        await A.emit("tool_call", { toolName: "bash", toolCallId, input: { command } });
        await A.emit("tool_result", result(text, isError, toolCallId));
      };
      await run("pytest -q a.py", "AssertionError: lane drift 1");
      await run("pytest -q a.py", "AssertionError: lane drift 2");
      await run("pytest -x fix_a.py", "ok", false);
      // admission (SPEC §10.1): replay the episode in a second writer session
      await A.emit("session_start", {});
      await run("pytest -q a.py", "AssertionError: lane drift 1");
      await run("pytest -q a.py", "AssertionError: lane drift 2");
      await run("pytest -x fix_a.py", "ok", false);
      await A.command()!.handler("learn", A.ctx);
      expect(A.notifies.at(-1)).toContain("applied create");
      const key = projectKey(repo, "git@github.com:example-org/reflex-shared.git");
      expect(readdirSync(join(home, "learned", key)).length).toBe(2); // one shared store: A's remedy plus its prevention hint
      for (const n of [3, 4, 5]) {
        await A.emit("session_start", {});
        await A.emit("tool_result", result(`AssertionError: lane drift ${n}`));
      }
      await A.command()!.handler("learn", A.ctx);
      expect(A.notifies.at(-1)).toContain("applied promote");
      // same lane (same worktree, fresh session allowance spent here): recalls once
      expect(await A.emit("tool_result", result("AssertionError: lane drift 6"))).toEqual({
        additionalContext: "Last time this error was fixed by: pytest -x fix_a.py",
      });

      // sibling worktree: same remote → same store, different root → foreign lane
      const B = makePi(repoB, { exec: sharedRemoteExec(repoB) });
      reflex(B.pi);
      await startTrusted(B);
      expect(await B.emit("tool_result", result("AssertionError: lane drift 7"))).toBeUndefined();
      // B independently observes the SAME error and fix: not a duplicate of A's file
      // (gate: lane-aware identity) — B stores its own copy beside A's
      await B.emit("tool_call", { toolName: "bash", toolCallId: "i8b-b1", input: { command: "pytest -q a.py" } });
      await B.emit("tool_result", result("AssertionError: lane drift 8", true, "i8b-b1"));
      await B.emit("tool_call", { toolName: "bash", toolCallId: "i8b-b2", input: { command: "pytest -q a.py" } });
      await B.emit("tool_result", result("AssertionError: lane drift 9", true, "i8b-b2"));
      await B.emit("tool_call", { toolName: "bash", toolCallId: "i8b-b3", input: { command: "pytest -x fix_a.py" } });
      await B.emit("tool_result", result("ok", false, "i8b-b3"));
      // admission (SPEC §10.1): B replays its episode in a second writer session too
      await B.emit("session_start", {});
      await B.emit("tool_call", { toolName: "bash", toolCallId: "i8b-b4", input: { command: "pytest -q a.py" } });
      await B.emit("tool_result", result("AssertionError: lane drift 1", true, "i8b-b4"));
      await B.emit("tool_call", { toolName: "bash", toolCallId: "i8b-b5", input: { command: "pytest -q a.py" } });
      await B.emit("tool_result", result("AssertionError: lane drift 2", true, "i8b-b5"));
      await B.emit("tool_call", { toolName: "bash", toolCallId: "i8b-b6", input: { command: "pytest -x fix_a.py" } });
      await B.emit("tool_result", result("ok", false, "i8b-b6"));
      await B.command()!.handler("learn", B.ctx);
      expect(B.notifies.at(-1)).toContain("applied create");
      expect(readdirSync(join(home, "learned", key)).length).toBe(4); // per lane: the remedy plus its prevention hint
      for (const n of [10, 11, 12]) {
        await B.emit("session_start", {});
        await B.emit("tool_result", result(`AssertionError: lane drift ${n}`));
      }
      await B.command()!.handler("learn", B.ctx);
      expect(B.notifies.at(-1)).toContain("applied promote");
      // B now recalls the remedy it mined itself, in its own lane
      expect(await B.emit("tool_result", result("AssertionError: lane drift 13"))).toEqual({
        additionalContext: "Last time this error was fixed by: pytest -x fix_a.py",
      });
    } finally {
      rmSync(repoB, { recursive: true, force: true });
    }
  });

  test("historical lane-less learned rules are suppressed, hand-written result rules untouched", async () => {
    const key = projectKey(repo); // no git → key falls back to the root path
    mkdirSync(join(home, "learned", key), { recursive: true });
    const legacy = join(home, "learned", key, "legacy-broad.md");
    writeFileSync(
      legacy,
      "---\non: result\nmatch: text~^Error\ndo: inject\nonce: session\nstate: active\n---\n" +
      "Last time this error was fixed by: rm -rf node_modules\n\n" +
      "<!-- reflex: learned 2020-01-01T00:00:00.000Z · project=x · tool=bash · sig=error -->\n",
    );
    write("hand.md", "on: result\nmatch: text~^All tests passed\ndo: inject", "Suite green; ship it.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    // unverifiable provenance → conservatively suppressed, the file itself untouched
    expect(await fake.emit("tool_result", result("Error: boom", true))).toBeUndefined();
    expect(readFileSync(legacy, "utf-8")).toContain("rm -rf node_modules");
    // an ordinary hand-written result rule still fires on a SUCCESS result
    expect(await fake.emit("tool_result", result("All tests passed", false))).toEqual({
      additionalContext: "Suite green; ship it.",
    });
  });

  test("a promoted global pack rule carries no lane but still recalls on a true failure only", async () => {
    mkdirSync(join(home, "packs", "learned"), { recursive: true });
    writeFileSync(
      join(home, "packs", "learned", "global-rule.md"),
      "---\non: result\nmatch: text~^Error\ndo: inject\nonce: session\n---\nRetry with --force.\n\n" +
      "<!-- reflex: learned 2020-01-01T00:00:00.000Z · project=global · tool=global · sig=x -->\n",
    );
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    expect(await fake.emit("tool_result", result("Error: quoted in a success", false))).toBeUndefined();
    expect(await fake.emit("tool_result", result("Error: boom", true))).toEqual({ additionalContext: "Retry with --force." });
  });

  test("an aged lane-less learned rule is never deleted by lifecycle (gate: suppressed ≠ pruned)", async () => {
    const key = projectKey(repo); // no git → key falls back to the root path
    mkdirSync(join(home, "learned", key), { recursive: true });
    const legacy = join(home, "learned", key, "legacy-aged.md");
    writeFileSync(
      legacy,
      "---\non: result\nmatch: text~^Error\ndo: inject\nonce: session\nstate: active\n---\n" +
      "Last time this error was fixed by: rm -rf node_modules\n\n" +
      "<!-- reflex: learned 2020-01-01T00:00:00.000Z · project=x · tool=bash · sig=error -->\n",
    );
    const DAY = 86_400_000;
    const old = new Date(Date.now() - 40 * DAY);
    utimesSync(legacy, old, old); // past the default pruneAfterDays window, no fires at all
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("tool_result", result("Error: anything", true));
    await fake.command()!.handler("learn", fake.ctx);
    expect(fake.notifies.some((n) => n.includes("applied delete"))).toBe(false);
    expect(existsSync(legacy)).toBe(true);
    expect(readFileSync(legacy, "utf-8")).toContain("rm -rf node_modules");
  });
});

describe("issue #15 — tombstone ownership wired through the adapter", () => {
  const FAIL_TEXT = "error TS2307: Cannot find module './gen/api'";
  const MATCH = "TS2307: Cannot find module '\\./gen/";
  const BODY = "Run pnpm codegen before tsc.";
  const FOREIGN_ROOT = join(tmpdir(), "reflex-worktree-a"); // sibling worktree A, never this repo

  /** One rooted failing `tsc` call, stamped with this worktree's root by the adapter. */
  async function fail(fake: Pi, id: string): Promise<void> {
    await fake.emit("tool_call", { toolName: "bash", toolCallId: id, input: { command: "tsc -p ." } });
    await fake.emit("tool_result", { toolName: "bash", toolCallId: id, isError: true, content: [{ type: "text", text: FAIL_TEXT }] });
  }

  /** The tombstone key the distilled create for this answer carries (identity = field+source+body). */
  function answerIdentity(): string {
    const parsed = parseReflex(`---\non: result\nmatch: text~${MATCH}\ndo: inject\nonce: session\n---\n${BODY}\n`, "probe.md", "project");
    if ("message" in parsed) throw new Error(parsed.message);
    return identityDigest(parsed);
  }

  /** Session with two rooted failures, a distill answer on disk, and verdict-row plumbing. */
  async function distillAnswerOnDisk(config: Record<string, unknown>, fake: Pi) {
    writeFileSync(join(home, "config.json"), JSON.stringify(config));
    reflex(fake.pi);
    await fake.emit("session_start", {});
    await fail(fake, "b1");
    await fake.emit("session_start", {}); // a cluster spans two sessions (SPEC §10.3)
    await fail(fake, "b2");
    await fake.command()!.handler("distill", fake.ctx);
    const cluster = /## ([0-9a-f]{12})/.exec(fake.userMessages[0]!)?.[1];
    expect(cluster).toBeDefined();
    writeFileSync(join(home, "distill", `${projectKey(repo)}.json`), JSON.stringify([
      { cluster, on: "result", match: MATCH, body: BODY },
    ]));
    const logPath = join(home, "log", `${projectKey(repo)}.jsonl`);
    const identity = answerIdentity();
    const setVerdicts = (...verdicts: LogRow[]): void => {
      const kept = rows().filter((r) => r.kind !== "verdict");
      writeFileSync(logPath, `${[...kept, ...verdicts].map((r) => JSON.stringify(r)).join("\n")}\n`);
    };
    const verdict = (root?: string): LogRow =>
      ({ ts: Date.now(), kind: "verdict", reflex: "x", hash: "h", identity, reason: "outcome: with hint 0/1 sessions recovered", ...(root ? { root } : {}) });
    return { setVerdicts, verdict };
  }

  test("a worktree-local learned store ignores a sibling worktree's verdict; rootless and own-root verdicts still tombstone", async () => {
    const fake = makePi(repo, { hasUI: false });
    const { setVerdicts, verdict } = await distillAnswerOnDisk({ autonomy: "review", learnedInRepo: true }, fake);
    const review = async (): Promise<{ listed: boolean; rejected: boolean }> => {
      const before = fake.notifies.length;
      await fake.command()!.handler("review", fake.ctx);
      const round = fake.notifies.slice(before);
      return {
        listed: round.some((m) => m.startsWith("reflex proposals:") && m.includes("distilled: result rule for cluster")),
        rejected: round.some((m) => m.includes("rejected entries") && m.includes("identity was rejected")),
      };
    };
    // baseline: B's rooted evidence plus a valid answer distills exactly the one create
    setVerdicts();
    expect(await review()).toEqual({ listed: true, rejected: false });
    // worktree A rejected the same identity in its own store: a LOCAL store must not inherit that tombstone
    setVerdicts(verdict(FOREIGN_ROOT));
    expect(await review()).toEqual({ listed: true, rejected: false });
    // a rootless verdict is everyone's tombstone, local store included
    setVerdicts(verdict());
    expect(await review()).toEqual({ listed: false, rejected: true });
    // this worktree's own verdict still tombstones its local store
    setVerdicts(verdict(repo));
    expect(await review()).toEqual({ listed: false, rejected: true });
  });

  test("the shared learned store keeps a sibling worktree's verdict project-wide", async () => {
    const fake = makePi(repo, { hasUI: false });
    const { setVerdicts, verdict } = await distillAnswerOnDisk({ autonomy: "review" }, fake); // learnedInRepo defaults false
    setVerdicts();
    await fake.command()!.handler("review", fake.ctx);
    expect(fake.notifies.some((m) => m.startsWith("reflex proposals:") && m.includes("distilled: result rule for cluster"))).toBe(true);
    setVerdicts(verdict(FOREIGN_ROOT));
    await fake.command()!.handler("review", fake.ctx);
    expect(fake.notifies.at(-2)).toContain("rejected entries");
    expect(fake.notifies.at(-1)).toBe("reflex review: no proposals"); // A's verdict suppresses B's create project-wide
  });

  test("a mixed-root cluster distills lane-less through the adapter; fully rooted evidence stamps the lane", async () => {
    const config = { autonomy: "inject-only", learnedWrites: "auto", learnedInRepo: true }; // create applies → file observable
    const fake = makePi(repo, { hasUI: false });
    writeFileSync(join(home, "config.json"), JSON.stringify(config));
    reflex(fake.pi);
    await fake.emit("session_start", {});
    await fail(fake, "b1"); // rooted failure through the adapter
    // a rootless legacy pair joins the same tool+signature cluster straight from the log
    const logPath = join(home, "log", `${projectKey(repo)}.jsonl`);
    const legacy: LogRow[] = [
      { ts: 1, kind: "tool", tool: "bash", command: "tsc -p .", call: "L1", session: "legacy" },
      { ts: 1, kind: "result", tool: "bash", error: true, text: FAIL_TEXT, call: "L1", session: "legacy" },
    ];
    writeFileSync(logPath, `${readFileSync(logPath, "utf8")}${legacy.map((r) => JSON.stringify(r)).join("\n")}\n`);
    await fake.command()!.handler("distill", fake.ctx);
    const cluster = /## ([0-9a-f]{12})/.exec(fake.userMessages[0]!)?.[1];
    expect(cluster).toBeDefined();
    writeFileSync(join(home, "distill", `${projectKey(repo)}.json`), JSON.stringify([
      { cluster, on: "result", match: MATCH, body: BODY },
    ]));
    await fake.command()!.handler("learn", fake.ctx);
    expect(fake.notifies.at(-1)).toContain("applied create");
    const learnedDir = join(repo, ".reflex", "learned");
    const files = readdirSync(learnedDir);
    expect(files).toHaveLength(1);
    expect(readFileSync(join(learnedDir, files[0]!), "utf8")).not.toContain("lane="); // provenance proves no worktree
  });

  test("fully rooted evidence stamps the lane through the same production path", async () => {
    const fake = makePi(repo, { hasUI: false });
    await distillAnswerOnDisk({ autonomy: "inject-only", learnedWrites: "auto", learnedInRepo: true }, fake);
    await fake.command()!.handler("learn", fake.ctx);
    expect(fake.notifies.at(-1)).toContain("applied create");
    const learnedDir = join(repo, ".reflex", "learned");
    const files = readdirSync(learnedDir);
    expect(files).toHaveLength(1);
    expect(readFileSync(join(learnedDir, files[0]!), "utf8")).toContain("lane="); // B's own lane
  });
});

describe("omp adapter hardening", () => {
  test("a cancelled preparation is not replayed to the next submission of the same text", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "OLD checklist.");
    const fake = makePi(repo, { deferPromptAcceptance: true });
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("input", { text: "deploy this", source: "interactive" });
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-a"] })).toEqual({
      message: { customType: "reflex", content: "OLD checklist.", display: false },
    });
    fake.cancelPreparation(); // host returns `cancelled`: no message_start, no turn_start
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "NEW checklist, revised.");
    await fake.emit("input", { text: "deploy this", source: "interactive" }); // reloads the edited rule (untrusted)
    await fake.command()!.handler("trust", fake.ctx); // trust the edited version
    await fake.emit("input", { text: "deploy this", source: "interactive" });
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-b"] })).toEqual({
      message: { customType: "reflex", content: "NEW checklist, revised.", display: false },
    });
    expect(rows().filter((r) => r.kind === "prompt")).toHaveLength(2);
  });

  test("a cancelled preparation is not replayed to a dispatch-only resubmission (no input event)", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "OLD checklist.");
    const fake = makePi(repo, { deferPromptAcceptance: true });
    reflex(fake.pi);
    await startTrusted(fake);
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-a"] })).toEqual({
      message: { customType: "reflex", content: "OLD checklist.", display: false },
    });
    fake.cancelPreparation();
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "NEW checklist, revised.");
    await fake.command()!.handler("check", fake.ctx); // reloads: the edited rule is now untrusted
    await fake.command()!.handler("trust", fake.ctx);
    // an extension's sendUserMessage reaches before_agent_start without an input event
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-b"] })).toEqual({
      message: { customType: "reflex", content: "NEW checklist, revised.", display: false },
    });
  });

  test("a host without ctx.isIdle still enforces prompt guards at input", async () => {
    write("guard.md", "on: prompt\nmatch: deploy\ndo: block", "Approval required.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    const { isIdle: _omitted, ...older } = fake.ctx;
    expect(await fake.emit("input", { text: "deploy now", source: "interactive" }, older as Ctx)).toEqual({ handled: true });
  });

  test("a queued input does not invalidate the running prompt's retry cache", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    const fake = makePi(repo, { deferPromptAcceptance: true });
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("input", { text: "deploy this" });
    const first = await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-a"] });
    expect(first).toEqual({ message: { customType: "reflex", content: "Checklist.", display: false } });
    await fake.emit("input", { text: "also run the linter" }); // the user queues a follow-up while this turn is still running
    // the host re-prepares the running submission (another extension changed the system prompt)
    const retry = await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-b"] });
    expect(retry).toEqual(first);
    expect(rows().filter((r) => r.kind === "prompt")).toHaveLength(1); // not re-logged as a fresh preparation
    expect(fake.appendCalls()).toBe(0);
  });

  test.each([true, false])("a differing queued input obtains its own ask consent (approve B: %s)", async (approveB) => {
    write("ask.md", "on: prompt\nmatch: deploy\ndo: ask", "Confirm this deployment.");
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    const answers = [true, approveB];
    let confirmations = 0;
    const fake = makePi(repo, {
      deferPromptAcceptance: true,
      confirm: () => { confirmations++; return answers.shift() ?? false; },
    });
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("input", { text: "deploy A", source: "interactive" });
    const first = await fake.emit("before_agent_start", { prompt: "deploy A", systemPrompt: ["base-a"] });
    expect(first).toEqual({ message: { customType: "reflex", content: "Checklist.", display: false } });
    expect(confirmations).toBe(1);

    const ingressB = await fake.emit("input", { text: "deploy B", source: "interactive" });
    expect(confirmations).toBe(2); // A's satisfied guard cannot suppress B's question.
    expect(ingressB).toEqual(approveB ? undefined : { handled: true });
    expect(rows().filter((r) => r.kind === "fired" && r.reflex === "ask")).toEqual([
      expect.objectContaining({ delivered: true }),
      expect.objectContaining({ delivered: true }),
    ]);

    // Asking/refusing B must not retire A's still-outstanding preparation.
    expect(await fake.emit("before_agent_start", { prompt: "deploy A", systemPrompt: ["base-b"] })).toEqual(first);
    expect(rows().filter((r) => r.kind === "prompt" && r.text === "deploy A")).toHaveLength(1);
    expect(fake.appendCalls()).toBe(0);
  });

  test("an identical queued interactive input preserves the outstanding preparation's retry cache", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    const fake = makePi(repo, { deferPromptAcceptance: true });
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("input", { text: "deploy this", source: "interactive" });
    const first = await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-a"] });
    expect(first).toEqual({ message: { customType: "reflex", content: "Checklist.", display: false } });
    // Same real host source and same text: neither proves that A has finished.
    await fake.emit("input", { text: "deploy this", source: "interactive" });
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-b"] })).toEqual(first);
    expect(rows().filter((r) => r.kind === "prompt")).toHaveLength(1);
    expect(fake.appendCalls()).toBe(0);
  });

  test("a fresh identical submission after acceptance does not reuse the obsolete preparation", async () => {
    write("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
    const fake = makePi(repo, { deferPromptAcceptance: true });
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("input", { text: "deploy this", source: "interactive" });
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-a"] })).toEqual({
      message: { customType: "reflex", content: "Checklist.", display: false },
    });
    await fake.emit("message_start", { message: { role: "custom", customType: "reflex", content: "Checklist." } });
    expect(fake.appendCalls()).toBe(1);
    await fake.emit("input", { text: "deploy this", source: "interactive" });
    expect(await fake.emit("before_agent_start", { prompt: "deploy this", systemPrompt: ["base-b"] })).toBeUndefined();
    expect(rows().filter((r) => r.kind === "prompt")).toHaveLength(2);
    expect(rows().filter((r) => r.kind === "fired" && r.reflex === "deploy")).toEqual([
      expect.objectContaining({ delivered: true, shadow: false }),
      expect.objectContaining({ delivered: false, shadow: true }),
    ]);
    expect(fake.appendCalls()).toBe(1);
  });

  describe("a deliberate block is returned even when row logging throws", () => {
    // The clock stands in for any throwing observability dependency: every row stamps Date.now().
    async function brokenClock<T>(fn: () => Promise<T>): Promise<T> {
      const real = Date.now;
      Date.now = () => { throw new Error("clock unavailable"); };
      try { return await fn(); } finally { Date.now = real; }
    }

    test("tool block", async () => {
      write("pnpm.md", "on: tool\nmatch: command~^npm\ndo: block", "Use pnpm.");
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      expect(await brokenClock(() => fake.emit("tool_call", npmCall))).toMatchObject({ block: true });
    });

    test("prompt block", async () => {
      write("guard.md", "on: prompt\nmatch: deploy\ndo: block", "Approval required.");
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      expect(await brokenClock(() => fake.emit("input", { text: "deploy now" }))).toEqual({ handled: true });
    });

    test("stop block", async () => {
      write("stop.md", "on: stop\nmatch: .*\ndo: block\nonce: session", "Not yet."); // stop+block is only loadable as once: session
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      expect(await brokenClock(() => fake.emit("session_stop", { text: "done" }))).toMatchObject({ decision: "block" });
    });
  });
});

// Expected-red (docs/ROADMAP.md `unneeded-stop` item 1, SPEC §9 `stop` row): every evaluated stop logs one
// scrubbed, tail-capped `stop` row so the unneeded-stop miner and scorer have the final assistant text.
// Nothing here was executed when written.
describe("stop evidence rows (unneeded-stop, SPEC §9)", () => {
  type StopRow = { ts: number; kind: "stop"; text: string; sourceTruncated: boolean; session?: string; root?: string };
  const stopRows = (): StopRow[] => {
    const all: { kind: string }[] = rows(); // `stop` is not yet a LogRow kind
    return all.filter((r): r is StopRow => r.kind === "stop");
  };
  const SECRET = `ghp_${"a".repeat(36)}`;
  const OFFER = "Want me to run the tests?";
  const long = `${"Detailed analysis. ".repeat(40)}${SECRET} ${OFFER}`;
  const learnedDir = () => join(home, "learned", projectKey(repo));

  test("a stop with no matching rule logs one scrubbed stop row holding the tail of the text, tied to the writer session", async () => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("before_agent_start", { prompt: "go", systemPrompt: "" });
    expect(await fake.emit("session_stop", { text: long })).toBeUndefined();
    const [row] = stopRows();
    expect(stopRows()).toHaveLength(1);
    expect(row!.text.length).toBeLessThanOrEqual(300);
    expect(row!.text.endsWith(OFFER)).toBe(true);
    expect(row!.sourceTruncated).toBe(true); // the >300-unit source was cut: explicit evidence, so the miner can refuse it
    expect("truncated" in row!).toBe(false); // never the shared field-cap metadata
    expect(row!.text).not.toContain("ghp_");
    const prompt = rows().find((r) => r.kind === "prompt") as Extract<LogRow, { kind: "prompt" }>;
    expect(row!.session).toBe(prompt.session);
    expect(row!.root).toBe(prompt.root);
    expect(readFileSync(join(home, "log", `${projectKey(repo)}.jsonl`), "utf-8")).not.toContain("ghp_");
  });

  // IMPLEMENTATION PREREQUISITE (docs/ROADMAP.md item 1): the `end` row `{ ts, kind: "end", session, root? }`, emitted by session_shutdown.
  type EndRow = { ts: number; kind: "end"; session: string; root?: string };
  const endRows = (): EndRow[] => {
    const all: { kind: string }[] = rows();
    return all.filter((r): r is EndRow => r.kind === "end");
  };

  test("session_shutdown logs exactly one end row attributed to the writer session, after its stop row", async () => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("before_agent_start", { prompt: "go", systemPrompt: "" });
    await fake.emit("session_stop", { text: OFFER });
    await fake.emit("session_shutdown", {});
    const [stop] = stopRows();
    expect(endRows()).toHaveLength(1);
    expect(endRows()[0]).toMatchObject({ session: stop!.session, root: stop!.root });
    const kinds = rows().map((r) => r.kind as string);
    expect(kinds.lastIndexOf("end")).toBeGreaterThan(kinds.indexOf("stop"));
  });

  test("a paused session still logs its end row; a sub-agent's shutdown logs none", async () => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    await fake.command()!.handler("pause", fake.ctx);
    await fake.emit("session_shutdown", {});
    expect(endRows()).toHaveLength(1);
    const sub = makePi(repo);
    reflex(sub.pi);
    await sub.emit("session_start", {}, { ...sub.ctx, agent: { kind: "sub", id: "sub1", name: "explore", depth: 1 } } as Ctx);
    await sub.emit("session_shutdown", {}, { ...sub.ctx, agent: { kind: "sub", id: "sub1", name: "explore", depth: 1 } } as Ctx);
    expect(endRows()).toHaveLength(1);
  });

  test("a credential value longer than the scrub window never leaks its tail into the stop row, and the row is sourceTruncated", async () => {
    // Generated filler, never a real credential: a distinctive 5-letter alphabet, well past the 64 KiB scrub window.
    const alphabet = "qxjvk";
    const value = Array.from({ length: 70_000 }, (_, i) => alphabet[i % alphabet.length]).join("");
    expect(value.length).toBeGreaterThan(65_536);
    const run = new RegExp(`[${alphabet}]{8}`); // pattern-free check: no 8-char run of the value alphabet may survive anywhere
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("before_agent_start", { prompt: "go", systemPrompt: "" });
    await fake.emit("session_stop", { text: `Set it up. API_KEY=${value} ${OFFER}` }); // safe offer shape after the oversized assignment
    const [row] = stopRows();
    expect(stopRows()).toHaveLength(1);
    expect(row!.sourceTruncated).toBe(true);
    expect(row!.text.length).toBeLessThanOrEqual(300);
    expect(row!.text.endsWith(OFFER)).toBe(true); // the offer tail is still evidence
    expect(run.test(row!.text)).toBe(false);
    expect(run.test(readFileSync(join(home, "log", `${projectKey(repo)}.jsonl`), "utf-8"))).toBe(false);
  });

  test("a SHORT source whose scrubbed form exceeds 300 is sourceTruncated with a safe tail and is miner-ineligible through adapter→pool→mine", async () => {
    // 30 tiny assignments (7 units each, ~210 in all) each expand to a 16-unit redaction: source <= 300, scrubbed > 300.
    const expanding = `${"AKEY=1 ".repeat(30)}${OFFER}`;
    expect(expanding.length).toBeLessThanOrEqual(300);
    const clean = "Would you like me to update the changelog?"; // CONTROL shape: a genuinely whole, short offer
    const exchange = async (text: string) => { // one fresh writer: prompt, stop, affirmation
      const fake = makePi(repo);
      reflex(fake.pi);
      await startTrusted(fake);
      await fake.emit("before_agent_start", { prompt: "go", systemPrompt: "" });
      await fake.emit("session_stop", { text });
      await fake.emit("before_agent_start", { prompt: "yes", systemPrompt: "" });
    };
    for (let i = 0; i < 3; i++) {
      await exchange(expanding);
      await exchange(clean);
    }
    const written = stopRows();
    const redacted = written.filter((r) => r.text.endsWith(OFFER));
    expect(redacted).toHaveLength(3);
    for (const row of redacted) {
      expect(row.sourceTruncated).toBe(true); // the scrubbed form, not the raw source, exceeded the cap
      expect(row.text.length).toBeLessThanOrEqual(300);
      expect(/AKEY=(?!\[redacted\])/.test(row.text)).toBe(false); // no unredacted assignment value survives
    }
    expect(written.filter((r) => r.text === clean).map((r) => r.sourceTruncated)).toEqual([false, false, false]); // CONTROL
    const pool = readPool(home);
    expect(pool.errors).toEqual([]);
    const root = written[0]!.root!;
    const mined = learn(pool.rows, { root, learnedDir: join(home, "learned-probe"), key: projectKey(repo), existing: [] })
      .filter((p) => p.kind === "create" && /^on: stop$/m.test(p.content));
    const shapes = mined.map((p) => p.kind === "create" ? /sig=([a-z-]+)/.exec(p.content)![1] : "");
    expect(shapes).toEqual(["would-you-like"]); // the whole short offer mines; the truncated want-me-to evidence does not
  });

  test("a source of exactly 300 units is not truncated; 301 is", async () => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await startTrusted(fake);
    await fake.emit("session_stop", { text: "x".repeat(300) });
    await fake.emit("session_stop", { text: "x".repeat(301) });
    await fake.emit("session_stop", { text: OFFER });
    expect(stopRows().map((r) => r.sourceTruncated)).toEqual([false, true, false]);
  });

  test("the stop row precedes the fired rows of the same stop", async () => {
    writePack("wrap.md", "on: stop\nmatch: text~tests\ndo: block\nonce: session", "Wrap up.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    await fake.emit("session_stop", { text: OFFER });
    const kinds = rows().map((r) => r.kind as string);
    expect(kinds.indexOf("stop")).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf("stop")).toBeLessThan(kinds.indexOf("fired"));
  });

  test("a paused session still logs the stop row but acts on nothing", async () => {
    writePack("wrap.md", "on: stop\nmatch: text~tests\ndo: block\nonce: session", "Wrap up.");
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    await fake.command()!.handler("pause", fake.ctx);
    expect(await fake.emit("session_stop", { text: OFFER })).toBeUndefined();
    expect(stopRows().map((r) => r.text)).toEqual([OFFER]);
  });

  test("a sub-agent's stop logs no stop row", async () => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    await fake.emit("session_stop", { text: OFFER }, { ...fake.ctx, agent: { kind: "sub", id: "sub1", name: "explore", depth: 1 } } as Ctx);
    expect(stopRows()).toEqual([]);
  });

  // IMPLEMENTATION PREREQUISITE (docs/ROADMAP.md item 7): a test-only writer-id seam. `src/omp/index.ts` gains the named
  // export `createReflexExtension({ newWriterId })`; the default export stays `createReflexExtension()` with
  // `randomUUID` as the default generator, so production writer identity is unchanged. `newWriterId` supplies only the
  // WRITER session id (rows' `session`); the host `sessionManager.getSessionId()` is a separate identity.
  test("a held-out writer withholds an active learned stop block and logs a control fire: fixed writer ids, exact 2/2 arms", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ autonomy: "review", holdout: 0.5 }));
    mkdirSync(learnedDir(), { recursive: true });
    const file = join(learnedDir(), "offer.md");
    const content = "---\non: stop\nmatch: text~want me to\ndo: block\nonce: session\n---\nDo it now.\n";
    writeFileSync(file, content);
    const rule = parseReflex(content, file, "project");
    if ("message" in rule) throw new Error(rule.message);
    // Fixed ids, chosen so the arms are exactly 2 held-out + 2 open for THIS rule hash (sha256(content)); asserted below
    // with the SPEC §10.3 formula, so a change to the rule text or the hash fails loudly instead of going probabilistic.
    const held = ["writer-0", "writer-1"];
    const open = ["writer-2", "writer-3"];
    const heldOut = (id: string): boolean => parseInt(sha256(`${id}\u0000${rule.hash}`).slice(0, 8), 16) / 0x1_0000_0000 < 0.5;
    expect([...held.map(heldOut), ...open.map(heldOut)]).toEqual([true, true, false, false]);
    const mod = await import("../../src/omp/index.ts");
    if (!("createReflexExtension" in mod) || typeof mod.createReflexExtension !== "function") throw new Error("prerequisite missing: createReflexExtension({ newWriterId }) seam");
    for (const [i, id] of [...held, ...open].entries()) {
      const fake = makePi(repo, { sessionId: `host-${i}` }); // host identity: independent of the writer id
      mod.createReflexExtension({ newWriterId: () => id })(fake.pi);
      await startTrusted(fake);
      await fake.emit("before_agent_start", { prompt: "go", systemPrompt: "" });
      const reply = await fake.emit("session_stop", { text: OFFER });
      if (held.includes(id)) expect(reply).toBeUndefined();
      else expect(reply).toBeDefined();
    }
    const fires = rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired" && r.event === "stop");
    expect(fires.map((f) => f.session).sort()).toEqual([...held, ...open].sort()); // exactly one fire per fixed WRITER id
    expect(fires.some((f) => f.session?.startsWith("host-"))).toBe(false); // never the host session id
    for (const f of fires) {
      if (held.includes(f.session ?? "")) expect(f).toMatchObject({ shadow: true, holdout: true, delivered: false });
      else expect(f).toMatchObject({ shadow: false, delivered: true });
      if (!held.includes(f.session ?? "")) expect(f.holdout).toBeUndefined();
    }
    const stopWriters = stopRows().map((r) => r.session);
    expect(stopWriters.sort()).toEqual([...held, ...open].sort()); // stop rows carry the same writer ids
  });
});

describe("bounded LLM judge adapter", () => {
 const config = { llmJudgeEnabled: true, llmJudgeLocalUrl: "http://127.0.0.1:12345/judge", llmJudgeModel: "local/test", injectBudget: 20_000 };
 const logs = (): LogRow[] => readFileSync(join(home, "log", `${projectKey(repo)}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LogRow);
 const setup = async (judge: Judge, front = "on: prompt\nmatch: llm:\"A real failure\"\ndo: inject") => {
  writeFileSync(join(home, "hint.md"), `---\n${front}\n---\nCheck permissions.\n`);
  writeFileSync(join(home, "config.json"), JSON.stringify(config));
  const fake = makePi(repo);
  createReflexExtension({ judge })(fake.pi);
  await fake.emit("session_start", {});
  return fake;
 };
 test("ingress and dispatch resolve once, append one signal before its fire, and agree with captured replay", async () => {
  let calls = 0;
  const fake = await setup(async () => { calls++; return { match: true, model: "local/test", tokens_in: 3, cost_usd: 0.001 }; });
  await fake.emit("input", { text: "permission denied" });
  expect(await fake.emit("before_agent_start", { prompt: "permission denied", systemPrompt: "" })).toMatchObject({ message: { content: "Check permissions." } });
  expect(calls).toBe(1);
  const rows = logs();
  const prompt = rows.filter((row) => row.kind === "prompt");
  expect(prompt).toHaveLength(1);
  expect(prompt[0]).toMatchObject({ judges: [{ status: "true", cached: false, model: "local/test" }] });
  expect(rows.findIndex((row) => row.kind === "prompt")).toBeLessThan(rows.findIndex((row) => row.kind === "fired"));
  const parsed = parseReflex(readFileSync(join(home, "hint.md"), "utf8"), "hint.md", "user");
  if ("message" in parsed) throw new Error(parsed.message);
  const signal = { event: "prompt" as const, fields: { text: "permission denied" } };
  const captured = parseCapturedJudge(JSON.stringify({ rule_hash: parsed.hash, signal_hash: canonicalJudgeSignal(signal).hash, match: true, model: "local/test" }));
  const replay = await resolveSignal([parsed], signal, { ...DEFAULT_CONFIG, ...config }, { judge: captured.judge, offline: true });
  expect(replay.verdict.inject.map((fire) => fire.reflex.body)).toEqual(["Check permissions."]);
 });
 test("a deterministic guard makes no model request", async () => {
  let calls = 0;
  const fake = await setup(async () => { calls++; return { match: true }; }, "on: tool\nmatch: llm:\"A risky call\"\ndo: inject");
  writeFileSync(join(home, "guard.md"), "---\non: tool\nmatch: command~danger\ndo: block\n---\nNo.\n");
  await fake.emit("before_agent_start", { prompt: "work", systemPrompt: "" });
  expect(await fake.emit("tool_call", { toolName: "bash", toolCallId: "a", input: { command: "danger" } })).toMatchObject({ block: true });
  expect(calls).toBe(0);
  expect(logs().find((row) => row.kind === "tool")).not.toHaveProperty("judges");
 });
 test("cache hits retain accounting, config reload rotates the cache", async () => {
  let calls = 0;
  const fake = await setup(async (request) => { calls++; return { match: true, model: request.model }; });
  await fake.emit("before_agent_start", { prompt: "same", systemPrompt: "" });
  await fake.emit("turn_start", {});
  await fake.emit("before_agent_start", { prompt: "same", systemPrompt: "" });
  expect(calls).toBe(1);
  expect(logs().filter((row) => row.kind === "prompt").at(-1)).toMatchObject({ judges: [{ status: "true", cached: true, elapsed_ms: 0 }] });
  writeFileSync(join(home, "config.json"), JSON.stringify({ ...config, llmJudgeModel: "local/next" }));
  await fake.emit("turn_start", {});
  await fake.emit("before_agent_start", { prompt: "same", systemPrompt: "" });
  expect(calls).toBe(2);
 });
 test.each(["block", "ask"] as const)("postmerge: an approved deterministic ask cannot dispatch past a newly resolved LLM %s", async (action) => {
  const answers = action === "block" ? [true] : [true, false];
  let confirmations = 0;
  let calls = 0;
  writeFileSync(join(home, "config.json"), JSON.stringify({ ...config, llmJudgeAllowBlocks: true }));
  writeFileSync(join(home, "ask.md"), "---\non: prompt\nmatch: deploy\ndo: ask\n---\nDeploy confirmation.\n");
  writeFileSync(join(home, "llm.md"), `---\non: prompt\nmatch: llm:"A risky deploy"\ndo: ${action}\n---\nLLM ${action}.\n`);
  const fake = makePi(repo, { confirm: () => { confirmations++; return answers.shift() ?? false; } });
  createReflexExtension({ judge: async () => { calls++; return { match: true, model: "local/test" }; } })(fake.pi);
  await fake.emit("session_start", {});
  expect(await fake.emit("input", { text: "please deploy now" })).toEqual({ handled: true });
  expect(calls).toBe(1);
  expect(confirmations).toBe(action === "block" ? 1 : 2);
  expect(logs().filter((row) => row.kind === "prompt")).toHaveLength(1);
  expect(logs().filter((row) => row.kind === "fired" && row.reflex === "llm")).toEqual([expect.objectContaining({ action, delivered: true })]);
 });
 test.each(["session_branch", "pause"])("%s cancels in-flight resolution without a late fire", async (boundary) => {
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<unknown>();
  const fake = await setup(async () => { started.resolve(); return answer.promise; });
  const pending = fake.emit("before_agent_start", { prompt: "same", systemPrompt: "" });
  await started.promise;
  if (boundary === "pause") await fake.command()!.handler("pause", fake.ctx);
  else await fake.emit(boundary, {});
  answer.resolve({ match: true, model: "local/test" });
  expect(await pending).toBeUndefined();
  expect(logs().filter((row) => row.kind === "fired")).toEqual([]);
 });
 test("forecast-only gates never request a model and invalid reload clears prior evidence", async () => {
  mkdirSync(join(home, "packs", "p"), { recursive: true });
  writeFileSync(join(home, "packs", "p", "recovery.md"), FORECAST_FLOW);
  const file = join(home, "forecast.json");
  const gate = 'forecast: {"flow":"pack/recovery","step":"repair","min_samples":2,"failure_cost_usd":1,"min_value_usd":0.5}';
  writeFileSync(join(home, "hint.md"), `---\non: tool\nmatch: command~repair\ndo: inject\n${gate}\n---\nForecast hint.\n`);
  const forecast = { schema: "reflex.forecast", version: 1, corpus_hash: "a".repeat(64), rows: [{ flow_hash: forecastFlow().hash, step: "repair", facts: { stage: "?" }, n: 2, failed: 2, failure_rate: 1, cost_n: 2, median_cost_usd: 0.2, elapsed_n: 0, median_elapsed_ms: null }] };
  writeFileSync(file, JSON.stringify(forecast));
  writeFileSync(join(home, "config.json"), JSON.stringify({ ...config, forecastFile: file }));
  let requests = 0;
  const fake = makePi(repo);
  createReflexExtension({ judge: async () => { requests++; throw new Error("forecast must not request a model"); } })(fake.pi);
  await fake.emit("session_start", {});
  await fake.emit("before_agent_start", { prompt: "go", systemPrompt: "" });
  expect(await fake.emit("tool_call", { toolName: "bash", toolCallId: "a", input: { command: "repair" } })).toMatchObject({ additionalContext: "Forecast hint." });
  expect(logs().find((row) => row.kind === "tool")).toMatchObject({ forecast_checks: [{ status: "pass", expected_value_usd: 0.8 }] });
  writeFileSync(file, "{invalid");
  await fake.emit("turn_start", {}); // Re-arm the ordinary once:turn hint before testing the reloaded gate.
  await fake.emit("before_agent_start", { prompt: "go", systemPrompt: "" });
  expect(await fake.emit("tool_call", { toolName: "bash", toolCallId: "b", input: { command: "repair" } })).toBeUndefined();
  expect(logs().filter((row) => row.kind === "tool").at(-1)).toMatchObject({ forecast_checks: [{ status: "unavailable" }] });
  expect(requests).toBe(0);
 });
 test("enabled but incomplete home configuration is diagnosed only when unavailable", async () => {
  const fake = makePi(repo);
  reflex(fake.pi);
  writeFileSync(join(home, "config.json"), JSON.stringify({ llmJudgeEnabled: true }));
  await fake.emit("session_start", {});
  await fake.command()!.handler("status", fake.ctx);
  expect(fake.notifies.some((text) => text.includes("local judge unavailable"))).toBe(true);
 });
});

describe("HostProvider contract: exemptTool, onSignal, restore, reset, and getClaim", () => {
 const guardMatch = "command~git\\s+(?:push|commit)|\\btee\\b|>\\s*\\S";
 beforeEach(() => {
  mkdirSync(join(home, "packs", "custom"), { recursive: true });
  writeFileSync(join(home, "packs", "custom", "gate-write.md"), "---\non: tool\nmatch: tool~^(?:edit|write)$\ndo: block\nonce: session\n---\nno session confirmation recorded\n");
  writeFileSync(join(home, "packs", "custom", "gate-bash.md"), `---\non: tool\nmatch: ${guardMatch}\ndo: block\nonce: session\n---\nno session confirmation recorded\n`);
 });

 const CONFIRM_ENTRY = "test.session.confirmed";
 const isGate = (rule: Reflex) => rule.scope === "pack" && rule.on === "tool" && rule.do === "block" && rule.once === "session"
  && /(?:^|[/\\])custom[/\\]gate-(?:write|bash)\.md$/.test(rule.path);

 function makeContractProvider(): HostProvider {
  let confirmed = false;
  let claim: { thread: string; task?: string } | undefined;
  const isBootstrap = (cmd: string) => {
   const trimmed = cmd.trim();
   if (/[><`]|\$\(|&&|\|\||;|\n/.test(trimmed)) return false;
   const parts = trimmed.split("|").map((p) => p.trim());
   return parts.length > 0 && parts.every((p, idx) =>
    idx === 0
     ? /^(?:cd\s+[^-]\S*\s+&&\s+)?(?:[A-Z_]+=\S+\s+)*bootstrap\s+(?:init|status)\b/.test(p)
     : /^(?:tail|head|grep|jq)\b/.test(p));
  };
  return {
   id: "contract-provider",
   getClaim: () => claim,
   exemptTool(rule, signal, ctx) {
    if (!isGate(rule)) return false;
    if (confirmed || ctx?.isSub) return true;
    return signal.fields.tool === "bash" && typeof signal.fields.command === "string" && isBootstrap(signal.fields.command);
   },
   onSignal(signal, rawEvent, ctx) {
    if (signal.event !== "result" || !ctx.errorKnown || !rawEvent || typeof rawEvent !== "object") return;
    const ev = rawEvent as { toolName?: string; isError?: boolean; details?: { exitCode?: number; timedOut?: boolean } };
    if (ev.toolName !== "bash" || ev.isError || ev.details?.timedOut || (ev.details?.exitCode !== undefined && ev.details.exitCode !== 0)) return;
    try {
     const parsed = JSON.parse(signal.fields.text ?? "") as { status?: unknown; claim?: { thread?: unknown; task?: unknown } };
     if (parsed.status === "confirmed" && !confirmed) {
      confirmed = true;
      ctx.persist?.(CONFIRM_ENTRY, { session: ctx.controlSessionId });
     }
     if (parsed.claim && typeof parsed.claim.thread === "string") {
      claim = typeof parsed.claim.task === "string"
       ? { thread: parsed.claim.thread, task: parsed.claim.task }
       : { thread: parsed.claim.thread };
     }
    } catch { /* ignore non-JSON output */ }
   },
   onRestore(entries, ctx) {
    for (const entry of entries) {
     if (entry.type === "custom" && entry.customType === CONFIRM_ENTRY
      && (entry.data as { session?: unknown } | null)?.session === ctx.controlSessionId) {
      confirmed = true;
     }
    }
   },
   onReset() {
    confirmed = false;
    claim = undefined;
   },
  };
 }

 const bash = (command: string, toolCallId = "bx") => ({ toolName: "bash", toolCallId, input: { command } });
 const writeCall = { toolName: "write", toolCallId: "w1", input: { path: "f.md", content: "x" } };
 const shellWrite = { toolName: "bash", toolCallId: "b2", input: { command: "cat > out.md <<EOF\nx\nEOF" } };
 const result = (command: string, text: string, isError = false) => ({
  toolName: "bash", toolCallId: "b1", isError, details: { exitCode: isError ? 1 : 0 },
  content: [{ type: "text", text }], input: { command },
 });

 test.each([
  "bootstrap init --json | tail -3",
  "ENV_FLAG=1 bootstrap status | jq '.count'",
  "bootstrap init --json | grep -i 'git commit'",
 ])("exemptTool skips gate without spending once: session: %s", async (command) => {
  const fake = makePi(repo);
  createReflexExtension({ providers: [makeContractProvider()] })(fake.pi);
  await fake.emit("session_start", {});
  expect(await fake.emit("tool_call", bash(command))).toBeUndefined();
  expect(fake.entries().filter((e) => e.customType === "dev.reflex.spent")).toHaveLength(0);
  // First non-exempt mutation still hits the unspent block.
  expect(await fake.emit("tool_call", bash("git push origin HEAD", "b2"))).toMatchObject({ block: true });
 });

 test.each([
  "bootstrap init && git push origin HEAD",
  "bootstrap init; git commit -m fix",
  "bootstrap init > result.txt",
  "bootstrap init $(git push origin HEAD)",
  "cd /wt && git push origin HEAD",
 ])("non-exempt compound/redirect commands still block: %s", async (command) => {
  const fake = makePi(repo);
  createReflexExtension({ providers: [makeContractProvider()] })(fake.pi);
  await fake.emit("session_start", {});
  expect(await fake.emit("tool_call", bash(command))).toMatchObject({ block: true, reason: expect.stringContaining("no session confirmation recorded") });
 });

 test("onSignal confirms receipt, persists entry, updates state.claim, and survives branch/tree/compact until session_switch", async () => {
  let observed: { claim?: { thread: string; task?: string } } | undefined;
  const fake = makePi(repo);
  createReflexExtension({
   providers: [makeContractProvider()],
   observe: (state) => { observed = state; },
  })(fake.pi);
  await fake.emit("session_start", {});

  // Failed result does not confirm or set claim.
  await fake.emit("tool_result", result("bootstrap init", JSON.stringify({ status: "confirmed", claim: { thread: "t_bad" } }), true));
  expect(observed?.claim).toBeUndefined();
  expect(fake.entries().filter((e) => e.customType === CONFIRM_ENTRY)).toHaveLength(0);

  // Successful result confirms, persists, and sets claim.
  await fake.emit("tool_result", result("bootstrap init", JSON.stringify({ status: "confirmed", claim: { thread: "thr_a", task: "work" } })));
  expect(observed?.claim).toEqual({ thread: "thr_a", task: "work" });
  expect(fake.entries().filter((e) => e.customType === CONFIRM_ENTRY)).toHaveLength(1);
  expect(await fake.emit("tool_call", writeCall)).toBeUndefined();
  expect(await fake.emit("tool_call", shellWrite)).toBeUndefined();

  // Subsequent receipt updates state.claim cleanly.
  await fake.emit("tool_result", result("bootstrap status", JSON.stringify({ claim: { thread: "thr_b" } })));
  expect(observed?.claim).toEqual({ thread: "thr_b" });

  // Compaction & branch restore with matching controlSessionId retain confirmation.
  await fake.emit("session_before_compact", {});
  await fake.emit("session_compact", {});
  await fake.emit("session_branch", { reason: "branch" });
  expect(await fake.emit("tool_call", writeCall)).toBeUndefined();

  // Switching to a new controlSessionId calls onReset and re-arms the gate.
  fake.ctx.sessionManager.getSessionId = () => "session-other";
  fake.useBranch([]);
  await fake.emit("session_switch", { reason: "new" });
  expect(observed?.claim).toBeUndefined();
  expect(await fake.emit("tool_call", writeCall)).toMatchObject({ block: true, reason: expect.stringContaining("no session confirmation recorded") });
 });
});

describe("HostProvider contract: beforeBlock async confirmation & stale-switch guard", () => {
 beforeEach(() => {
  mkdirSync(join(home, "packs", "custom"), { recursive: true });
  writeFileSync(join(home, "packs", "custom", "gate-write.md"), "---\non: tool\nmatch: tool~^(?:edit|write)$\ndo: block\nonce: session\n---\nno session confirmation recorded\n");
  writeFileSync(join(home, "packs", "custom", "gate-bash.md"), "---\non: tool\nmatch: command~>\\s*\\S\ndo: block\nonce: session\n---\nno session confirmation recorded\n");
 });

 const CONFIRM_ENTRY = "test.session.confirmed";
 const writeCall = { toolName: "write", toolCallId: "w1", input: { path: "f.md", content: "x" } };
 const shellWrite = { toolName: "bash", toolCallId: "b2", input: { command: "cat > out.md <<EOF\nx\nEOF" } };

 test("beforeBlock confirms across tools without spending once: session; false/throw/timeout fail closed", async () => {
  let mode: "allow" | "deny" | "throw" | "hang" = "allow";
  let confirmed = false;
  const provider: HostProvider = {
   id: "async-gate",
   exemptTool: (_r, _s, ctx) => confirmed || Boolean(ctx?.isSub),
   async beforeBlock(_rule, _signal, ctx) {
    if (mode === "throw") throw new Error("lookup failed");
    if (mode === "hang") return await new Promise<boolean>(() => {});
    if (mode === "deny" || !ctx.isCurrent()) return false;
    confirmed = true;
    ctx.persist?.(CONFIRM_ENTRY, { session: ctx.controlSessionId });
    return true;
   },
   onReset() { confirmed = false; },
  };

  for (const m of ["deny", "throw", "hang"] as const) {
   mode = m;
   const fake = makePi(repo);
   createReflexExtension({ providers: [provider], providerTimeoutMs: 30 })(fake.pi);
   await fake.emit("session_start", {});
   expect(await fake.emit("tool_call", writeCall)).toMatchObject({ block: true, reason: expect.stringContaining("no session confirmation recorded") });
   expect(fake.entries().filter((e) => e.customType === CONFIRM_ENTRY)).toHaveLength(0);
  }

  mode = "allow";
  const fake = makePi(repo);
  createReflexExtension({ providers: [provider], providerTimeoutMs: 100 })(fake.pi);
  await fake.emit("session_start", {});
  expect(await fake.emit("tool_call", writeCall)).toBeUndefined();
  expect(await fake.emit("tool_call", shellWrite)).toBeUndefined();
  expect(fake.entries().filter((e) => e.customType === CONFIRM_ENTRY)).toHaveLength(1);
  expect(fake.entries().filter((e) => e.customType === "dev.reflex.spent")).toHaveLength(0);
 });

 test.each(["session_switch", "session_branch"] as const)("%s during in-flight beforeBlock discards confirmation and keeps new session/branch blocked", async (event) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let confirmed = false;
  let calls = 0;
  const provider: HostProvider = {
   id: "stale-guard",
   exemptTool: () => confirmed,
   async beforeBlock(_rule, _signal, ctx) {
    calls++;
    if (calls === 1) {
     started.resolve();
     await release.promise;
     if (!ctx.isCurrent()) return false;
     confirmed = true;
     ctx.persist?.(CONFIRM_ENTRY, { session: ctx.controlSessionId });
     return true;
    }
    return false;
   },
   onReset() { confirmed = false; },
  };

  const fake = makePi(repo);
  createReflexExtension({ providers: [provider], providerTimeoutMs: 1000 })(fake.pi);
  await fake.emit("session_start", {});

  const w1Promise = fake.emit("tool_call", writeCall);
  await started.promise;

  if (event === "session_switch") fake.ctx.sessionManager.getSessionId = () => "session-B";
  fake.useBranch([]);
  await fake.emit(event, event === "session_switch" ? { reason: "new" } : { reason: "branch" });
  release.resolve();

  expect(await w1Promise).toBeUndefined();
  expect(fake.entries().filter((e) => e.customType === CONFIRM_ENTRY)).toHaveLength(0);
  expect(fake.entries().filter((e) => e.customType === "dev.reflex.spent")).toHaveLength(0);

  const w2Result = await fake.emit("tool_call", { toolName: "write", toolCallId: "w2", input: { path: "f2.md", content: "y" } });
  expect(w2Result).toMatchObject({ block: true, reason: expect.stringContaining("no session confirmation recorded") });
 });
});

describe("HostProvider contract: enrichRefusal", () => {
 beforeEach(() => {
  mkdirSync(join(home, "packs", "custom"), { recursive: true });
  writeFileSync(join(home, "packs", "custom", "gate-bash.md"), "---\non: tool\nmatch: command~>\\s*\\S\ndo: block\nonce: session\n---\nno session confirmation recorded\n");
 });

 test("inserts ctx.exec-derived hint before attribution trailer and fails open on errors/timeouts", async () => {
  const ISSUE_REF = /(?:#|\/issues\/|\bissue[-_ ]?)([1-9]\d*)\b/gi;
  const BRANCH_ISSUE = /(?:^|\/)([1-9]\d*)(?=[-_/]|$)/g;
  const provider: HostProvider = {
   id: "hint-provider",
   async enrichRefusal(_rule, signal, ctx) {
    if (signal.fields.tool !== "bash" || typeof signal.fields.command !== "string" || !ctx.exec) return undefined;
    const opts = { cwd: ctx.cwd, timeout: 500 };
    let branch = "";
    try {
     const git = await ctx.exec("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], opts);
     if (git.code === 0) branch = git.stdout.trim();
    } catch { /* ignore */ }
    const issues = new Set([
     ...Array.from(signal.fields.command.matchAll(ISSUE_REF), (m) => m[1]),
     ...Array.from(branch.matchAll(ISSUE_REF), (m) => m[1]),
     ...Array.from(branch.matchAll(BRANCH_ISSUE), (m) => m[1]),
    ].filter((x): x is string => x !== undefined));
    if (!issues.size) return undefined;
    const res = await ctx.exec("tracker", ["list", "--json"], opts);
    if (res.code !== 0) return undefined;
    const payload = JSON.parse(res.stdout) as { items?: Array<{ id: string; ref?: { repo: string; number: number } }> };
    const hits = (payload.items ?? [])
     .filter((it) => it.ref && issues.has(String(it.ref.number)))
     .map((it) => `${it.ref!.repo}#${it.ref!.number}: ${it.id}`);
    return hits.length ? `Matching items:\n${hits.join("\n")}` : undefined;
   },
  };

  const calls: string[][] = [];
  const fake = makePi(repo, {
   exec: async (cmd, args) => {
    if (cmd === "git") return { code: 0, stdout: "fix/8156-something\n", stderr: "" };
    if (cmd === "tracker") {
     calls.push(args);
     return {
      code: 0,
      stdout: JSON.stringify({
       items: [
        { id: "item_9999", ref: { repo: "org/repo", number: 9999 } },
        { id: "item_8156", ref: { repo: "org/repo", number: 8156 } },
       ],
      }),
      stderr: "",
     };
    }
    return { code: 1, stdout: "", stderr: "" };
   },
  });
  createReflexExtension({ providers: [provider] })(fake.pi);
  await fake.emit("session_start", {});
  const res = await fake.emit("tool_call", { toolName: "bash", toolCallId: "b1", input: { command: "echo hi > out.txt" } }) as { block: boolean; reason: string };
  expect(res.block).toBe(true);
  expect(res.reason).toContain("no session confirmation recorded\n\nMatching items:\norg/repo#8156: item_8156\n— reflex pack/gate-bash");
  expect(res.reason).not.toContain("item_9999");
  expect(calls).toEqual([["list", "--json"]]);

  // Bad JSON / non-zero exit fails open to base refusal.
  const failingFake = makePi(repo, {
   exec: async () => ({ code: 0, stdout: "{not-json", stderr: "" }),
  });
  createReflexExtension({ providers: [provider] })(failingFake.pi);
  await failingFake.emit("session_start", {});
  const failRes = await failingFake.emit("tool_call", { toolName: "bash", toolCallId: "b2", input: { command: "echo '#8156' > out.txt" } }) as { block: boolean; reason: string };
  expect(failRes.reason).toBe("no session confirmation recorded\n— reflex pack/gate-bash");
 });
});

describe("HostProvider hardening & minor notes", () => {
 const toolRes = (command: string, text: string, toolCallId = "b1", isError = false) => ({
  toolName: "bash",
  toolCallId,
  isError,
  details: { exitCode: isError ? 1 : 0 },
  content: [{ type: "text", text }],
  input: { command },
 });

 test("uncloneable obs.ext and primitive obs fail open without dropping on: result delivery or flow stepText", async () => {
  mkdirSync(join(home, "packs", "custom"), { recursive: true });
  writeFileSync(
   join(home, "packs", "custom", "ext.md"),
   "---\nflow: 1\nstart: result text~(?!)\n---\n## facts\nstarted: yes\nfinished: yes\n\n## done\nwhen: finished=yes\nterminal: done\nExternal flow done.\n\n## working\nwhen: started=yes\nact: command~^prod$\nok: text~^done$ => finished=yes\nExternal flow step.\n\n## init\nwhen: started=?\nact: command~^init$\nok: text~^ok$ => started=yes\nExternal flow init.\n",
  );
  writeFileSync(join(home, "packs", "custom", "boom.md"), "---\non: result\nmatch: text~BOOM\ndo: inject\nonce: turn\n---\nFix BOOM by doing X.\n");

  let mode: "primitive" | "bad-active" | "fn" = "primitive";
  let observedErrors: unknown[] = [];
  const fake = makePi(repo);
  createReflexExtension({
   observe: (s) => { observedErrors = s.errors; },
   providers: [{
    id: "bad-obs-prov",
    observeExternalFlow: async (flow) => {
     if (flow.id !== "ext") return undefined;
     if (mode === "primitive") return true as unknown as never;
     if (mode === "bad-active") return { active: "yes" as unknown as boolean, facts: { started: "yes" } };
     return { active: true, facts: { started: "yes" }, ext: { fn: () => 1 } };
    },
   }],
  })(fake.pi);
  await fake.emit("session_start", {});
  expect(observedErrors).toEqual([]);

  const r1 = await fake.emit("tool_result", toolRes("echo a", "BOOM happened", "b1")) as { additionalContext?: string } | undefined;
  expect(r1?.additionalContext).toContain("Fix BOOM by doing X.");
  expect(r1?.additionalContext).not.toContain("External flow step.");

  mode = "bad-active";
  await fake.emit("turn_start", {});
  const r2 = await fake.emit("tool_result", toolRes("echo b", "BOOM again", "b2")) as { additionalContext?: string } | undefined;
  expect(r2?.additionalContext).toContain("Fix BOOM by doing X.");
  expect(r2?.additionalContext).not.toContain("External flow step.");

  mode = "fn";
  await fake.emit("turn_start", {});
  const r3 = await fake.emit("tool_result", toolRes("echo c", "BOOM third", "b3")) as { additionalContext?: string } | undefined;
  expect(r3?.additionalContext).toContain("Fix BOOM by doing X.");
  expect(r3?.additionalContext).toContain("External flow step.");
 });

 test("getClaim returning undefined clears state.claim and enrichRefusal strips leading CRLF", async () => {
  mkdirSync(join(home, "packs", "custom"), { recursive: true });
  writeFileSync(join(home, "packs", "custom", "keyed.md"), "---\nflow: 1\nstart: tool command~^work\\b\nkey: thread\n---\n## facts\ndone: yes\n\n## work\nwhen: done=?\nact: command~^work\\b\nok: text~^ok$ => done=yes\nRun work.\n\n## finished\nwhen: done=yes\nterminal: done\nDone.\n");
  writeFileSync(join(home, "packs", "custom", "block.md"), "---\non: tool\nmatch: command~^blocked\ndo: block\n---\nBase refusal.\n");

  let claim: { thread: string } | undefined;
  let observed: { claim?: { thread: string } } | undefined;
  const fake = makePi(repo);
  createReflexExtension({
   observe: (s) => { observed = s; },
   providers: [{
    id: "claim-crlf-prov",
    getClaim: () => claim,
    onSignal: (signal) => {
     if (signal.event === "result") {
      if ((signal.fields.text ?? "").includes("CLAIM")) claim = { thread: "thr_1111" };
      if ((signal.fields.text ?? "").includes("CLEAR")) claim = undefined;
     }
    },
    enrichRefusal: async () => "\r\n\r\nExtra CRLF hint.",
   }],
  })(fake.pi);
  await fake.emit("session_start", {});

  await fake.emit("tool_call", { toolName: "bash", toolCallId: "c1", input: { command: "work start" } });
  const res1 = await fake.emit("tool_result", toolRes("work start", "CLAIM", "c1")) as { additionalContext?: string } | undefined;
  expect(observed?.claim).toEqual({ thread: "thr_1111" });
  expect(res1?.additionalContext).toContain("Run work.");

  await fake.emit("tool_call", { toolName: "bash", toolCallId: "c2", input: { command: "work next" } });
  const res2 = await fake.emit("tool_result", toolRes("work next", "CLEAR", "c2")) as { additionalContext?: string } | undefined;
  expect(observed?.claim).toBeUndefined();
  expect(res2).toBeUndefined();

  const blk = await fake.emit("tool_call", { toolName: "bash", toolCallId: "b1", input: { command: "blocked now" } }) as { block?: boolean; reason?: string } | undefined;
  expect(blk?.block).toBe(true);
  expect(blk?.reason).toBe("Base refusal.\n\nExtra CRLF hint.\n— reflex pack/block");
 });

 test("throwing provider hook getters on beforeBlock, enrichRefusal, exemptTool, getClaim, and observeExternalFlow never crash toolCall, toolResult, or session restore", async () => {
  mkdirSync(join(home, "packs", "custom"), { recursive: true });
  writeFileSync(join(home, "packs", "custom", "block.md"), "---\non: tool\nmatch: command~^blocked\ndo: block\n---\nBase refusal.\n");
  writeFileSync(
   join(home, "packs", "custom", "ext.md"),
   "---\nflow: 1\nstart: result text~(?!)\n---\n## facts\nstarted: yes\nfinished: yes\n\n## done\nwhen: finished=yes\nterminal: done\nExternal flow done.\n\n## working\nwhen: started=yes\nact: command~^prod$\nok: text~^done$ => finished=yes\nExternal flow step.\n\n## init\nwhen: started=?\nact: command~^init$\nok: text~^ok$ => started=yes\nExternal flow init.\n",
  );

  let observed: { claim?: { thread: string }; errors: unknown[] } | undefined;
  const fake = makePi(repo);
  createReflexExtension({
   observe: (s) => { observed = s; },
   providers: [
    {
     id: "throwing-getters",
     get exemptTool() { throw new Error("exempt getter"); },
     get beforeBlock() { throw new Error("beforeBlock getter"); },
     get enrichRefusal() { throw new Error("enrichRefusal getter"); },
     get getClaim() { throw new Error("getClaim getter"); },
     get observeExternalFlow() { throw new Error("observe getter"); },
     get onSignal() { throw new Error("onSignal getter"); },
     get onRestore() { throw new Error("onRestore getter"); },
     get onReset() { throw new Error("onReset getter"); },
    } as never,
    {
     id: "fallback-valid",
     getClaim: () => ({ thread: "thr_fallback" }),
    },
   ],
  })(fake.pi);

  await fake.emit("session_start", {});
  expect(observed?.errors).toEqual([]);
  const callRes = await fake.emit("tool_call", { toolName: "bash", toolCallId: "b1", input: { command: "blocked cmd" } }) as { block?: boolean; reason?: string } | undefined;
  expect(callRes?.block).toBe(true);
  expect(callRes?.reason).toContain("Base refusal.");

  const resOut = await fake.emit("tool_result", toolRes("echo hi", "ok", "b2"));
  expect(resOut).toBeUndefined();
  expect(observed?.claim).toEqual({ thread: "thr_fallback" });

  await expect(fake.emit("session_tree", { newLeafId: "leaf-2" })).resolves.toBeUndefined();
  expect(observed?.claim).toEqual({ thread: "thr_fallback" });
 });
});

describe("HostProvider contract: blockForTool, keepBlockedForTurn, tool history, and async onSignal", () => {
 const bash = (command: string, toolCallId = "b1") => ({ toolName: "bash", toolCallId, input: { command } });
 const spent = (fake: Pi) => fake.entries().filter((e) => e.customType === "dev.reflex.spent");
 const toolResult = (command: string, text: string, toolCallId = "b1", isError = false) => ({
   toolName: "bash",
   toolCallId,
   isError,
   details: { exitCode: isError ? 1 : 0 },
   content: [{ type: "text", text }],
   input: { command },
 });

 test("blockForTool marks an eligible un-matched tool block, spends it once, and ignores shadow rules", async () => {
   mkdirSync(join(home, "packs", "custom"), { recursive: true });
   writeFileSync(join(home, "packs", "custom", "cp-gate.md"), "---\non: tool\nmatch: command~^never-match-cp$\ndo: block\nonce: session\n---\nAttach a thread before copying.\n");
   writeFileSync(join(home, "packs", "custom", "mv-shadow.md"), "---\non: tool\nmatch: command~^never-match-mv$\ndo: block\nonce: session\nstate: shadow\n---\nShadow copy.\n");
   const seen: string[] = [];
   const fake = makePi(repo);
   createReflexExtension({
     providers: [{
       id: "block-for-tool",
       blockForTool(rule, signal) {
         seen.push(`${rule.id}:${signal.fields.command ?? ""}`);
         return signal.fields.command === "cp a b" || signal.fields.command === "mv a b";
       },
     }],
   })(fake.pi);
   await fake.emit("session_start", {});

   expect(await fake.emit("tool_call", bash("ls"))).toBeUndefined();
   const blocked = await fake.emit("tool_call", bash("cp a b", "b2")) as { block?: boolean; reason?: string } | undefined;
   expect(blocked?.block).toBe(true);
   expect(blocked?.reason).toContain("Attach a thread before copying.");
   expect(blocked?.reason).toContain("— reflex pack/cp-gate");
   expect(spent(fake)).toHaveLength(1);
   const callsAfterSpend = seen.length;
   // Same turn: the spent block is a shadow, and a shadow rule never fires through blockForTool.
   // Repeat a command that would trigger blockForTool if invoked again and verify the callback trace does not grow.
   expect(await fake.emit("tool_call", bash("cp a b", "b3"))).toBeUndefined();
   expect(await fake.emit("tool_call", bash("mv a b", "b4"))).toBeUndefined();
   expect(spent(fake)).toHaveLength(1);
   expect(seen).toHaveLength(callsAfterSpend);
   expect(seen).toContain("cp-gate:cp a b");
   expect(seen.some((line) => line.startsWith("mv-shadow:"))).toBe(false);
 });

 test("blockForTool honors when: kind:, model~, and env: runtime metadata in OMP", async () => {
   mkdirSync(join(home, "packs", "custom"), { recursive: true });
   writeFileSync(
     join(home, "packs", "custom", "meta-gate.md"),
     "---\non: tool\nwhen: kind:reviewer, model~^claude, env:prod\nmatch: command~^never-match$\ndo: block\n---\nScoped OMP provider block.\n",
   );
   const prevKind = process.env.REFLEX_KIND;
   const prevModel = process.env.REFLEX_MODEL;
   const prevEnv = process.env.REFLEX_ENV;
   process.env.REFLEX_KIND = "reviewer";
   process.env.REFLEX_MODEL = "claude-opus-4";
   process.env.REFLEX_ENV = "prod";
   try {
     const fake = makePi(repo);
     createReflexExtension({
       providers: [{ id: "meta-prov", blockForTool: () => true }],
     })(fake.pi);
     await fake.emit("session_start", {});

     const blocked = await fake.emit("tool_call", bash("cp a b", "m1")) as { block?: boolean; reason?: string } | undefined;
     expect(blocked?.block).toBe(true);
     expect(blocked?.reason).toContain("Scoped OMP provider block.");

     process.env.REFLEX_ENV = "staging";
     expect(await fake.emit("tool_call", bash("cp a b", "m2"))).toBeUndefined();
   } finally {
     if (prevKind === undefined) delete process.env.REFLEX_KIND; else process.env.REFLEX_KIND = prevKind;
     if (prevModel === undefined) delete process.env.REFLEX_MODEL; else process.env.REFLEX_MODEL = prevModel;
     if (prevEnv === undefined) delete process.env.REFLEX_ENV; else process.env.REFLEX_ENV = prevEnv;
   }
 });

 test("keepBlockedForTurn keeps a spent tool block armed for same-turn siblings; turn_start re-arms", async () => {
   mkdirSync(join(home, "packs", "custom"), { recursive: true });
   writeFileSync(join(home, "packs", "custom", "gate.md"), "---\non: tool\nmatch: command~^(?:cp|mv)\\s\ndo: block\nonce: session\n---\nAttach a thread before changing files.\n");
   const kept: string[] = [];
   const fake = makePi(repo);
   createReflexExtension({
     providers: [{
       id: "keep-blocked",
       keepBlockedForTurn(rule) { kept.push(rule.id); return true; },
     }],
   })(fake.pi);
   await fake.emit("session_start", {});

   expect(await fake.emit("tool_call", bash("cp a b", "b1"))).toMatchObject({ block: true });
   expect(await fake.emit("tool_call", bash("mv a b", "b2"))).toMatchObject({ block: true });
   expect(spent(fake)).toHaveLength(1);
   expect(kept).toEqual(["gate", "gate"]); // consulted for each refused delivery
   await fake.emit("turn_start", {});
   expect(await fake.emit("tool_call", bash("mv c d", "b3"))).toBeUndefined();
   expect(spent(fake)).toHaveLength(1);
 });

 test("keepBlockedForTurn false demotes the spent block for same-turn siblings", async () => {
   mkdirSync(join(home, "packs", "custom"), { recursive: true });
   writeFileSync(join(home, "packs", "custom", "gate.md"), "---\non: tool\nmatch: command~^(?:cp|mv)\\s\ndo: block\nonce: session\n---\nAttach a thread before changing files.\n");
   const fake = makePi(repo);
   createReflexExtension({ providers: [{ id: "no-keep", keepBlockedForTurn: () => false }] })(fake.pi);
   await fake.emit("session_start", {});

   expect(await fake.emit("tool_call", bash("cp a b", "b1"))).toMatchObject({ block: true });
   expect(await fake.emit("tool_call", bash("mv a b", "b2"))).toBeUndefined();
   expect(spent(fake)).toHaveLength(1);
 });

 test("tool provider context carries toolHistory, getBranch, command, and result warn", async () => {
   mkdirSync(join(home, "packs", "custom"), { recursive: true });
   writeFileSync(join(home, "packs", "custom", "block.md"), "---\non: tool\nmatch: command~^block\\b\ndo: block\n---\nBase refusal.\n");
   let toolCtx: HostProviderContext | undefined;
   const fake = makePi(repo);
   createReflexExtension({
     providers: [{
       id: "ctx-provider",
       async enrichRefusal(_rule, _signal, ctx) { toolCtx = ctx; return undefined; },
       onSignal(signal, _raw, ctx) { if (signal.event === "result" && ctx.errorKnown) ctx.warn?.("provider warning"); },
     }],
   })(fake.pi);
   await fake.emit("session_start", {});

   await fake.emit("tool_call", bash("echo first", "t1"));
   await fake.emit("tool_call", { toolName: "write", toolCallId: "t2", input: { path: "f.md", content: "x" } });
   const blocked = await fake.emit("tool_call", bash("block now", "b3")) as { block?: boolean } | undefined;
   expect(blocked?.block).toBe(true);
   expect(toolCtx?.command).toBe("block now");
   expect(toolCtx?.toolHistory?.lines).toEqual(["bash echo first", "write f.md", "bash block now"]);
   expect(toolCtx?.toolHistory?.index).toBe(2);
   expect(toolCtx?.toolHistory?.rules.some((r) => r.id === "block")).toBe(true);
   expect(toolCtx?.getBranch?.()).toEqual(fake.entries());

   await fake.emit("tool_result", toolResult("block now", "ok", "b3"));
   expect(fake.notifies).toContain("provider warning");

   // Next turn resets toolHistory to the current turn window and turn-relative index
   await fake.emit("before_agent_start", { prompt: "second turn", systemPrompt: "sys" });
   const blocked2 = await fake.emit("tool_call", bash("block again", "b4")) as { block?: boolean } | undefined;
   expect(blocked2?.block).toBe(true);
   expect(toolCtx?.toolHistory?.lines).toEqual(["bash block again"]);
   expect(toolCtx?.toolHistory?.index).toBe(0);
   expect(toolCtx?.toolHistory?.rules.some((r) => r.id === "block")).toBe(true);
 });

 test("restoreBranch normalizes Windows backslash spend keys for command-keyed rules and preserves legacy hash entries", async () => {
   mkdirSync(join(home, "packs", "custom"), { recursive: true });
   const cmdRulePath = join(home, "packs", "custom", "cmd-once.md");
   const legacyRulePath = join(home, "packs", "custom", "legacy-once.md");
   writeFileSync(cmdRulePath, "---\non: tool\nmatch: command~^deploy$\ndo: block\nonce: session\n---\nDeploy once.\n");
   writeFileSync(legacyRulePath, "---\non: tool\nmatch: command~^migrate$\ndo: block\nonce: session\n---\nMigrate once.\n");

   const fake1 = makePi(repo);
   createReflexExtension()(fake1.pi);
   await fake1.emit("session_start", {});
   expect(await fake1.emit("tool_call", bash("deploy", "d1"))).toMatchObject({ block: true });
   expect(await fake1.emit("tool_call", bash("migrate", "m1"))).toMatchObject({ block: true });
   const spendEntries = spent(fake1);
   expect(spendEntries).toHaveLength(2);
   const legacyHash = (spendEntries[1]!.data as { hash: string }).hash;

   // Simulate restoring a branch containing a Windows backslash key for cmd-once and a legacy hash-only entry for legacy-once
   const fake2 = makePi(repo);
   fake2.useBranch([
     { type: "custom", customType: "dev.reflex.spent", data: { key: cmdRulePath.replace(/\//g, "\\") } },
     { type: "custom", customType: "dev.reflex.spent", data: { hash: legacyHash } },
   ]);
   createReflexExtension()(fake2.pi);
   await fake2.emit("session_start", {});

   // Both rules must remain spent after restore
   expect(await fake2.emit("tool_call", bash("deploy", "d2"))).toBeUndefined();
   expect(await fake2.emit("tool_call", bash("migrate", "m2"))).toBeUndefined();
 });

 test("async onSignal is awaited on tool results before getClaim is collected", async () => {
   const entered = Promise.withResolvers<void>();
   const release = Promise.withResolvers<void>();
   let claim: { thread: string } | undefined;
   let observed: { claim?: { thread: string } } | undefined;
   let calls = 0;
   const fake = makePi(repo);
   createReflexExtension({
     observe: (state) => { observed = state; },
     providers: [{
       id: "async-signal",
       getClaim: () => claim,
       async onSignal(signal) {
         if (signal.event !== "result") return;
         calls++;
         entered.resolve();
         await release.promise;
         claim = { thread: "thr_async" };
       },
     }],
   })(fake.pi);
   await fake.emit("session_start", {});

   const pending = fake.emit("tool_result", toolResult("echo hi", "ok", "b1"));
   await entered.promise;
   expect(observed?.claim).toBeUndefined(); // the result handler is still awaiting onSignal
   release.resolve();
   expect(await pending).toBeUndefined();
   expect(calls).toBe(1);
   expect(observed?.claim).toEqual({ thread: "thr_async" });
 });

 test("an async onSignal that settles after a session switch is discarded", async () => {
   const entered = Promise.withResolvers<void>();
   const release = Promise.withResolvers<void>();
   let claim: { thread: string } | undefined;
   let observed: { claim?: { thread: string } } | undefined;
   const fake = makePi(repo);
   createReflexExtension({
     observe: (state) => { observed = state; },
     providers: [{
       id: "stale-signal",
       getClaim: () => claim,
       async onSignal(signal) {
         if (signal.event !== "result") return;
         entered.resolve();
         await release.promise;
         if (signal.event === "result") claim = { thread: "thr_stale" };
       },
     }],
   })(fake.pi);
   await fake.emit("session_start", {});

   const pending = fake.emit("tool_result", toolResult("echo hi", "ok", "b1"));
   await entered.promise;
   fake.ctx.sessionManager.getSessionId = () => "session-B";
   fake.useBranch([]);
   await fake.emit("session_switch", { reason: "new" });
   release.resolve();
   expect(await pending).toBeUndefined();
   expect(observed?.claim).toBeUndefined();
 });
});
