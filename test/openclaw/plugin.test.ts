import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256 } from "../../src/core/index.ts";
import { hostProfile } from "../../src/core/hosts.ts";
import { journalPath, journalTypes, readDeferredInjects, readJournal } from "../../src/hooks/journal.ts";
import { trustHashes } from "../../src/loop/index.ts";
import reflexOpenClawPlugin, {
  createOpenClawPlugin,
  HOST,
  installOpenClawPlugin,
  journalDays,
  OPENCLAW_HOOK_EVENTS,
  openclawDialect,
  openclawExtDir,
  openclawHome,
  openclawPackageJson,
  openclawPluginManifest,
  pausedFlag,
  register,
  runOpenClawHook,
  sweepJournals,
  uninstallOpenClawPlugin,
  type OpenClawHookContext,
  type OpenClawHookHandler,
  type OpenClawPluginApi,
} from "../../src/openclaw/index.ts";
import type { LogRow } from "../../src/types.ts";
import { createTempSandbox, writeSharedFixture, type TempSandbox } from "../hosts/shared-fixture.ts";

const REPO = join(import.meta.dir, "..", "..");

function makeMockApi(pluginConfig?: { home?: string }) {
  const handlers = new Map<string, OpenClawHookHandler>();
  const api: OpenClawPluginApi = {
    ...(pluginConfig ? { pluginConfig } : {}),
    on(event: string, handler: OpenClawHookHandler) {
      handlers.set(event, handler);
    },
  };
  const fire = async (
    event: string,
    payload: Record<string, unknown>,
    ctx?: OpenClawHookContext,
  ): Promise<Record<string, unknown> | undefined> => {
    const fn = handlers.get(event);
    if (!fn) return undefined;
    return await fn(payload, ctx);
  };
  return { api, handlers, fire };
}

function readLogs(home: string): LogRow[] {
  const dir = join(home, "log");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) =>
      readFileSync(join(dir, f), "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as LogRow),
    );
}

const realEnv = { ...process.env };
let suiteSentinel: TempSandbox;

beforeAll(() => {
  suiteSentinel = createTempSandbox("reflex-openclaw-sentinel-");
  Object.assign(process.env, suiteSentinel.env());
});

afterAll(() => {
  for (const k of [
    "HOME",
    "USERPROFILE",
    "REFLEX_HOME",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "PI_CODING_AGENT_DIR",
    "OMP_AGENT_DIR",
    "ANTIGRAVITY_CONFIG_DIR",
    "GEMINI_CONFIG",
    "GEMINI_CONFIG_DIR",
    "HERMES_HOME",
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_HOME",
    "REFLEX_PAUSED",
    "REFLEX_HOST_VERSION",
  ]) {
    if (realEnv[k] === undefined) delete process.env[k];
    else process.env[k] = realEnv[k];
  }
  suiteSentinel.cleanup();
});

describe("openclaw plugin & shared-fixture contract", () => {
  let sb: TempSandbox;

  beforeEach(() => {
    sb = createTempSandbox("reflex-openclaw-contract-");
    writeSharedFixture(sb.home);
  });

  afterEach(() => {
    sb.cleanup();
  });

  test("default descriptor and register(api) bind all 6 wire events without throwing", () => {
    expect(reflexOpenClawPlugin.id).toBe("reflex");
    expect(reflexOpenClawPlugin.name).toBe("Reflex");
    expect(reflexOpenClawPlugin.version).toBe("0.3.0");
    expect(reflexOpenClawPlugin.register).toBe(register);
    expect(reflexOpenClawPlugin.activate).toBe(register);

    const { api, handlers } = makeMockApi();
    register(api);
    expect([...handlers.keys()]).toEqual([...OPENCLAW_HOOK_EVENTS]);

    // Defensive on null/invalid API objects.
    expect(() => register(null as unknown as OpenClawPluginApi)).not.toThrow();
    expect(() => register({} as OpenClawPluginApi)).not.toThrow();
  });

  test("registers before_tool_call with { priority: 50 } while staying compatible with 2-arg api.on mocks", async () => {
    const recordedOpts = new Map<string, { argCount: number; opts?: { priority?: number } }>();
    const threeArgApi: OpenClawPluginApi = {
      on(event, _handler, opts) {
        recordedOpts.set(event, { argCount: arguments.length, opts });
      },
    };
    register(threeArgApi);

    expect(recordedOpts.get("before_tool_call")).toEqual({
      argCount: 3,
      opts: { priority: 50 },
    });
    for (const event of OPENCLAW_HOOK_EVENTS) {
      if (event === "before_tool_call") continue;
      expect(recordedOpts.get(event)).toEqual({
        argCount: 2,
        opts: undefined,
      });
    }

    // Backwards compatibility: strict 2-arg mock ignores the optional 3rd parameter and still blocks.
    const twoArgHandlers = new Map<string, OpenClawHookHandler>();
    const twoArgApi: OpenClawPluginApi = {
      on(event: string, handler: OpenClawHookHandler) {
        twoArgHandlers.set(event, handler);
      },
    };
    createOpenClawPlugin({ home: sb.home, git: () => undefined }).register(twoArgApi);
    expect([...twoArgHandlers.keys()]).toEqual([...OPENCLAW_HOOK_EVENTS]);

    const blocked = await twoArgHandlers.get("before_tool_call")!(
      { toolName: "exec", params: { command: "npm install left-pad" }, toolCallId: "compat-1" },
      { sessionKey: "oc-two-arg", workspaceDir: sb.repo },
    );
    expect(blocked).toEqual({
      block: true,
      blockReason: "Use pnpm instead of npm or npx.\n— reflex user/block-npm",
    });
  });

  test("covers all 6 wire events against shared-fixture rules and verify.md flow", async () => {
    const { api, fire } = makeMockApi({ home: sb.home });
    // Honor pluginConfig.home when opts.home is omitted.
    createOpenClawPlugin({ git: () => undefined }).register(api);

    // Untrusted project rule produces a notice that stays pending across observer-only session_start
    // and surfaces once on before_prompt_build.
    mkdirSync(join(sb.repo, ".reflex"), { recursive: true });
    writeFileSync(
      join(sb.repo, ".reflex", "untrusted.md"),
      "---\non: prompt\nmatch: never\ndo: inject\n---\nUntrusted.\n",
      "utf8",
    );

    const ctx: OpenClawHookContext = {
      sessionKey: "oc-shared-1",
      workspaceDir: sb.repo,
      agentId: "main",
    };

    const s0 = await fire("session_start", { model: "claude-sonnet-4" }, ctx);
    expect(s0).toBeUndefined();

    // 1. Prompt block is suppressed (promptVeto: "none") & notice is delivered with prependContext.
    const pBlk = await fire("before_prompt_build", { prompt: "forbid-prompt" }, ctx);
    expect(String(pBlk?.prependContext ?? "")).toContain("1 untrusted project file(s)");
    expect(readLogs(sb.home).some((r) => r.kind === "fired" && r.reflex === "prompt-block" && r.delivered === false)).toBe(true);

    // 2. Prompt inject delivers prependContext (notices are not repeated).
    const pInj = await fire("before_prompt_build", { prompt: "deploy production" }, ctx);
    expect(pInj).toEqual({ prependContext: "Check release checklist before deploying." });

    // 3. before_tool_call: block-npm blocks, unless allows, ask-rm fails closed without persisting ask.
    const npmBlocked = await fire(
      "before_tool_call",
      { toolName: "exec", params: { command: "npm install left-pad" }, toolCallId: "t1" },
      ctx,
    );
    expect(npmBlocked).toEqual({
      block: true,
      blockReason: "Use pnpm instead of npm or npx.\n— reflex user/block-npm",
    });

    const npmVersion = await fire(
      "before_tool_call",
      { toolName: "exec", params: { command: "npm --version" }, toolCallId: "t2" },
      ctx,
    );
    expect(npmVersion).toBeUndefined();

    const rmAsk = await fire(
      "before_tool_call",
      { toolName: "exec", params: { command: "rm -rf dist" }, toolCallId: "t3" },
      ctx,
    );
    expect(rmAsk).toEqual({
      block: true,
      blockReason: "Confirm recursive deletion.\n(needs confirmation, no UI)\n— reflex user/ask-rm",
    });
    const types = journalTypes(openclawDialect.journalPrefix);
    const jPath = journalPath(sb.home, "oc-shared-1", openclawDialect.stateDir);
    expect(readJournal(jPath).some((e) => e.customType === types.ask)).toBe(false);

    // 4. before_tool_call on edit src/app.ts defers inject-edit AND verify.md flow step "run-tests".
    const editPre = await fire(
      "before_tool_call",
      { toolName: "edit", params: { path: "src/app.ts", newText: "export const x = 1;" }, toolCallId: "t4" },
      ctx,
    );
    expect(editPre).toBeUndefined();

    const editPost = await fire(
      "after_tool_call",
      { toolName: "edit", params: { path: "src/app.ts" }, result: { filePath: "src/app.ts", type: "update" }, toolCallId: "t4" },
      ctx,
    );
    expect(editPost).toBeUndefined();

    // Slash command does NOT flush deferred tool injects.
    expect(await fire("before_prompt_build", { prompt: "/status" }, ctx)).toBeUndefined();

    // Next normal prompt flushes both deferred tool inject and verify.md flow step.
    const flushed = await fire("before_prompt_build", { prompt: "continue" }, ctx);
    expect(String(flushed?.prependContext ?? "")).toContain("Keep edits minimal and covered by tests.");
    expect(String(flushed?.prependContext ?? "")).toContain('Flow verify, step "run-tests": Run pnpm test after editing src/.');

    // 5. after_tool_call failure triggers result-err.md (when: failed, ENOENT) & defers to next prompt.
    const errPost = await fire(
      "after_tool_call",
      { toolName: "exec", params: { command: "cat missing.txt" }, error: "ENOENT: no such file", toolCallId: "t5" },
      ctx,
    );
    expect(errPost).toBeUndefined();

    const errFlushed = await fire("before_prompt_build", { prompt: "retry" }, ctx);
    expect(errFlushed).toEqual({ prependContext: "Verify the file path exists before retrying." });

    // 6. Complete verify.md flow via pnpm test + after_tool_call -> deferred "done" step.
    expect(
      await fire("before_tool_call", { toolName: "exec", params: { command: "pnpm test" }, toolCallId: "t6" }, ctx),
    ).toBeUndefined();
    expect(
      await fire(
        "after_tool_call",
        { toolName: "exec", params: { command: "pnpm test" }, result: "All tests pass", toolCallId: "t6" },
        ctx,
      ),
    ).toBeUndefined();
    expect(await fire("before_prompt_build", { prompt: "finish" }, ctx)).toEqual({
      prependContext: 'Flow verify, step "done": Verified with pnpm test.',
    });

    // 7. agent_end is observer-only (stopTiming: "none" — stop-block.md never blocks).
    const stopRes = await fire("agent_end", { lastAssistantMessage: "UNFINISHED work here" }, ctx);
    expect(stopRes).toBeUndefined();

    // 8. session_end is observer-only and prevents pre-end deferred injects from leaking into resumed segment.
    const resetRepo = join(sb.root, "reset-repo");
    mkdirSync(resetRepo, { recursive: true });
    const resetCtx: OpenClawHookContext = {
      sessionKey: "oc-reset-check",
      workspaceDir: resetRepo,
      agentId: "main",
    };
    const resetJPath = journalPath(sb.home, "oc-reset-check", openclawDialect.stateDir);
    await fire("session_start", {}, resetCtx);
    await fire(
      "before_tool_call",
      { toolName: "edit", params: { path: "src/leak-check.ts", newText: "x" }, toolCallId: "t7" },
      resetCtx,
    );
    const pendingBeforeEnd = readDeferredInjects(readJournal(resetJPath), types);
    expect(pendingBeforeEnd.some((t) => t.includes("Keep edits minimal and covered by tests."))).toBe(true);
    expect(await fire("session_end", {}, resetCtx)).toBeUndefined();
    expect(await fire("session_start", {}, resetCtx)).toBeUndefined();
    expect(await fire("before_prompt_build", { prompt: "resumed" }, resetCtx)).toBeUndefined();
    expect(await fire("session_end", {}, ctx)).toBeUndefined();

    const logs = readLogs(sb.home);
    const sess = logs.find((r): r is Extract<LogRow, { kind: "session" }> => r.kind === "session");
    expect(sess?.host).toBe(HOST);
    expect(logs.some((r) => r.kind === "end")).toBe(true);
  });

  test("main ctx.agentId does not trigger subagent mode; explicit subagent markers isolate journal", async () => {
    writeFileSync(
      join(sb.home, "sub-block.md"),
      "---\non: tool\nwhen: sub\nmatch: tool~^bash$\ndo: block\n---\nSubagent bash blocked.\n",
      "utf8",
    );

    const { api, fire } = makeMockApi();
    createOpenClawPlugin({ home: sb.home, git: () => undefined }).register(api);

    // Main session with agentId: "main" is NOT treated as a subagent.
    const mainRes = await fire(
      "before_tool_call",
      { toolName: "exec", params: { command: "echo ok" }, toolCallId: "m1" },
      { sessionKey: "oc-main", workspaceDir: sb.repo, agentId: "main" },
    );
    expect(mainRes).toBeUndefined();

    // Explicit parentSessionKey triggers subagent isolation.
    const subRes = await fire(
      "before_tool_call",
      { toolName: "exec", params: { command: "echo sub" }, toolCallId: "s1", parentSessionKey: "oc-main" },
      { sessionKey: "oc-sub-1", workspaceDir: sb.repo, agentId: "worker-1" },
    );
    expect(subRes).toEqual({
      block: true,
      blockReason: "Subagent bash blocked.\n— reflex user/sub-block",
    });
    expect(existsSync(journalPath(sb.home, "oc-sub-1:worker-1", "openclaw"))).toBe(true);
  });

  test("multi-session concurrency: interleaved Promise.all sessions remain strictly isolated", async () => {
    const { api, fire } = makeMockApi();
    createOpenClawPlugin({ home: sb.home, git: () => undefined }).register(api);

    const ctxA: OpenClawHookContext = { sessionKey: "session-alpha", workspaceDir: sb.repo, agentId: "main" };
    const ctxB: OpenClawHookContext = { sessionKey: "session-beta", workspaceDir: sb.repo, agentId: "main" };

    // Interleave session_start, tool calls, and results across A and B concurrently.
    await Promise.all([
      fire("session_start", {}, ctxA),
      fire("session_start", {}, ctxB),
    ]);

    await Promise.all([
      // Session A edits src/a.ts -> starts verify flow + triggers inject-edit.md
      fire("before_tool_call", { toolName: "edit", params: { path: "src/a.ts", content: "a" }, toolCallId: "a1" }, ctxA),
      // Session B runs a failing bash command with ENOENT -> triggers result-err.md
      fire("before_tool_call", { toolName: "exec", params: { command: "cat nope" }, toolCallId: "b1" }, ctxB),
      // Same-session concurrent calls on session-alpha also serialize cleanly via withAsyncLock
      fire("before_tool_call", { toolName: "read", params: { path: "README.md" }, toolCallId: "a2" }, ctxA),
    ]);

    await Promise.all([
      fire("after_tool_call", { toolName: "edit", params: { path: "src/a.ts" }, result: { filePath: "src/a.ts" }, toolCallId: "a1" }, ctxA),
      fire("after_tool_call", { toolName: "exec", params: { command: "cat nope" }, error: "ENOENT", toolCallId: "b1" }, ctxB),
      fire("after_tool_call", { toolName: "read", params: { path: "README.md" }, result: "hi", toolCallId: "a2" }, ctxA),
    ]);

    const [promptA, promptB] = await Promise.all([
      fire("before_prompt_build", { prompt: "next A" }, ctxA),
      fire("before_prompt_build", { prompt: "next B" }, ctxB),
    ]);

    const textA = String(promptA?.prependContext ?? "");
    const textB = String(promptB?.prependContext ?? "");

    expect(textA).toContain("Keep edits minimal and covered by tests.");
    expect(textA).toContain('Flow verify, step "run-tests"');
    expect(textA).not.toContain("Verify the file path exists");

    expect(textB).toContain("Verify the file path exists before retrying.");
    expect(textB).not.toContain("Keep edits minimal");
    expect(textB).not.toContain("Flow verify");

    // Verify independent journal tool counts (A had 2 tool calls, B had 1 tool call).
    const types = journalTypes(openclawDialect.journalPrefix);
    const entriesA = readJournal(journalPath(sb.home, "session-alpha", "openclaw"));
    const entriesB = readJournal(journalPath(sb.home, "session-beta", "openclaw"));
    expect(entriesA.filter((e) => e.customType === types.call)).toHaveLength(2);
    expect(entriesB.filter((e) => e.customType === types.call)).toHaveLength(1);
  });

  test("sweepJournals honors openclawJournalDays and retains current journal", () => {
    const stale = journalPath(sb.home, "old-oc-session", "openclaw");
    mkdirSync(dirname(stale), { recursive: true });
    writeFileSync(stale, '{"type":"custom","customType":"dev.reflex.openclaw.start"}\n', "utf8");
    const oldTime = new Date(Date.now() - 10 * 86_400_000);
    utimesSync(stale, oldTime, oldTime);

    writeFileSync(join(sb.home, "config.json"), JSON.stringify({ openclawJournalDays: 3 }), "utf8");
    expect(journalDays(sb.home)).toBe(3);

    const current = journalPath(sb.home, "current-oc", "openclaw");
    mkdirSync(dirname(current), { recursive: true });
    writeFileSync(current, "", "utf8");
    const removed = sweepJournals(sb.home, current, 3);
    expect(removed).toContain("old-oc-session.jsonl");
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(current)).toBe(true);
  });

  test("workspace selection prefers ctx.workspaceDir over event.workspaceDir and never falls back to process.cwd()", async () => {
    const wsA = join(sb.root, "work-a");
    const wsB = join(sb.root, "work-b");
    mkdirSync(join(wsA, ".reflex"), { recursive: true });
    mkdirSync(join(wsB, ".reflex"), { recursive: true });
    const ruleA = '---\non: tool\nmatch: cmd "echo probe"\ndo: block\n---\nBLOCKED_FROM_A\n';
    const ruleB = '---\non: tool\nmatch: cmd "echo probe"\ndo: block\n---\nBLOCKED_FROM_B\n';
    writeFileSync(join(wsA, ".reflex", "only-a.md"), ruleA, "utf8");
    writeFileSync(join(wsB, ".reflex", "only-b.md"), ruleB, "utf8");
    trustHashes(sb.home, [sha256(ruleA), sha256(ruleB)]);

    const { api, fire } = makeMockApi({ home: sb.home });
    createOpenClawPlugin({ git: () => undefined }).register(api);

    // 1. ctx.workspaceDir overrides event.workspaceDir when both are provided.
    const conflictRes = await fire(
      "before_tool_call",
      { toolName: "exec", params: { command: "echo probe" }, toolCallId: "ws-1", workspaceDir: wsB },
      { sessionKey: "oc-ws-pref", workspaceDir: wsA },
    );
    expect(conflictRes).toEqual({
      block: true,
      blockReason: "BLOCKED_FROM_A\n— reflex project/only-a",
    });

    // When ctx omits workspaceDir, event.workspaceDir is still honored.
    const eventOnlyRes = await fire(
      "before_tool_call",
      { toolName: "exec", params: { command: "echo probe" }, toolCallId: "ws-2", workspaceDir: wsB },
      { sessionKey: "oc-ws-event" },
    );
    expect(eventOnlyRes).toEqual({
      block: true,
      blockReason: "BLOCKED_FROM_B\n— reflex project/only-b",
    });

    // 2. Tool hooks lacking workspaceDir inherit the session's host-supplied workspace from earlier lifecycle events.
    await fire("session_start", {}, { sessionKey: "oc-remembered", workspaceDir: wsA });
    const inheritedRes = await fire(
      "before_tool_call",
      { toolName: "exec", params: { command: "echo probe" }, toolCallId: "ws-3" },
      { sessionKey: "oc-remembered" },
    );
    expect(inheritedRes).toEqual({
      block: true,
      blockReason: "BLOCKED_FROM_A\n— reflex project/only-a",
    });

    // 3. Tool hooks with NO host-supplied workspace never fall back to process.cwd() (gateway directory).
    const prevCwd = process.cwd();
    process.chdir(wsA);
    try {
      const unknownWsPre = await fire(
        "before_tool_call",
        { toolName: "exec", params: { command: "echo probe" }, toolCallId: "ws-4" },
        { sessionKey: "oc-unknown-ws" },
      );
      expect(unknownWsPre).toBeUndefined();
      const unknownWsPost = await fire(
        "after_tool_call",
        { toolName: "exec", params: { command: "echo probe" }, error: "ENOENT", toolCallId: "ws-4" },
        { sessionKey: "oc-unknown-ws" },
      );
      expect(unknownWsPost).toBeUndefined();
    } finally {
      process.chdir(prevCwd);
    }
  });
});

describe("openclaw failure & edge-case matrix (SPEC §7.3)", () => {
  let sb: TempSandbox;

  beforeEach(() => {
    sb = createTempSandbox("reflex-openclaw-edge-");
  });

  afterEach(() => {
    sb.cleanup();
  });

  test("uninitialized project and untrusted rules never block or throw", async () => {
    mkdirSync(join(sb.repo, ".reflex"), { recursive: true });
    writeFileSync(
      join(sb.repo, ".reflex", "untrusted-blk.md"),
      "---\non: tool\nmatch: tool~^bash$\ndo: block\n---\nUntrusted block.\n",
      "utf8",
    );

    const { api, fire } = makeMockApi();
    createOpenClawPlugin({ home: sb.home, git: () => undefined }).register(api);

    const ctx: OpenClawHookContext = { sessionKey: "untrusted-1", workspaceDir: sb.repo };
    expect(await fire("before_tool_call", { toolName: "exec", params: { command: "rm -rf /" } }, ctx)).toBeUndefined();
    const promptRes = await fire("before_prompt_build", { prompt: "hi" }, ctx);
    expect(String(promptRes?.prependContext ?? "")).toContain("1 untrusted project file(s)");
  });

  test("malformed events, invalid JSON, missing sessionKey/workspaceDir, wrong types, and >25KB payloads fail open", async () => {
    writeSharedFixture(sb.home);

    for (const bad of ["", "{bad-json", "[]", "{}", '{"sessionKey":"x"}', JSON.stringify({ workspaceDir: sb.repo })]) {
      expect(await runOpenClawHook("before_tool_call", bad, { home: sb.home, git: () => undefined })).toEqual({
        exitCode: 0,
      });
    }

    for (const badObj of [
      null,
      undefined,
      "not-an-object",
      42,
      [],
      {},
      { sessionKey: "", workspaceDir: sb.repo },
      { sessionKey: "   ", workspaceDir: sb.repo },
      { sessionKey: "oc-no-cwd" },
    ]) {
      expect(await runOpenClawHook("before_tool_call", badObj, { home: sb.home, git: () => undefined })).toEqual({
        exitCode: 0,
      });
    }

    // Wrong field types & oversized (>25KB) payloads degrade safely without throwing.
    const huge = "x".repeat(25_000);
    expect(
      await runOpenClawHook(
        "before_tool_call",
        {
          sessionKey: "oc-malformed",
          workspaceDir: sb.repo,
          toolName: "exec",
          params: "not-an-object",
          toolCallId: 12345,
        },
        { home: sb.home, git: () => undefined },
      ),
    ).toEqual({ exitCode: 0 });

    expect(
      await runOpenClawHook(
        "before_prompt_build",
        {
          sessionKey: "oc-malformed",
          workspaceDir: sb.repo,
          prompt: huge,
          messages: "bad-messages",
        },
        { home: sb.home, git: () => undefined },
      ),
    ).toEqual({ exitCode: 0 });

    expect(
      await runOpenClawHook(
        "after_tool_call",
        {
          sessionKey: "oc-malformed",
          workspaceDir: sb.repo,
          toolName: "exec",
          params: { command: huge },
          error: 999,
          result: { giant: huge },
        },
        { home: sb.home, git: () => undefined },
      ),
    ).toEqual({ exitCode: 0 });

    // Unknown future event & missing optional fields.
    expect(
      await runOpenClawHook(
        "future_openclaw_event",
        { sessionKey: "oc-future", workspaceDir: sb.repo, extraUnknownKey: { nested: true } },
        { home: sb.home, git: () => undefined },
      ),
    ).toEqual({ exitCode: 0 });

    // Plugin handler missing workspaceDir and malformed rawEvent never throws.
    const { api, handlers } = makeMockApi();
    createOpenClawPlugin({ home: sb.home, git: () => undefined }).register(api);
    const preHandler = handlers.get("before_tool_call")!;
    expect(await preHandler(null as unknown as Record<string, unknown>, { sessionKey: "oc-p" })).toBeUndefined();
    expect(await preHandler({ toolName: "read", params: { path: "a.ts" } }, { sessionKey: "oc-missing-ws" })).toBeUndefined();
  });

  test("version skew (REFLEX_HOST_VERSION 0.0.1, 99.0.0, v1-dev) resolves openclaw capabilities cleanly", async () => {
    const prev = process.env.REFLEX_HOST_VERSION;
    try {
      for (const ver of ["0.0.1", "99.0.0", "v1-dev"]) {
        process.env.REFLEX_HOST_VERSION = ver;
        const caps = hostProfile("openclaw");
        expect(caps.errorFlags).toBe("hook-result");
        expect(caps.stopTiming).toBe("none");
        expect(caps.promptVeto).toBe("none");
        expect(caps.toolAliases).toMatchObject({ exec: "bash", apply_patch: "edit", glob: "find" });
      }
    } finally {
      if (prev === undefined) delete process.env.REFLEX_HOST_VERSION;
      else process.env.REFLEX_HOST_VERSION = prev;
    }
  });

  test("pause flag suppresses OpenClaw actions while preserving session logging", async () => {
    writeSharedFixture(sb.home);
    const flag = pausedFlag(sb.home);
    mkdirSync(dirname(flag), { recursive: true });
    writeFileSync(flag, "", "utf8");

    const res = await runOpenClawHook(
      "before_tool_call",
      {
        sessionKey: "oc-paused",
        workspaceDir: sb.repo,
        toolName: "exec",
        params: { command: "npm install x" },
        toolCallId: "p1",
      },
      { home: sb.home, git: () => undefined },
    );
    expect(res).toEqual({ exitCode: 0 });
  });

  test("conformance/openclaw.jsonl rows pass against runOpenClawHook", async () => {
    const corpusPath = join(REPO, "conformance", "openclaw.jsonl");
    expect(existsSync(corpusPath)).toBe(true);

    const rawBytes = readFileSync(corpusPath);
    expect(rawBytes.includes(0x0d)).toBe(false);
    const rows = rawBytes
      .toString("utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as {
        id: string;
        files?: Record<string, string>;
        projectFiles?: Record<string, { content: string; trusted?: boolean }>;
        paused?: boolean;
        steps: Array<{
          event: string;
          stdin: Record<string, unknown> | string;
          edit?: Record<string, string | null>;
          expect: { exitCode: number; stdout: Record<string, unknown> | null };
        }>;
        expectJournalAbsent?: string[];
        expectLogTools?: string[];
        expectSessionHost?: string;
      });

    expect(rows.length).toBeGreaterThanOrEqual(10);

    const replaceRoot = (value: unknown, root: string): unknown => {
      if (typeof value === "string") return value === "__ROOT__" ? root : value;
      if (Array.isArray(value)) return value.map((item) => replaceRoot(item, root));
      if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceRoot(v, root)]));
      }
      return value;
    };

    for (const row of rows) {
      const rowSb = createTempSandbox(`reflex-oc-conf-${row.id}-`);
      try {
        for (const [rel, content] of Object.entries(row.files ?? {})) {
          const dest = join(rowSb.home, rel);
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, content, "utf8");
        }
        const trustedHashes: string[] = [];
        for (const [rel, spec] of Object.entries(row.projectFiles ?? {})) {
          const dest = join(rowSb.repo, ".reflex", rel);
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, spec.content, "utf8");
          if (spec.trusted) trustedHashes.push(sha256(spec.content));
        }
        if (trustedHashes.length > 0) trustHashes(rowSb.home, trustedHashes);
        if (row.paused) {
          const flag = pausedFlag(rowSb.home);
          mkdirSync(dirname(flag), { recursive: true });
          writeFileSync(flag, "", "utf8");
        }

        for (const [i, step] of row.steps.entries()) {
          for (const [rel, content] of Object.entries(step.edit ?? {})) {
            const dest = join(rowSb.home, rel);
            if (content === null) rmSync(dest, { force: true });
            else {
              mkdirSync(dirname(dest), { recursive: true });
              writeFileSync(dest, content, "utf8");
            }
          }
          const rawInput = typeof step.stdin === "string" ? step.stdin : replaceRoot(step.stdin, rowSb.repo);
          const res = await runOpenClawHook(step.event, rawInput, { home: rowSb.home, git: () => undefined });
          expect([row.id, i, res.exitCode]).toEqual([row.id, i, step.expect.exitCode]);
          expect([row.id, i, res.stdout ?? null]).toEqual([row.id, i, step.expect.stdout]);
        }

        if (row.expectJournalAbsent) {
          const sessDir = join(rowSb.home, "openclaw", "sessions");
          const entries = existsSync(sessDir)
            ? readdirSync(sessDir)
                .filter((f) => f.endsWith(".jsonl"))
                .flatMap((f) => readJournal(join(sessDir, f)))
            : [];
          for (const customType of row.expectJournalAbsent) {
            expect(entries.some((e) => e.customType === customType)).toBe(false);
          }
        }
        if (row.expectLogTools) {
          const tools = readLogs(rowSb.home)
            .filter((r): r is Extract<LogRow, { kind: "tool" }> => r.kind === "tool")
            .map((r) => r.tool);
          expect(tools).toEqual(row.expectLogTools);
        }
        if (row.expectSessionHost !== undefined) {
          const sess = readLogs(rowSb.home).find((r): r is Extract<LogRow, { kind: "session" }> => r.kind === "session");
          expect(sess?.host).toBe(row.expectSessionHost);
        }
      } finally {
        rowSb.cleanup();
      }
    }
  });
});

describe("openclaw settings & package installer", () => {
  let sb: TempSandbox;
  let fakeDist: string;

  beforeEach(() => {
    sb = createTempSandbox("reflex-openclaw-install-");
    fakeDist = join(sb.root, "fake-dist");
    mkdirSync(fakeDist, { recursive: true });
    writeFileSync(join(fakeDist, "reflex-openclaw.js"), 'import "./chunk-AAA111.js";\nexport default {};\n', "utf8");
    writeFileSync(join(fakeDist, "chunk-AAA111.js"), "export const x = 1;\n", "utf8");
    writeFileSync(join(fakeDist, "hosts.json"), '{"schemaVersion":1,"hosts":[]}\n', "utf8");
  });

  afterEach(() => {
    sb.cleanup();
  });

  test("path helpers honor OPENCLAW_STATE_DIR, OPENCLAW_HOME, and resolveOsHome(env)", () => {
    expect(
      openclawHome({
        OPENCLAW_STATE_DIR: join(sb.root, "custom-state"),
        OPENCLAW_HOME: join(sb.root, "ignored-home"),
        HOME: sb.osHome,
      }),
    ).toBe(resolve(sb.root, "custom-state"));
    expect(openclawHome({ OPENCLAW_HOME: join(sb.root, "custom-oc-home") })).toBe(
      join(resolve(sb.root, "custom-oc-home"), ".openclaw"),
    );
    expect(openclawHome({ HOME: sb.osHome, USERPROFILE: sb.osHome })).toBe(join(resolve(sb.osHome), ".openclaw"));
    expect(openclawExtDir(sb.openclawDir)).toBe(join(resolve(sb.openclawDir), "extensions", "reflex"));

    expect(openclawPluginManifest()).toEqual({
      id: "reflex",
      name: "Reflex",
      version: "0.3.0",
      description: "Reflex — evidence-backed behavioral guardrails and deterministic workflows for coding agents.",
      configSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          home: { type: "string", description: "Optional REFLEX_HOME override." },
          kind: { type: "string", description: "Optional Reflex agent role/kind override." },
        },
      },
    });
    expect(openclawPackageJson()).toEqual({
      name: "reflex-openclaw",
      version: "0.3.0",
      private: true,
      type: "module",
      main: "./reflex-openclaw.js",
      openclaw: {
        extensions: ["./reflex-openclaw.js"],
      },
    });
  });

  test("install/uninstall with env HOME/USERPROFILE isolates inside sb.osHome/.openclaw and never touches ambient fallback locations", () => {
    // Seed files in the actual ambient fallback locations (suiteSentinel's OpenClaw state dir and REFLEX_HOME)
    const ambientOpenClawDir = suiteSentinel.openclawDir;
    const ambientReflexHome = suiteSentinel.home;
    mkdirSync(ambientOpenClawDir, { recursive: true });
    mkdirSync(ambientReflexHome, { recursive: true });
    const ambientOcMarker = join(ambientOpenClawDir, "sentinel.json");
    const ambientReflexMarker = join(ambientReflexHome, "sentinel.json");
    writeFileSync(ambientOcMarker, '{"keep":"openclaw"}\n', "utf8");
    writeFileSync(ambientReflexMarker, '{"keep":"reflex"}\n', "utf8");

    const snapshot = (p: string) =>
      existsSync(p) ? readdirSync(p, { recursive: true }).map(String).sort() : null;
    const beforeAmbientOc = snapshot(ambientOpenClawDir);
    const beforeAmbientReflex = snapshot(ambientReflexHome);

    const isolatedEnv = { HOME: sb.osHome, USERPROFILE: sb.osHome };
    const expectedDir = join(resolve(sb.osHome), ".openclaw", "extensions", "reflex");

    const ins = installOpenClawPlugin({ env: isolatedEnv, distDir: fakeDist });
    expect(ins.ok).toBe(true);
    expect(ins.changed).toBe(true);
    expect(ins.path).toBe(expectedDir);
    expect(existsSync(join(expectedDir, "openclaw.plugin.json"))).toBe(true);
    expect(existsSync(join(expectedDir, "package.json"))).toBe(true);
    expect(existsSync(join(expectedDir, "reflex-openclaw.js"))).toBe(true);
    expect(existsSync(join(expectedDir, "chunk-AAA111.js"))).toBe(true);
    expect(existsSync(join(expectedDir, "hosts.json"))).toBe(true);

    const un = uninstallOpenClawPlugin({ env: isolatedEnv });
    expect(un.ok).toBe(true);
    expect(un.changed).toBe(true);
    expect(un.path).toBe(expectedDir);
    expect(existsSync(expectedDir)).toBe(false);

    // OPENCLAW_STATE_DIR takes precedence over OPENCLAW_HOME (direct .openclaw override)
    const stateDir = join(sb.root, "explicit-state-dir");
    const ocParentHome = join(sb.root, "explicit-oc-home");
    const stateIns = installOpenClawPlugin({
      env: { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_HOME: ocParentHome, HOME: sb.osHome },
      distDir: fakeDist,
    });
    expect(stateIns.ok).toBe(true);
    expect(stateIns.path).toBe(join(resolve(stateDir), "extensions", "reflex"));
    expect(existsSync(join(stateDir, "extensions", "reflex", "openclaw.plugin.json"))).toBe(true);
    expect(existsSync(join(ocParentHome, ".openclaw"))).toBe(false);

    // OPENCLAW_HOME alone resolves to <OPENCLAW_HOME>/.openclaw/extensions/reflex
    const homeIns = installOpenClawPlugin({
      env: { OPENCLAW_HOME: ocParentHome, HOME: sb.osHome },
      distDir: fakeDist,
    });
    expect(homeIns.ok).toBe(true);
    expect(homeIns.path).toBe(join(resolve(ocParentHome), ".openclaw", "extensions", "reflex"));
    expect(existsSync(join(ocParentHome, ".openclaw", "extensions", "reflex", "openclaw.plugin.json"))).toBe(true);

    expect(snapshot(ambientOpenClawDir)).toEqual(beforeAmbientOc);
    expect(snapshot(ambientReflexHome)).toEqual(beforeAmbientReflex);
    expect(readFileSync(ambientOcMarker, "utf8")).toBe('{"keep":"openclaw"}\n');
    expect(readFileSync(ambientReflexMarker, "utf8")).toBe('{"keep":"reflex"}\n');
  });

  test("dryRun, global install, standalone --plugin --dir, stale-chunk pruning, and idempotent install/uninstall", () => {
    const dry = installOpenClawPlugin({ openclawDir: sb.openclawDir, distDir: fakeDist, dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.changed).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(existsSync(openclawExtDir(sb.openclawDir))).toBe(false);

    // Global install into <openclawDir>/extensions/reflex/
    const ins = installOpenClawPlugin({ openclawDir: sb.openclawDir, distDir: fakeDist });
    expect(ins.ok).toBe(true);
    expect(ins.changed).toBe(true);
    const extDir = openclawExtDir(sb.openclawDir);
    expect(JSON.parse(readFileSync(join(extDir, "openclaw.plugin.json"), "utf8"))).toEqual(openclawPluginManifest());
    expect(JSON.parse(readFileSync(join(extDir, "package.json"), "utf8"))).toEqual(openclawPackageJson());
    expect(existsSync(join(extDir, "reflex-openclaw.js"))).toBe(true);
    expect(existsSync(join(extDir, "chunk-AAA111.js"))).toBe(true);
    expect(existsSync(join(extDir, "hosts.json"))).toBe(true);

    // Idempotent second install creates no backups and reports changed: false.
    const again = installOpenClawPlugin({ openclawDir: sb.openclawDir, distDir: fakeDist });
    expect(again.ok).toBe(true);
    expect(again.changed).toBe(false);
    expect(readdirSync(extDir).filter((f) => f.includes(".bak-"))).toEqual([]);

    // Update distDir chunk -> prunes stale chunk-AAA111.js and installs chunk-BBB222.js.
    rmSync(join(fakeDist, "chunk-AAA111.js"));
    writeFileSync(join(fakeDist, "chunk-BBB222.js"), "export const x = 2;\n", "utf8");
    writeFileSync(join(fakeDist, "reflex-openclaw.js"), 'import "./chunk-BBB222.js";\nexport default {};\n', "utf8");

    const updated = installOpenClawPlugin({ openclawDir: sb.openclawDir, distDir: fakeDist });
    expect(updated.ok).toBe(true);
    expect(updated.changed).toBe(true);
    if (updated.ok) expect(updated.staleChunks).toEqual(["chunk-AAA111.js"]);
    expect(existsSync(join(extDir, "chunk-AAA111.js"))).toBe(false);
    expect(existsSync(join(extDir, "chunk-BBB222.js"))).toBe(true);

    // Preserve an unrelated file in extDir on uninstall, remove all Reflex files, and verify idempotency.
    const keepFile = join(extDir, "custom-note.txt");
    writeFileSync(keepFile, "keep", "utf8");

    const dryUn = uninstallOpenClawPlugin({ openclawDir: sb.openclawDir, dryRun: true });
    expect(dryUn.ok).toBe(true);
    expect(dryUn.changed).toBe(true);
    expect(existsSync(join(extDir, "openclaw.plugin.json"))).toBe(true);

    const un1 = uninstallOpenClawPlugin({ openclawDir: sb.openclawDir });
    expect(un1.ok).toBe(true);
    expect(un1.changed).toBe(true);
    expect(existsSync(join(extDir, "openclaw.plugin.json"))).toBe(false);
    expect(existsSync(join(extDir, "package.json"))).toBe(false);
    expect(existsSync(join(extDir, "reflex-openclaw.js"))).toBe(false);
    expect(existsSync(join(extDir, "chunk-BBB222.js"))).toBe(false);
    expect(existsSync(join(extDir, "hosts.json"))).toBe(false);
    expect(existsSync(keepFile)).toBe(true);

    const un2 = uninstallOpenClawPlugin({ openclawDir: sb.openclawDir });
    expect(un2.ok).toBe(true);
    expect(un2.changed).toBe(false);

    // Standalone --plugin --dir <out> removes empty extDir cleanly on uninstall.
    const outIns = installOpenClawPlugin({ extDir: sb.out, distDir: fakeDist });
    expect(outIns.ok).toBe(true);
    expect(outIns.changed).toBe(true);
    expect(existsSync(join(sb.out, "openclaw.plugin.json"))).toBe(true);
    const outUn = uninstallOpenClawPlugin({ extDir: sb.out });
    expect(outUn.ok).toBe(true);
    expect(outUn.changed).toBe(true);
    expect(existsSync(sb.out)).toBe(false);
  });

  test("fails closed on MISSING_DIST_BUNDLE, SYMLINK_REFUSED, and MALFORMED_JSON without mutating", () => {
    const emptyDist = join(sb.root, "empty-dist");
    mkdirSync(emptyDist, { recursive: true });
    const missing = installOpenClawPlugin({ extDir: sb.out, distDir: emptyDist });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("MISSING_DIST_BUNDLE");
    expect(existsSync(join(sb.out, "openclaw.plugin.json"))).toBe(false);

    // Symlinked target files refuse before mutating outside target.
    for (const targetName of ["openclaw.plugin.json", "package.json", "reflex-openclaw.js", "hosts.json", "chunk-AAA111.js"]) {
      const symExt = join(sb.root, `sym-${targetName}`);
      mkdirSync(symExt, { recursive: true });
      const outside = join(sb.root, `outside-${targetName}`);
      writeFileSync(outside, "KEEP_ME", "utf8");
      symlinkSync(outside, join(symExt, targetName));

      const res = installOpenClawPlugin({ extDir: symExt, distDir: fakeDist });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("SYMLINK_REFUSED");
      expect(lstatSync(join(symExt, targetName)).isSymbolicLink()).toBe(true);
      expect(readFileSync(outside, "utf8")).toBe("KEEP_ME");
      expect(readdirSync(symExt)).toEqual([targetName]);
    }

    // Symlinked OPENCLAW_STATE_DIR fails closed for both install and uninstall (even without explicit openclawDir).
    const symStateTarget = join(sb.root, "outside-state-dir");
    mkdirSync(join(symStateTarget, "extensions", "reflex"), { recursive: true });
    writeFileSync(join(symStateTarget, "extensions", "reflex", "openclaw.plugin.json"), '{"id":"reflex"}\n', "utf8");
    const symStateLink = join(sb.root, "sym-state-dir");
    symlinkSync(symStateTarget, symStateLink, process.platform === "win32" ? "junction" : "dir");
    const symStateEnv = { OPENCLAW_STATE_DIR: symStateLink, HOME: sb.osHome };
    const symStateIns = installOpenClawPlugin({ env: symStateEnv, distDir: fakeDist });
    expect(symStateIns.ok).toBe(false);
    if (!symStateIns.ok) expect(symStateIns.code).toBe("SYMLINK_REFUSED");
    const symStateUn = uninstallOpenClawPlugin({ env: symStateEnv });
    expect(symStateUn.ok).toBe(false);
    if (!symStateUn.ok) expect(symStateUn.code).toBe("SYMLINK_REFUSED");
    expect(existsSync(join(symStateTarget, "extensions", "reflex", "openclaw.plugin.json"))).toBe(true);

    // Symlinked extension directory refuses without writing inside outside dir.
    const outsideDir = join(sb.root, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    const ocBase = join(sb.root, "sym-oc-base");
    mkdirSync(join(ocBase, "extensions"), { recursive: true });
    symlinkSync(outsideDir, join(ocBase, "extensions", "reflex"));
    const dirRes = installOpenClawPlugin({ openclawDir: ocBase, distDir: fakeDist });
    expect(dirRes.ok).toBe(false);
    if (!dirRes.ok) expect(dirRes.code).toBe("SYMLINK_REFUSED");
    expect(readdirSync(outsideDir)).toEqual([]);

    // Malformed existing openclaw.plugin.json refuses without backup or mutation.
    const corruptDir = join(sb.root, "corrupt-oc");
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, "openclaw.plugin.json"), "{broken", "utf8");
    const corruptRes = installOpenClawPlugin({ extDir: corruptDir, distDir: fakeDist });
    expect(corruptRes.ok).toBe(false);
    if (!corruptRes.ok) expect(corruptRes.code).toBe("MALFORMED_JSON");
    expect(readFileSync(join(corruptDir, "openclaw.plugin.json"), "utf8")).toBe("{broken");
    expect(readdirSync(corruptDir)).toEqual(["openclaw.plugin.json"]);
  });

  test("preserves user chunk-helper.js via artifact inventory, previews chunk/hosts diffs, and keeps old generation intact on failed upgrade", () => {
    const extDir = openclawExtDir(sb.openclawDir);
    const ins1 = installOpenClawPlugin({ openclawDir: sb.openclawDir, distDir: fakeDist });
    expect(ins1.ok).toBe(true);

    // User-maintained chunk-helper.js in extDir must survive both upgrades and uninstalls.
    const userChunk = join(extDir, "chunk-helper.js");
    writeFileSync(userChunk, "export const helper = 1;\n", "utf8");

    // 1. Dry-run preview reports changed hosts.json and changed non-stale chunks (not an empty diff).
    writeFileSync(join(fakeDist, "hosts.json"), '{"hosts":{"openclaw":{}}}\n', "utf8");
    const hostsDry = installOpenClawPlugin({ openclawDir: sb.openclawDir, distDir: fakeDist, dryRun: true });
    expect(hostsDry.ok).toBe(true);
    expect(hostsDry.changed).toBe(true);
    expect(hostsDry.diff).toContain(join(extDir, "hosts.json"));

    writeFileSync(join(fakeDist, "chunk-AAA111.js"), "export const x = 11;\n", "utf8");
    const chunkDry = installOpenClawPlugin({ openclawDir: sb.openclawDir, distDir: fakeDist, dryRun: true });
    expect(chunkDry.ok).toBe(true);
    expect(chunkDry.changed).toBe(true);
    expect(chunkDry.diff).toContain(join(extDir, "chunk-AAA111.js"));

    // Apply hosts/chunk update first so we have a clean v1 generation on disk.
    expect(installOpenClawPlugin({ openclawDir: sb.openclawDir, distDir: fakeDist }).ok).toBe(true);
    const v1Entry = readFileSync(join(extDir, "reflex-openclaw.js"), "utf8");

    // 2. Failed upgrade mid-switch leaves old generation (v1 entry + chunk-AAA111.js) intact and cleans staged chunk.
    rmSync(join(fakeDist, "chunk-AAA111.js"));
    writeFileSync(join(fakeDist, "chunk-BBB222.js"), "export const x = 2;\n", "utf8");
    writeFileSync(join(fakeDist, "reflex-openclaw.js"), 'import "./chunk-BBB222.js";\nexport default {};\n', "utf8");

    const failedUpgrade = installOpenClawPlugin({
      openclawDir: sb.openclawDir,
      distDir: fakeDist,
      version: "0.4.0",
      now: () => {
        throw new Error("simulated switch failure");
      },
    });
    expect(failedUpgrade.ok).toBe(false);
    if (!failedUpgrade.ok) expect(failedUpgrade.code).toBe("WRITE_ERROR");
    expect(readFileSync(join(extDir, "reflex-openclaw.js"), "utf8")).toBe(v1Entry);
    expect(existsSync(join(extDir, "chunk-AAA111.js"))).toBe(true);
    expect(existsSync(join(extDir, "chunk-BBB222.js"))).toBe(false);
    expect(existsSync(userChunk)).toBe(true);

    // 3. Successful upgrade removes retired Reflex chunk-AAA111.js while keeping user chunk-helper.js.
    const okUpgrade = installOpenClawPlugin({ openclawDir: sb.openclawDir, distDir: fakeDist });
    expect(okUpgrade.ok).toBe(true);
    if (okUpgrade.ok) expect(okUpgrade.staleChunks).toEqual(["chunk-AAA111.js"]);
    expect(existsSync(join(extDir, "chunk-AAA111.js"))).toBe(false);
    expect(existsSync(join(extDir, "chunk-BBB222.js"))).toBe(true);
    expect(readFileSync(userChunk, "utf8")).toBe("export const helper = 1;\n");

    // 4. Uninstall removes Reflex-installed chunk-BBB222.js while keeping user chunk-helper.js.
    const un = uninstallOpenClawPlugin({ openclawDir: sb.openclawDir });
    expect(un.ok).toBe(true);
    expect(existsSync(join(extDir, "chunk-BBB222.js"))).toBe(false);
    expect(existsSync(join(extDir, "reflex-openclaw.js"))).toBe(false);
    expect(readFileSync(userChunk, "utf8")).toBe("export const helper = 1;\n");
  });

  test("built ESM bundle (reflex-openclaw.js + chunk-*.js) loads and executes under Node", async () => {
    const builtDist = join(sb.root, "built-dist");
    mkdirSync(builtDist, { recursive: true });
    const build = await Bun.build({
      entrypoints: [join(REPO, "src", "openclaw", "index.ts"), join(REPO, "src", "hooks", "cli.ts")],
      outdir: builtDist,
      naming: {
        entry: "[name]-[hash].js",
        chunk: "chunk-[hash].js",
      },
      target: "node",
      format: "esm",
      minify: true,
      splitting: true,
      metafile: true,
    });
    expect(build.success).toBe(true);

    const openclawOut = Object.entries(build.metafile!.outputs).find(([, m]) =>
      m.entryPoint?.replaceAll("\\", "/").endsWith("src/openclaw/index.ts"),
    );
    expect(openclawOut).toBeDefined();
    const outPath = existsSync(resolve(builtDist, openclawOut![0]))
      ? resolve(builtDist, openclawOut![0])
      : resolve(REPO, openclawOut![0]);
    const { renameSync } = await import("node:fs");
    renameSync(outPath, join(builtDist, "reflex-openclaw.js"));
    writeFileSync(join(builtDist, "hosts.json"), readFileSync(join(REPO, "data", "hosts.json"), "utf8"), "utf8");

    const installed = installOpenClawPlugin({ extDir: sb.out, distDir: builtDist });
    expect(installed.ok).toBe(true);
    expect(installed.changed).toBe(true);

    writeSharedFixture(sb.home);
    const entryUrl = pathToFileURL(join(sb.out, "reflex-openclaw.js")).href;
    const script = [
      `import plugin from ${JSON.stringify(entryUrl)};`,
      `const handlers = new Map();`,
      `plugin.register({ on: (e, fn) => handlers.set(e, fn) });`,
      `const blk = await handlers.get("before_tool_call")({ toolName: "exec", params: { command: "npm install x" }, toolCallId: "n1" }, { sessionKey: "node-s1", workspaceDir: ${JSON.stringify(sb.repo)} });`,
      `const inj = await handlers.get("before_prompt_build")({ prompt: "deploy now" }, { sessionKey: "node-s1", workspaceDir: ${JSON.stringify(sb.repo)} });`,
      `console.log(JSON.stringify({ id: plugin.id, blk, inj }));`,
    ].join("\n");

    const run = spawnSync("node", ["--input-type=module", "-e", script], {
      cwd: sb.repo,
      env: sb.env(),
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    const parsed = JSON.parse(run.stdout.trim()) as {
      id: string;
      blk: { block: boolean; blockReason: string };
      inj: { prependContext: string };
    };
    expect(parsed.id).toBe("reflex");
    expect(parsed.blk.block).toBe(true);
    expect(parsed.blk.blockReason).toContain("Use pnpm instead of npm or npx.");
    expect(parsed.inj.prependContext).toBe("Check release checklist before deploying.");
  });
});
