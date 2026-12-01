// Vanilla Pi adapter tests: fake-host unit suite, Bun.build + install.sh --pi suite,
// and isolated pi 1.7.0 --mode rpc smoke test. Everything runs in temp dirs; never touches ~/.pi or ~/.reflex.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import reflexPi, { createPiReflexExtension, createReflexPiExtension } from "../../src/pi/index.ts";
import type { PiExtensionAPI, PiSessionEntry } from "../../src/pi/pi-upstream.d.ts";
import type { Judge } from "../../src/core/judge.ts";
import { trustHashes } from "../../src/loop/index.ts";
import type { LogRow } from "../../src/types.ts";

const REPO = join(import.meta.dir, "..", "..");
const PI_ENTRY = join(REPO, "src", "pi", "index.ts");

type StoredHandler = (event: unknown, ctx: unknown) => unknown;
type CommandDef = { description: string; handler: (args: string, ctx: unknown) => unknown };
type NotifyItem = { message: string; level?: string };

function makePiHost(
  cwd: string,
  opts: {
    sessionId?: string;
    hasUI?: boolean;
    confirm?: () => boolean;
    confirmThrows?: boolean;
    notifyThrows?: boolean;
    appendEntryThrows?: boolean;
    getBranchThrows?: boolean;
    branch?: PiSessionEntry[];
    withAgent?: { kind?: "main" | "sub"; id?: string; name?: string; depth?: number; parentId?: string };
    withSendUserMessage?: boolean;
    withModel?: { id?: string; provider?: string };
  } = {},
) {
  const handlers = new Map<string, StoredHandler[]>();
  const notifies: NotifyItem[] = [];
  const messages: unknown[] = [];
  const userMessages: string[] = [];
  const labelCalls: unknown[][] = [];
  let command: CommandDef | undefined;
  let branch: PiSessionEntry[] = structuredClone(opts.branch ?? []);
  let sessionId = opts.sessionId ?? "pi-session-1";
  let getBranchThrows = opts.getBranchThrows ?? false;

  const ctx: Record<string, unknown> = {
    ui: {
      notify: (message: string, level?: string) => {
        if (opts.notifyThrows) throw new Error("ui notify failed");
        notifies.push({ message, level });
      },
      confirm: async () => {
        if (opts.confirmThrows) throw new Error("ui confirm failed");
        return opts.confirm ? opts.confirm() : false;
      },
      select: async () => undefined,
    },
    hasUI: opts.hasUI ?? true,
    cwd,
    ...(opts.withAgent ? { agent: opts.withAgent } : {}),
    ...(opts.withModel ? { model: opts.withModel } : {}),
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => {
        if (getBranchThrows) throw new Error("branch unreadable");
        return structuredClone(branch);
      },
    },
  };

  const pi: Record<string, unknown> = {
    on: (event: string, handler: StoredHandler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerCommand: (_name: string, def: CommandDef) => {
      command = def;
    },
    setLabel: (...args: unknown[]) => {
      labelCalls.push(args);
    },
    sendMessage: (msg: unknown) => {
      messages.push(msg);
    },
    appendEntry: (customType: string, data?: unknown) => {
      if (opts.appendEntryThrows) throw new Error("appendEntry failed");
      branch.push({ type: "custom", customType, data });
    },
    ...(opts.withSendUserMessage
      ? {
          sendUserMessage: (content: string) => {
            userMessages.push(content);
          },
        }
      : {}),
  };

  const emit = async (event: string, ev: unknown = {}): Promise<unknown> => {
    let result: unknown;
    for (const h of handlers.get(event) ?? []) {
      const reply = await h(ev, ctx);
      if (reply !== undefined) result = reply;
    }
    return result;
  };

  return {
    pi: pi as unknown as PiExtensionAPI,
    ctx,
    notifies,
    messages,
    userMessages,
    labelCalls,
    registeredEvents: () => [...handlers.keys()],
    command: () => command,
    entries: () => structuredClone(branch),
    setSessionId: (next: string) => {
      sessionId = next;
    },
    setBranch: (next: PiSessionEntry[]) => {
      branch = structuredClone(next);
    },
    setGetBranchThrows: (next: boolean) => {
      getBranchThrows = next;
    },
    emit,
    runCommand: async (args = "") => {
      if (!command) throw new Error("/reflex command not registered");
      await command.handler(args, ctx);
    },
  };
}

function readLogRows(home: string): LogRow[] {
  const logDir = join(home, "log");
  if (!existsSync(logDir)) return [];
  return readdirSync(logDir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .flatMap((file) =>
      readFileSync(join(logDir, file), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as LogRow),
    );
}

function writeProjectRule(repo: string, name: string, content: string): string {
  const dir = join(repo, ".reflex");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, content, "utf8");
  return path;
}

function trustFile(home: string, path: string): void {
  const hash = createHash("sha256").update(readFileSync(path, "utf8")).digest("hex");
  trustHashes(home, [hash]);
}

const ENV_KEYS = [
  "REFLEX_HOME",
  "PI_CODING_AGENT_DIR",
  "HOME",
  "USERPROFILE",
  "REFLEX_HOST_VERSION",
  "REFLEX_KIND",
  "REFLEX_ENV",
  "REFLEX_MODEL",
] as const;

let roots: string[] = [];
let savedEnv: Record<string, string | undefined> = {};

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  roots = [];
});

describe("pi adapter (fake host)", () => {
  test("exports, registers Pi 1.7.0 events, never calls 1-arg setLabel, and has zero OMP imports", () => {
    expect(createReflexPiExtension).toBe(createPiReflexExtension);
    const home = makeTemp("pi-home-");
    const repo = makeTemp("pi-repo-");
    process.env.REFLEX_HOME = home;

    const host = makePiHost(repo, { sessionId: "pi-reg-1" });
    reflexPi(host.pi);

    const events = new Set(host.registeredEvents());
    for (const ev of [
      "session_start",
      "session_tree",
      "session_before_compact",
      "session_compact",
      "session_shutdown",
      "model_select",
      "input",
      "before_agent_start",
      "agent_start",
      "agent_end",
      "agent_before_settle",
      "turn_start",
      "turn_end",
      "tool_call",
      "tool_result",
    ]) {
      expect(events.has(ev)).toBe(true);
    }
    expect(events.has("session_stop")).toBe(false);
    expect(host.command()).toBeDefined();
    expect(host.labelCalls).toEqual([]);

    for (const file of ["index.ts", "pi-upstream.d.ts"]) {
      const text = readFileSync(join(REPO, "src", "pi", file), "utf8");
      expect(text).not.toContain("@oh-my-pi/");
      expect(text).not.toContain("../omp/");
    }
  });

  test("session provenance, REFLEX_HOST_VERSION, trust, /reflex commands, shutdown idempotency, and once: session isolation", async () => {
    const home = makeTemp("pi-home-");
    const repo = makeTemp("pi-repo-");
    process.env.REFLEX_HOME = home;
    process.env.REFLEX_HOST_VERSION = "1.7.0";

    const rulePath = writeProjectRule(
      repo,
      "pi-once.md",
      "---\non: prompt\nmatch: text~pi-once\ndo: inject\nonce: session\n---\nPi once guidance.\n",
    );

    const s1 = makePiHost(repo, { sessionId: "pi-s1", withSendUserMessage: true });
    createPiReflexExtension()(s1.pi);
    await s1.emit("session_start", { reason: "startup" });

    // Untrusted project rule stays inert until /reflex trust
    expect(await s1.emit("before_agent_start", { messageType: "user", prompt: "pi-once", systemPrompt: "" })).toBeUndefined();

    await s1.runCommand("trust");
    expect(s1.notifies.some((n) => n.message.includes("trusted 1 file(s)"))).toBe(true);

    // First prompt injects and spends immediately without message_start
    const p1 = await s1.emit("before_agent_start", { messageType: "user", prompt: "pi-once", systemPrompt: "" });
    expect(p1).toEqual({ message: { customType: "reflex", content: "Pi once guidance.", display: false } });

    // Custom message runs are skipped
    expect(await s1.emit("before_agent_start", { messageType: "custom", message: { content: "pi-once" }, systemPrompt: "" })).toBeUndefined();

    // Second prompt sees once: session spent
    expect(await s1.emit("before_agent_start", { messageType: "user", prompt: "pi-once", systemPrompt: "" })).toBeUndefined();

    await s1.runCommand("status");
    const statusMsg = s1.notifies.at(-1)?.message ?? "";
    expect(statusMsg).toContain("1 loaded (1 active");
    expect(statusMsg).toContain('"promptVeto":"input-handled"');

    await s1.runCommand("help");
    expect(s1.notifies.at(-1)?.message).toContain("/reflex [status]");
    await s1.runCommand("pause");
    expect(s1.notifies.at(-1)?.message).toContain("reflex paused");
    await s1.runCommand("resume");
    expect(s1.notifies.at(-1)?.message).toContain("reflex resumed");
    await s1.runCommand("check");
    expect(s1.notifies.at(-1)?.message).toContain("reflex check");
    await s1.runCommand("learn");
    expect(s1.notifies.at(-1)?.message).toContain("reflex learn");
    await s1.runCommand("report");
    expect(s1.notifies.at(-1)?.message).toContain("reflex report");

    // Shutdown idempotency
    await s1.emit("session_shutdown", { reason: "new" });
    await s1.emit("session_shutdown", { reason: "new" });

    const s1Rows = readLogRows(home);
    const s1Session = s1Rows.find(
      (r): r is Extract<LogRow, { kind: "session" }> => r.kind === "session" && r.session === "pi-s1",
    );
    expect(s1Session).toBeDefined();
    expect(s1Session?.host).toBe("pi");
    expect(s1Session?.hostVersion).toBe("1.7.0");
    expect(typeof s1Session?.hostRulebook).toBe("string");
    expect(s1Rows.filter((r) => r.kind === "end" && r.session === "pi-s1")).toHaveLength(1);
    expect(s1Rows.filter((r) => r.kind === "fired" && r.reflex === "pi-once" && r.delivered)).toHaveLength(1);

    // New session gets fresh once: session allowance
    trustFile(home, rulePath);
    const s2 = makePiHost(repo, { sessionId: "pi-s2" });
    createPiReflexExtension()(s2.pi);
    await s2.emit("session_start", { reason: "new", previousSessionFile: join(home, "pi-s1.jsonl") });
    const p3 = await s2.emit("before_agent_start", { messageType: "user", prompt: "pi-once", systemPrompt: "" });
    expect(p3).toEqual({ message: { customType: "reflex", content: "Pi once guidance.", display: false } });
    expect(await s2.emit("before_agent_start", { messageType: "user", prompt: "pi-once", systemPrompt: "" })).toBeUndefined();
    expect(readLogRows(home).filter((r) => r.kind === "fired" && r.reflex === "pi-once" && r.delivered)).toHaveLength(2);
  });

  test("input veto returns { action: 'handled' } for block and declined ask, and bridges approved ask", async () => {
    const home = makeTemp("pi-home-");
    const repo = makeTemp("pi-repo-");
    process.env.REFLEX_HOME = home;

    trustFile(
      home,
      writeProjectRule(repo, "blk.md", "---\non: prompt\nmatch: text~^forbid-pi$\ndo: block\n---\nBlocked in Pi.\n"),
    );
    trustFile(
      home,
      writeProjectRule(repo, "ask.md", "---\non: prompt\nmatch: text~^careful-pi$\ndo: ask\n---\nSure in Pi?\n"),
    );
    trustFile(
      home,
      writeProjectRule(repo, "hint.md", "---\non: prompt\nmatch: text~careful-pi\ndo: inject\n---\nApproved hint.\n"),
    );

    let confirmAnswer = false;
    const host = makePiHost(repo, { sessionId: "pi-input", confirm: () => confirmAnswer });
    createPiReflexExtension()(host.pi);
    await host.emit("session_start", {});

    expect(await host.emit("input", { text: "/reflex status", source: "interactive" })).toBeUndefined();

    const blocked = await host.emit("input", { text: "forbid-pi", source: "interactive" });
    expect(blocked).toEqual({ action: "handled" });
    expect(host.notifies.some((n) => n.message.includes("Blocked in Pi.") && n.message.includes("reflex project/blk"))).toBe(true);

    const declined = await host.emit("input", { text: "careful-pi", source: "interactive" });
    expect(declined).toEqual({ action: "handled" });

    confirmAnswer = true;
    const approved = await host.emit("input", { text: "careful-pi", source: "interactive" });
    expect(approved).toBeUndefined();
    const prep = await host.emit("before_agent_start", { messageType: "user", prompt: "careful-pi", systemPrompt: "" });
    expect(prep).toEqual({ message: { customType: "reflex", content: "Approved hint.", display: false } });
    expect(readLogRows(home).some((r) => r.kind === "override" && r.reflex === "ask")).toBe(true);
  });

  test("tool_call block, ask fail-closed, reflex:replay, on:tool inject queue, and tool_result content append", async () => {
    const home = makeTemp("pi-home-");
    const repo = makeTemp("pi-repo-");
    process.env.REFLEX_HOME = home;

    trustFile(
      home,
      writeProjectRule(repo, "blk.md", "---\non: tool\nmatch: command~^blk-cmd\ndo: block\n---\nCmd blocked.\n"),
    );
    trustFile(
      home,
      writeProjectRule(repo, "ask.md", "---\non: tool\nmatch: command~^ask-cmd\ndo: ask\n---\nAllow cmd?\n"),
    );
    trustFile(
      home,
      writeProjectRule(repo, "tool-inj.md", "---\non: tool\nmatch: tool~^bash$,command~^echo\ndo: inject\n---\nTool queued note.\n"),
    );
    trustFile(
      home,
      writeProjectRule(repo, "res-fail.md", "---\non: result\nmatch: tool~^bash$,text~FAIL_MARKER\nwhen: failed\ndo: inject\n---\nFailed remedy.\n"),
    );
    trustFile(
      home,
      writeProjectRule(
        repo,
        "hold-write.md",
        "---\non: tool\nmatch: path~secret\\.txt\ndo: ask\n---\nConfirm write to secret.txt?\n",
      ),
    );

    let confirmAnswer = false;
    const hostUI = makePiHost(repo, { sessionId: "pi-tool-ui", hasUI: true, confirm: () => confirmAnswer });
    createPiReflexExtension()(hostUI.pi);
    await hostUI.emit("session_start", {});

    expect(await hostUI.emit("tool_call", { toolName: "bash", toolCallId: "c1", input: { command: "blk-cmd" } })).toEqual({
      block: true,
      reason: "Cmd blocked.\n— reflex project/blk",
    });

    const askDeclined = (await hostUI.emit("tool_call", {
      toolName: "bash",
      toolCallId: "c2",
      input: { command: "ask-cmd" },
    })) as { block: boolean; reason: string };
    expect(askDeclined.block).toBe(true);
    expect(askDeclined.reason).toContain("Allow cmd?");
    expect(askDeclined.reason).toContain("— reflex project/ask");

    // Held write + reflex:replay <id>
    const writeInput: Record<string, unknown> = { path: "secret.txt", content: "top-secret-payload" };
    const heldBlock = (await hostUI.emit("tool_call", {
      toolName: "write",
      toolCallId: "c-hold",
      input: writeInput,
    })) as { block: boolean; reason: string };
    expect(heldBlock.block).toBe(true);
    const idMatch = /reflex:replay ([0-9a-f]{8})/.exec(heldBlock.reason);
    expect(idMatch).not.toBeNull();
    const holdId = idMatch![1]!;

    // Unknown replay id fails closed
    const badReplay = (await hostUI.emit("tool_call", {
      toolName: "write",
      toolCallId: "c-bad-replay",
      input: { path: "secret.txt", content: "reflex:replay deadbeef" },
    })) as { block: boolean; reason: string };
    expect(badReplay.block).toBe(true);

    // Approve and replay
    confirmAnswer = true;
    const replayInput: Record<string, unknown> = { path: "secret.txt", content: `reflex:replay ${holdId}` };
    const replayed = (await hostUI.emit("tool_call", {
      toolName: "write",
      toolCallId: "c-replay",
      input: replayInput,
    })) as { input: Record<string, unknown> };
    expect(replayed).toEqual({ input: { path: "secret.txt", content: "top-secret-payload" } });
    expect(replayInput).toEqual({ path: "secret.txt", content: "top-secret-payload" });

    // on: tool inject queues for tool_result and tool_result preserves structuredContent and appends content
    const tcOk = await hostUI.emit("tool_call", { toolName: "bash", toolCallId: "c-inj", input: { command: "echo hi" } });
    expect(tcOk).toBeUndefined();
    const tr = (await hostUI.emit("tool_result", {
      toolName: "bash",
      toolCallId: "c-inj",
      input: { command: "echo hi" },
      isError: true,
      structuredContent: { ok: false },
      content: [{ type: "text", text: "FAIL_MARKER happened" }],
    })) as { content: { type: string; text: string }[]; structuredContent?: unknown; additionalContext?: unknown };

    expect(tr.additionalContext).toBeUndefined();
    expect(tr.structuredContent).toEqual({ ok: false });
    expect(tr.content[0]).toEqual({ type: "text", text: "FAIL_MARKER happened" });
    expect(tr.content[1]?.type).toBe("text");
    expect(tr.content[1]?.text).toContain("Tool queued note.");
    expect(tr.content[1]?.text).toContain("Failed remedy.");

    // Headless hasUI: false fails closed with delivered: false
    const headless = makePiHost(repo, { sessionId: "pi-tool-noui", hasUI: false });
    createPiReflexExtension()(headless.pi);
    await headless.emit("session_start", {});
    const askNoUI = (await headless.emit("tool_call", {
      toolName: "bash",
      toolCallId: "c3",
      input: { command: "ask-cmd" },
    })) as { block: boolean; reason: string };
    expect(askNoUI.block).toBe(true);
    expect(askNoUI.reason).toContain("needs confirmation, no UI");

    const rows = readLogRows(home);
    expect(rows.some((r) => r.kind === "fired" && r.session === "pi-tool-ui" && r.reflex === "ask" && r.delivered === true)).toBe(true);
    expect(rows.some((r) => r.kind === "fired" && r.session === "pi-tool-noui" && r.reflex === "ask" && r.delivered === false)).toBe(true);
  });

  test("agent_before_settle handles stop rules, direct agent_before_settle({}) with FACT + [took], compact, and session_tree", async () => {
    const home = makeTemp("pi-home-");
    const repo = makeTemp("pi-repo-");
    process.env.REFLEX_HOME = home;

    trustFile(
      home,
      writeProjectRule(
        repo,
        "pi-flow.md",
        [
          "---",
          "flow: 1",
          "start: prompt text~\\bpi-verify\\b",
          "---",
          "## facts",
          "verified: yes",
          "",
          "## done",
          "when: verified=yes",
          "terminal: done",
          "Verified on Pi.",
          "",
          "## check",
          "when: verified=?",
          "act: tool~^bash$,command~^pnpm test$",
          "ok: => verified=yes",
          "Run pnpm test before settling.",
          "",
        ].join("\n"),
      ),
    );
    trustFile(
      home,
      writeProjectRule(
        repo,
        "stop-blk.md",
        "---\non: stop\nonce: session\nmatch: text~FORCE_STOP_BLOCK\ndo: block\n---\nFinish checklist first.\n",
      ),
    );

    const host = makePiHost(repo, { sessionId: "pi-settle-1" });
    createPiReflexExtension({ newWriterId: () => "writer-fixed" })(host.pi);
    await host.emit("session_start", {});

    // Stop rule block via agent_end + agent_before_settle
    await host.emit("before_agent_start", { messageType: "user", prompt: "go", systemPrompt: "" });
    const msgs = [{ role: "assistant", content: [{ type: "text", text: "FORCE_STOP_BLOCK" }] }];
    await host.emit("agent_end", { messages: msgs });
    const blockedSettle = (await host.emit("agent_before_settle", {
      entries: [],
      continue: false,
      messages: msgs,
    })) as { continue: boolean; entries: { type: string; customType: string; content: string; display: boolean }[] };
    expect(blockedSettle).toEqual({
      continue: true,
      entries: [
        {
          type: "custom_message",
          customType: "reflex",
          content: "Finish checklist first.\n— reflex project/stop-blk",
          display: false,
        },
      ],
    });

    // Flow start + direct agent_before_settle({}) + compaction + FACT + [took 0.42s]
    await host.emit("turn_start", {});
    await host.emit("before_agent_start", { messageType: "user", prompt: "pi-verify now", systemPrompt: "" });
    const flowBlocked = (await host.emit("agent_before_settle", {})) as { continue: boolean; entries: unknown[] };
    expect(flowBlocked.continue).toBe(true);
    expect(flowBlocked.entries).toHaveLength(1);

    // Compaction preserves active flow & spent state
    await host.emit("session_before_compact", {});
    await host.emit("session_compact", {});
    const flowStillBlocked = (await host.emit("agent_before_settle", {})) as { continue: boolean };
    expect(flowStillBlocked.continue).toBe(true);

    // Complete check via FACT + [took 0.42s]
    await host.emit("tool_call", { toolName: "bash", toolCallId: "fc1", input: { command: "pnpm test" } });
    await host.emit("tool_result", {
      toolName: "bash",
      toolCallId: "fc1",
      input: { command: "pnpm test" },
      isError: false,
      content: [{ type: "text", text: "PASS\nFACT verified=yes\n\n[took 0.42s]\n" }],
    });
    expect(await host.emit("agent_before_settle", {})).toBeUndefined();

    // session_tree rotates writer and logs new session row
    await host.emit("session_tree", {});
    const sessions = readLogRows(home).filter((r) => r.kind === "session");
    expect(sessions.length).toBeGreaterThanOrEqual(2);
  });

  test("supports profiles.json, REFLEX_KIND, REFLEX_ENV, REFLEX_MODEL, and model_select without ctx.agent", async () => {
    const home = makeTemp("pi-home-");
    const repo = makeTemp("pi-repo-");
    process.env.REFLEX_HOME = home;
    process.env.REFLEX_KIND = "coder";
    process.env.REFLEX_ENV = "ci";

    const profilesPath = writeProjectRule(
      repo,
      "profiles.json",
      JSON.stringify({ kinds: { coder: { write: [repo] } } }),
    );
    trustFile(home, profilesPath);
    trustFile(
      home,
      writeProjectRule(
        repo,
        "coder-rule.md",
        "---\non: tool\nmatch: tool~^write$,outside~.\nwhen: kind:coder,env:ci,model~claude\ndo: block\n---\nCoder write outside repo blocked.\n",
      ),
    );

    const host = makePiHost(repo, { sessionId: "pi-prof" });
    createPiReflexExtension()(host.pi);
    await host.emit("session_start", {});
    await host.emit("model_select", { model: { id: "claude-sonnet-4" } });

    const outsidePath = join(makeTemp("outside-"), "escape.txt");
    const blocked = (await host.emit("tool_call", {
      toolName: "write",
      toolCallId: "p1",
      input: { path: outsidePath, content: "x" },
    })) as { block?: boolean; reason?: string } | undefined;
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toMatch(
      /^Coder write outside repo blocked\.\n\nreflex held this write call as [0-9a-f]{8}\. [^\n]+\n— reflex project\/coder-rule$/,
    );

    const insidePath = join(repo, "ok.txt");
    expect(
      await host.emit("tool_call", {
        toolName: "write",
        toolCallId: "p2",
        input: { path: insidePath, content: "x" },
      }),
    ).toBeUndefined();
  });

  test("error boundaries: non-tool_call handlers never throw; tool_call fails closed on internal error", async () => {
    const home = makeTemp("pi-home-");
    const repo = makeTemp("pi-repo-");
    process.env.REFLEX_HOME = home;

    trustFile(
      home,
      writeProjectRule(
        repo,
        "llm-tool.md",
        "---\non: tool\nmatch: llm:is it safe\ndo: block\n---\nLLM judge blocked.\n",
      ),
    );
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ llmJudgeEnabled: true, llmJudgeLocalUrl: "http://127.0.0.1:9999", llmJudgeModel: "local", llmJudgeAllowBlocks: true }),
      "utf8",
    );

    const brokenJudge: Judge = () => {
      throw new Error("boom in judge");
    };

    const host = makePiHost(repo, {
      sessionId: "pi-err",
      notifyThrows: true,
      confirmThrows: true,
      appendEntryThrows: true,
      getBranchThrows: true,
    });
    createPiReflexExtension({ judge: brokenJudge })(host.pi);

    await host.emit("session_start", {});
    await host.emit("input", { text: "hello", source: "interactive" });
    await host.emit("before_agent_start", { messageType: "user", prompt: "hello", systemPrompt: "" });
    await host.emit("tool_result", { toolName: "bash", toolCallId: "c1", content: [{ type: "text", text: "ok" }] });
    await host.emit("agent_before_settle", {});
    await host.runCommand("status");
    await host.emit("session_shutdown", {});

    // tool_call must fail closed when an internal exception escapes evaluation
    const brokenHost = makePiHost(repo, { sessionId: "pi-err-tc" });
    const throwingEvaluateJudge: Judge = () => {
      throw new Error("internal boom");
    };
    // Force an internal error inside gateTool by poisoning armed/judge lookup via throwing Object getter on input
    createPiReflexExtension({ judge: throwingEvaluateJudge })(brokenHost.pi);
    await brokenHost.emit("session_start", {});
    const evilEvent = {
      toolName: "bash",
      toolCallId: "evil-1",
      get input(): Record<string, unknown> {
        throw new Error("unexpected getter failure");
      },
    };
    const tcErr = (await brokenHost.emit("tool_call", evilEvent)) as { block?: boolean; reason?: string } | undefined;
    expect(tcErr?.block).toBe(true);
    expect(typeof tcErr?.reason).toBe("string");
  });

  test("HostProvider beforeBlock and enrichRefusal hooks work cleanly on tool_call", async () => {
    const home = makeTemp("pi-home-");
    const repo = makeTemp("pi-repo-");
    process.env.REFLEX_HOME = home;

    trustFile(
      home,
      writeProjectRule(
        repo,
        "prov-blk.md",
        "---\non: tool\nmatch: command~^deploy\ndo: block\n---\nDeploy blocked.\n",
      ),
    );

    let exempt = false;
    const host = makePiHost(repo, { sessionId: "pi-prov" });
    createPiReflexExtension({
      providers: [
        {
          id: "test-provider",
          beforeBlock: async () => exempt,
          enrichRefusal: async () => "Provider detail: run check first.",
        },
      ],
    })(host.pi);
    await host.emit("session_start", {});

    const refused = (await host.emit("tool_call", {
      toolName: "bash",
      toolCallId: "pv1",
      input: { command: "deploy prod" },
    })) as { block?: boolean; reason?: string } | undefined;
    expect(refused).toEqual({
      block: true,
      reason: "Deploy blocked.\n\nProvider detail: run check first.\n— reflex project/prov-blk",
    });

    exempt = true;
    expect(
      await host.emit("tool_call", {
        toolName: "bash",
        toolCallId: "pv2",
        input: { command: "deploy prod" },
      }),
    ).toBeUndefined();
  });

  test("on: tool inject without toolCallId logs delivered: false and does not spend once: session", async () => {
    const home = makeTemp("pi-home-");
    const repo = makeTemp("pi-repo-");
    process.env.REFLEX_HOME = home;

    trustFile(
      home,
      writeProjectRule(
        repo,
        "inj-t.md",
        "---\non: tool\nmatch: tool~^bash$,command~^echo\ndo: inject\nonce: session\n---\nTool inject note.\n",
      ),
    );

    const host = makePiHost(repo, { sessionId: "pi-no-id" });
    createPiReflexExtension()(host.pi);
    await host.emit("session_start", {});

    // Call 1 without toolCallId: cannot queue to tool_result, so must not log delivered: true or spend once: session
    expect(
      await host.emit("tool_call", { toolName: "bash", input: { command: "echo hi" } }),
    ).toBeUndefined();
    expect(
      await host.emit("tool_result", {
        toolName: "bash",
        input: { command: "echo hi" },
        isError: false,
        content: [{ type: "text", text: "hi" }],
      }),
    ).toBeUndefined();

    // Call 2 with toolCallId: still active, logs delivered: true, and delivers in tool_result
    expect(
      await host.emit("tool_call", { toolName: "bash", toolCallId: "tc-with-id", input: { command: "echo hi" } }),
    ).toBeUndefined();
    const tr2 = (await host.emit("tool_result", {
      toolName: "bash",
      toolCallId: "tc-with-id",
      input: { command: "echo hi" },
      isError: false,
      content: [{ type: "text", text: "hi" }],
    })) as { content: { type: string; text: string }[] } | undefined;
    expect(tr2?.content[1]).toEqual({ type: "text", text: "Tool inject note." });

    // Call 3 with toolCallId: now once: session is spent (shadow: true, delivered: false)
    expect(
      await host.emit("tool_call", { toolName: "bash", toolCallId: "tc-after", input: { command: "echo hi" } }),
    ).toBeUndefined();
    expect(
      await host.emit("tool_result", {
        toolName: "bash",
        toolCallId: "tc-after",
        input: { command: "echo hi" },
        isError: false,
        content: [{ type: "text", text: "hi" }],
      }),
    ).toBeUndefined();

    const fired = readLogRows(home).filter(
      (r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired" && r.reflex === "inj-t",
    );
    expect(fired).toHaveLength(3);
    expect(fired[0]?.shadow).toBe(false);
    expect(fired[0]?.delivered).toBe(false);
    expect(fired[0]?.call).toBeUndefined();
    expect(fired[1]?.shadow).toBe(false);
    expect(fired[1]?.delivered).toBe(true);
    expect(fired[1]?.call).toBe("tc-with-id");
    expect(fired[2]?.shadow).toBe(true);
    expect(fired[2]?.delivered).toBe(false);
    expect(fired[2]?.call).toBe("tc-after");
  });

  test("session_start reason:new resets paused/spent/flow/writer/endedSessionId even when getBranch throws or sessionId is reused", async () => {
    const home = makeTemp("pi-home-");
    const repo = makeTemp("pi-repo-");
    process.env.REFLEX_HOME = home;

    trustFile(
      home,
      writeProjectRule(
        repo,
        "once-p.md",
        "---\non: prompt\nmatch: text~^greet$\ndo: inject\nonce: session\n---\nFresh session greet.\n",
      ),
    );
    trustFile(
      home,
      writeProjectRule(repo, "blk-p.md", "---\non: prompt\nmatch: text~^forbid$\ndo: block\n---\nBlocked prompt.\n"),
    );
    trustFile(
      home,
      writeProjectRule(
        repo,
        "flow-p.md",
        [
          "---",
          "flow: 1",
          "start: prompt text~\\bstart-flow\\b",
          "---",
          "## facts",
          "done_flag: yes",
          "",
          "## done",
          "when: done_flag=yes",
          "terminal: done",
          "Done.",
          "",
          "## step1",
          "when: done_flag=?",
          "act: tool~^bash$,command~^true$",
          "ok: => done_flag=yes",
          "Run true first.",
          "",
        ].join("\n"),
      ),
    );

    const host = makePiHost(repo, { sessionId: "pi-reused" });
    createPiReflexExtension()(host.pi);
    await host.emit("session_start", { reason: "startup" });

    // Session 1: spend once:session, start flow, pause, and run a tool to journal WRITER_TYPE
    expect(await host.emit("before_agent_start", { messageType: "user", prompt: "greet", systemPrompt: "" })).toEqual({
      message: { customType: "reflex", content: "Fresh session greet.", display: false },
    });
    await host.emit("before_agent_start", { messageType: "user", prompt: "start-flow", systemPrompt: "" });
    expect((await host.emit("agent_before_settle", {})) as { continue?: boolean }).toEqual(
      expect.objectContaining({ continue: true }),
    );
    await host.emit("tool_call", { toolName: "bash", toolCallId: "t1", input: { command: "ls" } });
    await host.runCommand("pause");
    expect(await host.emit("input", { text: "forbid", source: "interactive" })).toBeUndefined();
    await host.emit("session_shutdown", { reason: "new" });

    // Session 2 (new sessionId, getBranch throws): paused, once:session, and stale flow must not leak
    host.setSessionId("pi-new-throw");
    host.setGetBranchThrows(true);
    await host.emit("session_start", { reason: "new" });

    expect(await host.emit("input", { text: "forbid", source: "interactive" })).toEqual({ action: "handled" });
    expect(await host.emit("before_agent_start", { messageType: "user", prompt: "greet", systemPrompt: "" })).toEqual({
      message: { customType: "reflex", content: "Fresh session greet.", display: false },
    });
    expect(await host.emit("agent_before_settle", {})).toBeUndefined();
    await host.emit("session_shutdown", { reason: "new" });

    // Session 3 (reused sessionId "pi-reused", fresh empty branch): must journal WRITER_TYPE and emit a new end row
    host.setGetBranchThrows(false);
    host.setBranch([]);
    host.setSessionId("pi-reused");
    await host.emit("session_start", { reason: "new" });
    await host.emit("tool_call", { toolName: "bash", toolCallId: "t3", input: { command: "ls" } });
    expect(host.entries().some((e) => e.type === "custom" && e.customType === "dev.reflex.writer")).toBe(true);
    await host.emit("session_shutdown", { reason: "quit" });

    const rows = readLogRows(home);
    expect(rows.filter((r) => r.kind === "end" && r.session === "pi-reused")).toHaveLength(2);
    expect(rows.filter((r) => r.kind === "end" && r.session === "pi-new-throw")).toHaveLength(1);
  });

  test("reflex:replay on frozen event.input fails closed without deleting held payload", async () => {
    const home = makeTemp("pi-home-");
    const repo = makeTemp("pi-repo-");
    process.env.REFLEX_HOME = home;

    trustFile(
      home,
      writeProjectRule(
        repo,
        "hold-write.md",
        "---\non: tool\nmatch: path~secret\\.txt\ndo: ask\n---\nConfirm write to secret.txt?\n",
      ),
    );

    let confirmAnswer = false;
    const host = makePiHost(repo, { sessionId: "pi-frozen-replay", hasUI: true, confirm: () => confirmAnswer });
    createPiReflexExtension()(host.pi);
    await host.emit("session_start", {});

    const heldBlock = (await host.emit("tool_call", {
      toolName: "write",
      toolCallId: "c-hold",
      input: { path: "secret.txt", content: "top-secret-payload" },
    })) as { block: boolean; reason: string };
    const holdId = /reflex:replay ([0-9a-f]{8})/.exec(heldBlock.reason)![1]!;

    confirmAnswer = true;
    const frozenRes = (await host.emit("tool_call", {
      toolName: "write",
      toolCallId: "c-frozen",
      input: Object.freeze({ path: "secret.txt", content: `reflex:replay ${holdId}` }),
    })) as { block?: boolean; reason?: string };
    expect(frozenRes).toEqual({
      block: true,
      reason: "reflex: replay failed; resend the full call.",
    });

    // Retry immediately with a mutable input object: held payload must still be intact
    const mutableInput: Record<string, unknown> = { path: "secret.txt", content: `reflex:replay ${holdId}` };
    const mutableRes = (await host.emit("tool_call", {
      toolName: "write",
      toolCallId: "c-mutable",
      input: mutableInput,
    })) as { input?: Record<string, unknown> };
    expect(mutableRes).toEqual({ input: { path: "secret.txt", content: "top-secret-payload" } });
    expect(mutableInput).toEqual({ path: "secret.txt", content: "top-secret-payload" });

    // Once consumed, subsequent replay of same ID fails as no held call
    const afterRes = (await host.emit("tool_call", {
      toolName: "write",
      toolCallId: "c-after",
      input: { path: "secret.txt", content: `reflex:replay ${holdId}` },
    })) as { block?: boolean; reason?: string };
    expect(afterRes.block).toBe(true);
    expect(afterRes.reason).toContain(`no held write call ${holdId}`);
  });
});

describe("pi bundle & --pi installer", () => {
  test("Bun.build --target node produces working bundle and install.sh --pi installs without package.json", async () => {
    const sh = Bun.which("sh");
    if (!sh) return;
    const work = makeTemp("pi-install-");
    const piAgentDir = makeTemp("pi-agent-");
    const fakeHome = makeTemp("pi-user-");
    const reflexHome = makeTemp("pi-reflex-");

    const built = await Bun.build({
      entrypoints: [PI_ENTRY],
      target: "node",
      outdir: join(work, "dist"),
      naming: "reflex-pi.js",
      external: ["@earendil-works/*", "@mariozechner/*"],
    });
    expect(built.success).toBe(true);

    mkdirSync(join(work, "scripts"));
    cpSync(join(REPO, "scripts", "install.sh"), join(work, "scripts", "install.sh"));

    // Missing dist/reflex-pi.js fails non-zero
    const emptyWork = makeTemp("pi-install-empty-");
    mkdirSync(join(emptyWork, "scripts"));
    cpSync(join(REPO, "scripts", "install.sh"), join(emptyWork, "scripts", "install.sh"));
    const failRun = spawnSync(sh, ["install.sh", "--pi"], {
      cwd: join(emptyWork, "scripts"),
      env: { ...process.env, HOME: fakeHome, PI_CODING_AGENT_DIR: piAgentDir },
      encoding: "utf8",
    });
    expect(failRun.status).toBe(1);
    expect(failRun.stderr).toContain("dist/reflex-pi.js not found");

    // Copy hosts.json to verify reflex-hosts.json install
    writeFileSync(join(work, "dist", "hosts.json"), '{"schemaVersion":1,"hosts":[]}\n', "utf8");

    const run = spawnSync(sh, ["install.sh", "--pi"], {
      cwd: join(work, "scripts"),
      env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, PI_CODING_AGENT_DIR: piAgentDir },
      encoding: "utf8",
    });
    expect(run.status).toBe(0);

    const installed = join(piAgentDir, "extensions", "reflex.js");
    expect(existsSync(installed)).toBe(true);
    expect(readFileSync(installed)).toEqual(readFileSync(join(work, "dist", "reflex-pi.js")));
    expect(existsSync(join(piAgentDir, "extensions", "reflex-hosts.json"))).toBe(true);
    expect(existsSync(join(piAgentDir, "extensions", "package.json"))).toBe(false);

    // Dynamically import built bundle and drive it
    process.env.REFLEX_HOME = reflexHome;
    const mod = (await import(pathToFileURL(installed).href)) as {
      default?: (pi: PiExtensionAPI) => void;
      createReflexPiExtension?: (opts?: unknown) => (pi: PiExtensionAPI) => void;
    };
    expect(typeof mod.default).toBe("function");
    expect(typeof mod.createReflexPiExtension).toBe("function");

    const host = makePiHost(work, { sessionId: "pi-bundle-1" });
    mod.default!(host.pi);
    await host.emit("session_start", {});
    expect(readLogRows(reflexHome).some((r) => r.kind === "session" && r.host === "pi" && r.session === "pi-bundle-1")).toBe(
      true,
    );

    // Unknown flags, help flags, and >1 args fail with exit code 2 and usage on stderr without writing anything.
    for (const badArgs of [["--help"], ["-h"], ["--unknown"], ["--pi", "--claude-code"]]) {
      const bad = spawnSync(sh, ["install.sh", ...badArgs], {
        cwd: join(work, "scripts"),
        env: { ...process.env, HOME: fakeHome, PI_CODING_AGENT_DIR: piAgentDir },
        encoding: "utf8",
      });
      expect(bad.status).toBe(2);
      expect(bad.stderr).toContain("Usage: sh scripts/install.sh");
    }
  }, 60_000);
});

describe("pi 1.7.0 CLI isolated smoke", () => {
  test("loads built extension via PI_CODING_AGENT_DIR in pi --mode rpc with zero real home writes", async () => {
    const piBin = Bun.which("pi");
    if (!piBin) return;

    const work = makeTemp("pi-cli-work-");
    const repo = makeTemp("pi-cli-repo-");
    const osHome = makeTemp("pi-cli-oshome-");
    const agentDir = join(osHome, ".pi", "agent");
    const reflexHome = makeTemp("pi-cli-rhome-");

    const built = await Bun.build({
      entrypoints: [PI_ENTRY],
      target: "node",
      outdir: join(agentDir, "extensions"),
      naming: "reflex.js",
      external: ["@earendil-works/*", "@mariozechner/*"],
    });
    expect(built.success).toBe(true);

    trustFile(
      reflexHome,
      writeProjectRule(
        repo,
        "forbid-cli.md",
        "---\non: prompt\nmatch: text~^forbid-cli$\ndo: block\n---\nBlocked by Reflex in Pi CLI.\n",
      ),
    );

    const stdinLines = [
      JSON.stringify({ type: "get_commands" }),
      JSON.stringify({ type: "prompt", message: "/reflex status" }),
      JSON.stringify({ type: "prompt", message: "forbid-cli" }),
      "",
    ].join("\n");

    const res = spawnSync(
      piBin,
      [
        "--mode",
        "rpc",
        "--no-session",
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
      ],
      {
        cwd: repo,
        input: stdinLines,
        encoding: "utf8",
        timeout: 20_000,
        env: {
          ...process.env,
          HOME: osHome,
          USERPROFILE: osHome,
          PI_CODING_AGENT_DIR: agentDir,
          REFLEX_HOME: reflexHome,
          PI_OFFLINE: "1",
        },
      },
    );

    expect(res.status).toBe(0);
    const events = res.stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return { raw: line };
        }
      });

    const getCmds = events.find((e) => e.type === "response" && e.command === "get_commands") as
      | { success?: boolean; data?: { commands?: Array<{ name?: string }> } }
      | undefined;
    expect(getCmds?.success).toBe(true);
    expect(getCmds?.data?.commands?.some((c) => c.name === "reflex")).toBe(true);

    const statusNotify = events.find(
      (e) =>
        e.type === "extension_ui_request" &&
        e.method === "notify" &&
        typeof e.message === "string" &&
        e.message.includes("1 loaded"),
    );
    expect(statusNotify).toBeDefined();

    const blockedResp = events.find(
      (e) =>
        e.type === "response" &&
        e.command === "prompt" &&
        e.success === true &&
        (e.data as { disposition?: string } | undefined)?.disposition === "handled",
    );
    expect(blockedResp).toBeDefined();

    const rows = readLogRows(reflexHome);
    expect(rows.some((r) => r.kind === "session" && r.host === "pi")).toBe(true);
    expect(rows.some((r) => r.kind === "prompt" && r.text === "forbid-cli")).toBe(true);
    expect(rows.some((r) => r.kind === "fired" && r.reflex === "forbid-cli" && r.delivered === true)).toBe(true);
    void work;
  }, 30_000);
});
