import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { antigravityDialect, pausedFlag as antigravityPausedFlag, runAntigravityHook } from "../../src/antigravity/index.ts";
import { claudeCodeDialect, pausedFlag as claudePausedFlag, runClaudeCodeHook } from "../../src/claude-code/adapter.ts";
import { codexDialect, pausedFlag as codexPausedFlag, runCodexHook } from "../../src/codex/adapter.ts";
import { hostProfile } from "../../src/core/hosts.ts";
import { projectKey, sha256 } from "../../src/core/index.ts";
import { hermesDialect, pausedFlag as hermesPausedFlag, runHermesHook } from "../../src/hermes/index.ts";
import { journalPath } from "../../src/hooks/journal.ts";
import { extractToolFields } from "../../src/hooks/tools.ts";
import { getHostDescriptor, HOST_ORDER, HOST_REGISTRY, implementedHosts } from "../../src/hosts/registry.ts";
import { trustHashes } from "../../src/loop/index.ts";
import { createReflexExtension } from "../../src/omp/index.ts";
import {
  createOpenClawPlugin,
  openclawDialect,
  pausedFlag as openclawPausedFlag,
  runOpenClawHook,
  type OpenClawHookContext,
  type OpenClawHookHandler,
  type OpenClawPluginApi,
} from "../../src/openclaw/index.ts";
import { createPiReflexExtension } from "../../src/pi/index.ts";
import type { PiExtensionAPI, PiSessionEntry } from "../../src/pi/pi-upstream.d.ts";
import { KNOWN_HOSTS, type KnownHostName, type LogRow } from "../../src/types.ts";
import { makePi as makeOmpPi, type Ctx as OmpCtx } from "../omp/fake-host.ts";
import { createTempSandbox, SHARED_FIXTURE_FLOWS, SHARED_FIXTURE_RULES, writeSharedFixture, type TempSandbox } from "./shared-fixture.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const realEnv = { ...process.env };

function snapshotTarget(p: string): { exists: boolean; mtimeMs?: number; size?: number; entries?: string[] } {
  if (!existsSync(p)) return { exists: false };
  const st = statSync(p);
  return st.isDirectory()
    ? { exists: true, entries: readdirSync(p).sort() }
    : { exists: true, mtimeMs: st.mtimeMs, size: st.size };
}

const sentinel: TempSandbox = createTempSandbox("reflex-parity-sentinel-");
const SENTINEL_HOME_TARGETS = [
  join(sentinel.osHome, ".gemini", "config", "plugins", "reflex"),
  join(sentinel.osHome, ".hermes", "plugins", "reflex"),
  join(sentinel.osHome, ".openclaw"),
  join(sentinel.osHome, ".claude", "settings.json"),
  join(sentinel.osHome, ".codex", "hooks.json"),
  join(sentinel.osHome, ".pi", "agent", "extensions", "reflex.js"),
  join(sentinel.osHome, ".omp", "agent", "extensions", "reflex.js"),
  join(sentinel.osHome, ".reflex"),
  sentinel.home,
];
const initialSentinelSnapshots = SENTINEL_HOME_TARGETS.map((p) => [p, snapshotTarget(p)] as const);

let sb: TempSandbox;

beforeAll(() => {
  Object.assign(process.env, sentinel.env());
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
    "REFLEX_KIND",
    "REFLEX_ENV",
    "REFLEX_MODEL",
  ] as const) {
    if (realEnv[k] === undefined) delete process.env[k];
    else process.env[k] = realEnv[k];
  }
  for (const [target, before] of initialSentinelSnapshots) {
    expect([target, snapshotTarget(target)]).toEqual([target, before]);
  }
  sentinel.cleanup();
});

beforeEach(() => {
  sb = createTempSandbox("reflex-parity-test-");
  Object.assign(process.env, sb.env());
});

afterEach(() => {
  sb.cleanup();
});

const noGit = () => undefined;

function readLogs(home: string): LogRow[] {
  const dir = join(home, "log");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".jsonl"))
    .sort()
    .flatMap((n) =>
      readFileSync(join(dir, n), "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as LogRow),
    );
}

type StoredHandler = (event: unknown, ctx: unknown) => unknown;

function makePiHost(
  cwd: string,
  opts: { sessionId?: string; hasUI?: boolean; confirm?: () => boolean; agentKind?: "main" | "sub"; agentId?: string; parentId?: string } = {},
) {
  const handlers = new Map<string, StoredHandler[]>();
  const notifies: { message: string; level?: string }[] = [];
  const branch: PiSessionEntry[] = [];
  const sessionId = opts.sessionId ?? "pi-parity-1";
  const ctx: Record<string, unknown> = {
    ui: {
      notify: (message: string, level?: string) => {
        notifies.push({ message, level });
      },
      confirm: async () => (opts.confirm ? opts.confirm() : false),
      select: async () => undefined,
    },
    hasUI: opts.hasUI ?? true,
    cwd,
    ...(opts.agentKind
      ? {
          agent: {
            kind: opts.agentKind,
            id: opts.agentId ?? (opts.agentKind === "sub" ? "sub-worker" : "main"),
            name: opts.agentId ?? "worker",
            depth: opts.agentKind === "sub" ? 1 : 0,
            ...(opts.parentId ? { parentId: opts.parentId } : {}),
          },
        }
      : {}),
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => structuredClone(branch),
    },
  };
  let commandHandler: ((args: string, ctx: unknown) => unknown) | undefined;
  const pi = {
    on: (event: string, handler: StoredHandler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerCommand: (_name: string, def: { handler: (args: string, ctx: unknown) => unknown }) => {
      commandHandler = def.handler;
    },
    setLabel: () => {},
    sendMessage: () => {},
    appendEntry: (customType: string, data?: unknown) => {
      branch.push({ type: "custom", customType, data });
    },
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
    notifies,
    emit,
    runCommand: (args: string) => commandHandler?.(args, ctx),
  };
}

interface ParityStepOutcome {
  blocked: boolean;
  askNative: boolean;
  reason?: string;
  injects: string[];
}

interface ParitySession {
  prompt(text: string): Promise<ParityStepOutcome>;
  toolBash(command: string, callId?: string): Promise<ParityStepOutcome>;
  toolEdit(path: string, content: string, callId?: string): Promise<ParityStepOutcome>;
  toolResult(opts: {
    tool: "bash" | "edit" | "read";
    command?: string;
    path?: string;
    text: string;
    isError: boolean;
    callId?: string;
  }): Promise<ParityStepOutcome>;
  flushAfterTurn(): Promise<ParityStepOutcome>;
  stop(text: string): Promise<ParityStepOutcome>;
  pause?(): Promise<void>;
}

async function createParitySession(
  host: KnownHostName,
  sandbox: TempSandbox,
  opts: { sessionId?: string; hasUI?: boolean; confirm?: boolean; subagent?: boolean } = {},
): Promise<ParitySession> {
  const sid = opts.sessionId ?? `parity-${host}`;
  const isSub = opts.subagent === true;

  if (host === "omp") {
    const omp = makeOmpPi(sandbox.repo, {
      sessionId: sid,
      hasUI: opts.hasUI ?? true,
      confirm: () => opts.confirm ?? false,
    });
    const ctx: OmpCtx = isSub
      ? {
          ...omp.ctx,
          agent: { kind: "sub", id: "omp-sub-1", name: "worker", depth: 1, parentId: "main" },
        }
      : omp.ctx;
    createReflexExtension({ newWriterId: () => sid })(omp.pi);
    await omp.emit("session_start", {}, ctx);
    let callCounter = 0;
    return {
      async prompt(text) {
        const inp = await omp.emit("input", { text, images: [] }, ctx);
        if (inp && "handled" in inp && inp.handled) {
          const reason = omp.notifies.at(-1);
          return { blocked: true, askNative: false, ...(reason ? { reason } : {}), injects: [] };
        }
        const prep = await omp.emit("before_agent_start", { prompt: text, images: [] }, ctx);
        const content =
          prep && "message" in prep && typeof prep.message?.content === "string" ? prep.message.content : "";
        return { blocked: false, askNative: false, injects: content ? [content] : [] };
      },
      async toolBash(command, callId = `c-${++callCounter}`) {
        const res = await omp.emit("tool_call", { toolCallId: callId, toolName: "bash", input: { command } }, ctx);
        if (res && "block" in res && res.block) {
          return { blocked: true, askNative: false, reason: res.reason, injects: [] };
        }
        const add = res && "additionalContext" in res ? res.additionalContext : "";
        return { blocked: false, askNative: false, injects: add ? [add] : [] };
      },
      async toolEdit(path, content, callId = `c-${++callCounter}`) {
        const res = await omp.emit(
          "tool_call",
          { toolCallId: callId, toolName: "edit", input: { path, content } },
          ctx,
        );
        if (res && "block" in res && res.block) {
          return { blocked: true, askNative: false, reason: res.reason, injects: [] };
        }
        const add = res && "additionalContext" in res ? res.additionalContext : "";
        return { blocked: false, askNative: false, injects: add ? [add] : [] };
      },
      async toolResult({ tool, command, path, text, isError, callId = `c-${callCounter}` }) {
        const input = tool === "bash" ? { command: command ?? "" } : { path: path ?? "" };
        const res = await omp.emit(
          "tool_result",
          { toolCallId: callId, toolName: tool, input, content: [{ type: "text", text }], isError },
          ctx,
        );
        const add = res && "additionalContext" in res ? res.additionalContext : "";
        return { blocked: false, askNative: false, injects: add ? [add] : [] };
      },
      async flushAfterTurn() {
        return { blocked: false, askNative: false, injects: [] };
      },
      async stop(text) {
        const res = await omp.emit("session_stop", { text }, ctx);
        if (res && "decision" in res && res.decision === "block") {
          return { blocked: true, askNative: false, reason: res.reason, injects: [] };
        }
        const add = res && "additionalContext" in res ? res.additionalContext : "";
        return { blocked: false, askNative: false, injects: add ? [add] : [] };
      },
      async pause() {
        await omp.command()?.handler("pause", ctx);
      },
    };
  }

  if (host === "pi") {
    const piHost = makePiHost(sandbox.repo, {
      sessionId: sid,
      hasUI: opts.hasUI ?? true,
      confirm: () => opts.confirm ?? false,
      ...(isSub ? { agentKind: "sub", agentId: "pi-sub-1", parentId: "main" } : { agentKind: "main" }),
    });
    createPiReflexExtension({ newWriterId: () => sid })(piHost.pi);
    await piHost.emit("session_start", { reason: "startup" });
    let callCounter = 0;
    return {
      async prompt(text) {
        const inp = (await piHost.emit("input", { text, source: "interactive" })) as { action?: string } | undefined;
        if (inp?.action === "handled") {
          const reason = piHost.notifies.at(-1)?.message;
          return { blocked: true, askNative: false, ...(reason ? { reason } : {}), injects: [] };
        }
        const prep = (await piHost.emit("before_agent_start", {
          messageType: "user",
          prompt: text,
          systemPrompt: "",
        })) as { message?: { content?: string } } | undefined;
        const content = prep?.message?.content ?? "";
        return { blocked: false, askNative: false, injects: content ? [content] : [] };
      },
      async toolBash(command, callId = `c-${++callCounter}`) {
        const res = (await piHost.emit("tool_call", { toolCallId: callId, toolName: "bash", input: { command } })) as
          | { block?: boolean; reason?: string }
          | undefined;
        if (res?.block) return { blocked: true, askNative: false, reason: res.reason, injects: [] };
        return { blocked: false, askNative: false, injects: [] };
      },
      async toolEdit(path, content, callId = `c-${++callCounter}`) {
        const res = (await piHost.emit("tool_call", {
          toolCallId: callId,
          toolName: "edit",
          input: { path, content },
        })) as { block?: boolean; reason?: string } | undefined;
        if (res?.block) return { blocked: true, askNative: false, reason: res.reason, injects: [] };
        return { blocked: false, askNative: false, injects: [] };
      },
      async toolResult({ tool, command, path, text, isError, callId = `c-${callCounter}` }) {
        const input = tool === "bash" ? { command: command ?? "" } : { path: path ?? "" };
        const res = (await piHost.emit("tool_result", {
          toolCallId: callId,
          toolName: tool,
          input,
          content: [{ type: "text", text: "raw" }, ...(text ? [{ type: "text", text }] : [])],
          isError,
        })) as { content?: Array<{ text?: string }> } | undefined;
        const extras = (res?.content ?? []).slice(2).map((c) => c.text ?? "").filter(Boolean);
        return { blocked: false, askNative: false, injects: extras };
      },
      async flushAfterTurn() {
        return { blocked: false, askNative: false, injects: [] };
      },
      async stop(text) {
        const res = (await piHost.emit("agent_before_settle", {
          messages: [{ role: "assistant", content: [{ type: "text", text }] }],
        })) as { continue?: boolean; entries?: Array<{ content?: string }> } | undefined;
        if (res?.continue) {
          const reason = res.entries?.at(-1)?.content;
          return { blocked: true, askNative: false, reason, injects: [] };
        }
        return { blocked: false, askNative: false, injects: [] };
      },
      async pause() {
        await piHost.runCommand("pause");
      },
    };
  }

  if (host === "claude-code") {
    const base = { session_id: sid, cwd: sandbox.repo, ...(isSub ? { agent_id: "cc-sub-1" } : {}) };
    await runClaudeCodeHook("SessionStart", JSON.stringify(base), { home: sandbox.home, git: noGit });
    let callCounter = 0;
    return {
      async prompt(text) {
        const res = await runClaudeCodeHook(
          "UserPromptSubmit",
          JSON.stringify({ ...base, prompt: text }),
          { home: sandbox.home, git: noGit },
        );
        const out = res.stdout as { decision?: string; reason?: string; hookSpecificOutput?: { additionalContext?: string } } | undefined;
        if (out?.decision === "block") return { blocked: true, askNative: false, reason: out.reason, injects: [] };
        const ctxText = out?.hookSpecificOutput?.additionalContext ?? "";
        return { blocked: false, askNative: false, injects: ctxText ? [ctxText] : [] };
      },
      async toolBash(command, callId = `c-${++callCounter}`) {
        const res = await runClaudeCodeHook(
          "PreToolUse",
          JSON.stringify({ ...base, tool_name: "Bash", tool_input: { command }, tool_use_id: callId }),
          { home: sandbox.home, git: noGit },
        );
        const hso = res.stdout?.hookSpecificOutput as
          | { permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string }
          | undefined;
        if (hso?.permissionDecision === "deny") {
          return { blocked: true, askNative: false, reason: hso.permissionDecisionReason, injects: [] };
        }
        if (hso?.permissionDecision === "ask") {
          return { blocked: false, askNative: true, reason: hso.permissionDecisionReason, injects: [] };
        }
        const ctxText = hso?.additionalContext ?? "";
        return { blocked: false, askNative: false, injects: ctxText ? [ctxText] : [] };
      },
      async toolEdit(path, content, callId = `c-${++callCounter}`) {
        const res = await runClaudeCodeHook(
          "PreToolUse",
          JSON.stringify({ ...base, tool_name: "Edit", tool_input: { file_path: path, new_string: content }, tool_use_id: callId }),
          { home: sandbox.home, git: noGit },
        );
        const hso = res.stdout?.hookSpecificOutput as
          | { permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string }
          | undefined;
        if (hso?.permissionDecision === "deny") {
          return { blocked: true, askNative: false, reason: hso.permissionDecisionReason, injects: [] };
        }
        const ctxText = hso?.additionalContext ?? "";
        return { blocked: false, askNative: false, injects: ctxText ? [ctxText] : [] };
      },
      async toolResult({ tool, command, path, text, isError, callId = `c-${callCounter}` }) {
        const tool_name = tool === "bash" ? "Bash" : tool === "edit" ? "Edit" : "Read";
        const tool_input = tool === "bash" ? { command: command ?? "" } : { file_path: path ?? "" };
        const event = isError ? "PostToolUseFailure" : "PostToolUse";
        const payload = isError
          ? { ...base, tool_name, tool_input, tool_use_id: callId, error: text }
          : { ...base, tool_name, tool_input, tool_use_id: callId, tool_response: text };
        const res = await runClaudeCodeHook(event, JSON.stringify(payload), { home: sandbox.home, git: noGit });
        const hso = res.stdout?.hookSpecificOutput as { additionalContext?: string } | undefined;
        const ctxText = hso?.additionalContext ?? "";
        return { blocked: false, askNative: false, injects: ctxText ? [ctxText] : [] };
      },
      async flushAfterTurn() {
        const res = await runClaudeCodeHook("PostToolBatch", JSON.stringify(base), { home: sandbox.home, git: noGit });
        const hso = res.stdout?.hookSpecificOutput as { additionalContext?: string } | undefined;
        const ctxText = hso?.additionalContext ?? "";
        return { blocked: false, askNative: false, injects: ctxText ? [ctxText] : [] };
      },
      async stop(text) {
        const res = await runClaudeCodeHook(
          "Stop",
          JSON.stringify({ ...base, last_assistant_message: text }),
          { home: sandbox.home, git: noGit },
        );
        const out = res.stdout as { decision?: string; reason?: string } | undefined;
        if (out?.decision === "block") return { blocked: true, askNative: false, reason: out.reason, injects: [] };
        return { blocked: false, askNative: false, injects: [] };
      },
    };
  }

  if (host === "codex") {
    const base = { session_id: sid, cwd: sandbox.repo, ...(isSub ? { agent_id: "cx-sub-1" } : {}) };
    await runCodexHook("SessionStart", JSON.stringify(base), { home: sandbox.home, git: noGit });
    let callCounter = 0;
    return {
      async prompt(text) {
        const res = await runCodexHook(
          "UserPromptSubmit",
          JSON.stringify({ ...base, prompt: text }),
          { home: sandbox.home, git: noGit },
        );
        if (res.exitCode === 2) return { blocked: true, askNative: false, reason: res.stderr, injects: [] };
        const hso = res.stdout?.hookSpecificOutput as { additionalContext?: string } | undefined;
        return { blocked: false, askNative: false, injects: hso?.additionalContext ? [hso.additionalContext] : [] };
      },
      async toolBash(command, callId = `c-${++callCounter}`) {
        const res = await runCodexHook(
          "PreToolUse",
          JSON.stringify({ ...base, tool_name: "Bash", tool_input: { command }, tool_use_id: callId }),
          { home: sandbox.home, git: noGit },
        );
        if (res.exitCode === 2) return { blocked: true, askNative: false, reason: res.stderr, injects: [] };
        const hso = res.stdout?.hookSpecificOutput as { additionalContext?: string } | undefined;
        return { blocked: false, askNative: false, injects: hso?.additionalContext ? [hso.additionalContext] : [] };
      },
      async toolEdit(path, content, callId = `c-${++callCounter}`) {
        const res = await runCodexHook(
          "PreToolUse",
          JSON.stringify({ ...base, tool_name: "Edit", tool_input: { file_path: path, new_string: content }, tool_use_id: callId }),
          { home: sandbox.home, git: noGit },
        );
        if (res.exitCode === 2) return { blocked: true, askNative: false, reason: res.stderr, injects: [] };
        const hso = res.stdout?.hookSpecificOutput as { additionalContext?: string } | undefined;
        return { blocked: false, askNative: false, injects: hso?.additionalContext ? [hso.additionalContext] : [] };
      },
      async toolResult({ tool, command, path, text, isError, callId = `c-${callCounter}` }) {
        const tool_name = tool === "bash" ? "Bash" : tool === "edit" ? "Edit" : "Read";
        const tool_input = tool === "bash" ? { command: command ?? "" } : { file_path: path ?? "" };
        const res = await runCodexHook(
          "PostToolUse",
          JSON.stringify({
            ...base,
            tool_name,
            tool_input,
            tool_use_id: callId,
            tool_response: isError ? { exit_code: 1, stderr: text } : text,
          }),
          { home: sandbox.home, git: noGit },
        );
        const hso = res.stdout?.hookSpecificOutput as { additionalContext?: string } | undefined;
        return { blocked: false, askNative: false, injects: hso?.additionalContext ? [hso.additionalContext] : [] };
      },
      async flushAfterTurn() {
        return { blocked: false, askNative: false, injects: [] };
      },
      async stop(text) {
        const res = await runCodexHook(
          "Stop",
          JSON.stringify({ ...base, last_assistant_message: text }),
          { home: sandbox.home, git: noGit },
        );
        if (res.exitCode === 2) return { blocked: true, askNative: false, reason: res.stderr, injects: [] };
        return { blocked: false, askNative: false, injects: [] };
      },
    };
  }

  if (host === "antigravity") {
    const base = {
      conversationId: sid,
      workspacePaths: [sandbox.repo],
      ...(isSub ? { agent: { kind: "sub", id: "ag-sub-1" } } : {}),
    };
    await runAntigravityHook("SessionStart", JSON.stringify(base), { home: sandbox.home, git: noGit });
    let stepIdx = 0;
    const stepByCall = new Map<string, number>();
    const parseNumericStep = (callId: string): number | undefined => {
      if (callId.trim() === "") return undefined;
      const n = Number(callId);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    const stepFor = (callId: string): number => {
      const step = parseNumericStep(callId) ?? ++stepIdx;
      stepByCall.set(callId, step);
      return step;
    };
    const extractInjects = (stdout: Record<string, unknown> | undefined): string[] => {
      const steps = Array.isArray(stdout?.injectSteps) ? stdout.injectSteps : [];
      return steps
        .map((s) => (s && typeof s === "object" && "ephemeralMessage" in s ? String((s as { ephemeralMessage?: unknown }).ephemeralMessage ?? "") : ""))
        .filter(Boolean);
    };
    return {
      async prompt(text) {
        const res = await runAntigravityHook(
          "PreInvocation",
          JSON.stringify({ ...base, lastUserInput: text }),
          { home: sandbox.home, git: noGit },
        );
        if (res.stdout?.terminationBehavior === "terminate") {
          const steps = res.stdout.injectSteps as Array<{ errorMessage?: { userMessage?: string } }> | undefined;
          return { blocked: true, askNative: false, reason: steps?.[0]?.errorMessage?.userMessage, injects: [] };
        }
        return { blocked: false, askNative: false, injects: extractInjects(res.stdout) };
      },
      async toolBash(command, callId = String(++stepIdx)) {
        const res = await runAntigravityHook(
          "PreToolUse",
          JSON.stringify({ ...base, toolCall: { name: "run_command", args: { CommandLine: command } }, stepIdx: stepFor(callId) }),
          { home: sandbox.home, git: noGit },
        );
        if (res.stdout?.decision === "deny") {
          return { blocked: true, askNative: false, reason: String(res.stdout.reason ?? ""), injects: [] };
        }
        if (res.stdout?.decision === "ask") {
          return { blocked: false, askNative: true, reason: String(res.stdout.reason ?? ""), injects: [] };
        }
        return { blocked: false, askNative: false, injects: [] };
      },
      async toolEdit(path, content, callId = String(++stepIdx)) {
        const res = await runAntigravityHook(
          "PreToolUse",
          JSON.stringify({
            ...base,
            toolCall: { name: "replace_file_content", args: { TargetFile: path, ReplacementContent: content } },
            stepIdx: stepFor(callId),
          }),
          { home: sandbox.home, git: noGit },
        );
        if (res.stdout?.decision === "deny") {
          return { blocked: true, askNative: false, reason: String(res.stdout.reason ?? ""), injects: [] };
        }
        return { blocked: false, askNative: false, injects: [] };
      },
      async toolResult({ tool, command, path, text, isError, callId = String(stepIdx) }) {
        const toolCall =
          tool === "bash"
            ? { name: "run_command", args: { CommandLine: command ?? "" } }
            : tool === "edit"
              ? { name: "replace_file_content", args: { TargetFile: path ?? "" } }
              : { name: "view_file", args: { AbsolutePath: path ?? "" } };
        await runAntigravityHook(
          "PostToolUse",
          JSON.stringify({
            ...base,
            toolCall,
            stepIdx: stepByCall.get(callId) ?? parseNumericStep(callId) ?? stepIdx,
            ...(isError ? { error: text } : {}),
          }),
          { home: sandbox.home, git: noGit },
        );
        return { blocked: false, askNative: false, injects: [] };
      },
      async flushAfterTurn() {
        const res = await runAntigravityHook("PostInvocation", JSON.stringify(base), { home: sandbox.home, git: noGit });
        return { blocked: false, askNative: false, injects: extractInjects(res.stdout) };
      },
      async stop(text) {
        const res = await runAntigravityHook(
          "Stop",
          JSON.stringify({ ...base, lastAssistantMessage: text, stopHookActive: false }),
          { home: sandbox.home, git: noGit },
        );
        if (res.stdout?.decision === "continue") {
          return { blocked: true, askNative: false, reason: String(res.stdout.reason ?? ""), injects: [] };
        }
        return { blocked: false, askNative: false, injects: [] };
      },
    };
  }

  if (host === "hermes") {
    const base = { session_id: sid, cwd: sandbox.repo, ...(isSub ? { parent_session_id: "hm-parent" } : {}) };
    await runHermesHook("on_session_start", JSON.stringify(base), { home: sandbox.home, git: noGit });
    let callCounter = 0;
    return {
      async prompt(text) {
        const res = await runHermesHook(
          "pre_llm_call",
          JSON.stringify({ ...base, user_message: text }),
          { home: sandbox.home, git: noGit },
        );
        const ctxText = typeof res.stdout?.context === "string" ? res.stdout.context : "";
        return { blocked: false, askNative: false, injects: ctxText ? [ctxText] : [] };
      },
      async toolBash(command, callId = `c-${++callCounter}`) {
        const res = await runHermesHook(
          "pre_tool_call",
          JSON.stringify({ ...base, tool_name: "terminal", args: { command }, tool_call_id: callId }),
          { home: sandbox.home, git: noGit },
        );
        if (res.stdout?.action === "block") {
          return { blocked: true, askNative: false, reason: String(res.stdout.message ?? ""), injects: [] };
        }
        return { blocked: false, askNative: false, injects: [] };
      },
      async toolEdit(path, content, callId = `c-${++callCounter}`) {
        const res = await runHermesHook(
          "pre_tool_call",
          JSON.stringify({ ...base, tool_name: "patch", args: { target: path, patch: content }, tool_call_id: callId }),
          { home: sandbox.home, git: noGit },
        );
        if (res.stdout?.action === "block") {
          return { blocked: true, askNative: false, reason: String(res.stdout.message ?? ""), injects: [] };
        }
        return { blocked: false, askNative: false, injects: [] };
      },
      async toolResult({ tool, command, path, text, isError, callId = `c-${callCounter}` }) {
        const tool_name = tool === "bash" ? "terminal" : tool === "edit" ? "patch" : "read_file";
        const args = tool === "bash" ? { command: command ?? "" } : { path: path ?? "" };
        await runHermesHook(
          "post_tool_call",
          JSON.stringify({
            ...base,
            tool_name,
            args,
            tool_call_id: callId,
            ...(isError ? { status: "error", error_message: text } : { result: text }),
          }),
          { home: sandbox.home, git: noGit },
        );
        return { blocked: false, askNative: false, injects: [] };
      },
      async flushAfterTurn() {
        const res = await runHermesHook(
          "pre_llm_call",
          JSON.stringify({ ...base, user_message: "continue" }),
          { home: sandbox.home, git: noGit },
        );
        const ctxText = typeof res.stdout?.context === "string" ? res.stdout.context : "";
        return { blocked: false, askNative: false, injects: ctxText ? [ctxText] : [] };
      },
      async stop(text) {
        await runHermesHook("post_llm_call", JSON.stringify({ ...base, response: text }), {
          home: sandbox.home,
          git: noGit,
        });
        return { blocked: false, askNative: false, injects: [] };
      },
    };
  }

  // openclaw
  const handlers = new Map<string, OpenClawHookHandler>();
  const api: OpenClawPluginApi = {
    on(event: string, handler: OpenClawHookHandler) {
      handlers.set(event, handler);
    },
  };
  createOpenClawPlugin({ home: sandbox.home, git: noGit }).register(api);
  const ctx: OpenClawHookContext = {
    sessionKey: sid,
    workspaceDir: sandbox.repo,
    agentId: isSub ? "oc-worker" : "main",
    ...(isSub ? { parentSessionKey: "oc-parent" } : {}),
  };
  const fire = async (event: string, payload: Record<string, unknown>) =>
    (await handlers.get(event)?.(payload, ctx)) as Record<string, unknown> | undefined;
  await fire("session_start", {});
  let callCounter = 0;
  return {
    async prompt(text) {
      const res = await fire("before_prompt_build", { prompt: text });
      const ctxText = typeof res?.prependContext === "string" ? res.prependContext : "";
      return { blocked: false, askNative: false, injects: ctxText ? [ctxText] : [] };
    },
    async toolBash(command, callId = `c-${++callCounter}`) {
      const res = await fire("before_tool_call", { toolName: "exec", params: { command }, toolCallId: callId });
      if (res?.block) return { blocked: true, askNative: false, reason: String(res.blockReason ?? ""), injects: [] };
      return { blocked: false, askNative: false, injects: [] };
    },
    async toolEdit(path, content, callId = `c-${++callCounter}`) {
      const res = await fire("before_tool_call", {
        toolName: "edit",
        params: { path, newText: content },
        toolCallId: callId,
      });
      if (res?.block) return { blocked: true, askNative: false, reason: String(res.blockReason ?? ""), injects: [] };
      return { blocked: false, askNative: false, injects: [] };
    },
    async toolResult({ tool, command, path, text, isError, callId = `c-${callCounter}` }) {
      const toolName = tool === "bash" ? "exec" : tool;
      const params = tool === "bash" ? { command: command ?? "" } : { path: path ?? "" };
      await fire("after_tool_call", {
        toolName,
        params,
        toolCallId: callId,
        ...(isError ? { error: text } : { result: text }),
      });
      return { blocked: false, askNative: false, injects: [] };
    },
    async flushAfterTurn() {
      const res = await fire("before_prompt_build", { prompt: "continue" });
      const ctxText = typeof res?.prependContext === "string" ? res.prependContext : "";
      return { blocked: false, askNative: false, injects: ctxText ? [ctxText] : [] };
    },
    async stop(text) {
      await fire("agent_end", { lastAssistantMessage: text });
      return { blocked: false, askNative: false, injects: [] };
    },
  };
}

describe("HOST_REGISTRY & capability matrix across all 7 KNOWN_HOSTS", () => {
  test("HOST_REGISTRY and implementedHosts cover all 7 KNOWN_HOSTS with complete metadata", () => {
    expect([...KNOWN_HOSTS]).toEqual(["omp", "pi", "claude-code", "codex", "antigravity", "hermes", "openclaw"]);
    expect(implementedHosts()).toEqual([...HOST_ORDER]);
    expect(new Set(implementedHosts())).toEqual(new Set(KNOWN_HOSTS));

    const expected: Record<
      KnownHostName,
      {
        kind: "hook" | "extension" | "plugin";
        supportsLocal: boolean;
        supportsPlugin: boolean;
        hasGlobalPause: boolean;
        stateDir?: string;
        journalPrefix?: string;
        promptVeto: string;
        stopTiming: string;
        errorFlags: string;
      }
    > = {
      omp: {
        kind: "extension",
        supportsLocal: false,
        supportsPlugin: false,
        hasGlobalPause: false,
        promptVeto: "omp-ingress",
        stopTiming: "main-final",
        errorFlags: "omp-is-error",
      },
      pi: {
        kind: "extension",
        supportsLocal: false,
        supportsPlugin: false,
        hasGlobalPause: false,
        promptVeto: "input-handled",
        stopTiming: "main-final",
        errorFlags: "is-error",
      },
      "claude-code": {
        kind: "hook",
        supportsLocal: true,
        supportsPlugin: false,
        hasGlobalPause: true,
        stateDir: "claude-code",
        journalPrefix: "dev.reflex.cc",
        promptVeto: "claude-code-submit",
        stopTiming: "main-final",
        errorFlags: "claude-code-hook",
      },
      codex: {
        kind: "hook",
        supportsLocal: true,
        supportsPlugin: true,
        hasGlobalPause: true,
        stateDir: "codex",
        journalPrefix: "dev.reflex.codex",
        promptVeto: "hook-exit2",
        stopTiming: "main-final",
        errorFlags: "hook-result",
      },
      antigravity: {
        kind: "plugin",
        supportsLocal: true,
        supportsPlugin: true,
        hasGlobalPause: true,
        stateDir: "antigravity",
        journalPrefix: "dev.reflex.antigravity",
        promptVeto: "hook-submit",
        stopTiming: "main-final",
        errorFlags: "hook-result",
      },
      hermes: {
        kind: "plugin",
        supportsLocal: true,
        supportsPlugin: true,
        hasGlobalPause: true,
        stateDir: "hermes",
        journalPrefix: "dev.reflex.hermes",
        promptVeto: "none",
        stopTiming: "none",
        errorFlags: "hook-result",
      },
      openclaw: {
        kind: "plugin",
        supportsLocal: false,
        supportsPlugin: true,
        hasGlobalPause: true,
        stateDir: "openclaw",
        journalPrefix: "dev.reflex.openclaw",
        promptVeto: "none",
        stopTiming: "none",
        errorFlags: "hook-result",
      },
    };

    for (const host of KNOWN_HOSTS) {
      const desc = getHostDescriptor(host);
      expect(desc).toBeDefined();
      expect(HOST_REGISTRY[host]).toBe(desc!);
      const exp = expected[host];
      expect(desc!.kind).toBe(exp.kind);
      expect(desc!.supportsLocal).toBe(exp.supportsLocal);
      expect(desc!.supportsPlugin).toBe(exp.supportsPlugin);
      expect(desc!.hasGlobalPause).toBe(exp.hasGlobalPause);
      expect(desc!.stateDir).toBe(exp.stateDir);
      expect(desc!.journalPrefix).toBe(exp.journalPrefix);
      if (host === "codex" || host === "antigravity" || host === "hermes" || host === "openclaw") {
        expect(desc!.toolInputOptions).toBeDefined();
      }
      const caps = hostProfile(host);
      expect(caps.promptVeto).toBe(exp.promptVeto as typeof caps.promptVeto);
      expect(caps.stopTiming).toBe(exp.stopTiming as typeof caps.stopTiming);
      expect(caps.errorFlags).toBe(exp.errorFlags as typeof caps.errorFlags);
    }
  });

  test("toolAliases normalize host-specific tool names into canonical Reflex tools", () => {
    expect(
      extractToolFields("antigravity", "run_command", { CommandLine: "pnpm test" }, HOST_REGISTRY.antigravity.toolInputOptions),
    ).toEqual({ tool: "bash", command: "pnpm test" });
    expect(
      extractToolFields("antigravity", "replace_file_content", { TargetFile: "src/a.ts" }, HOST_REGISTRY.antigravity.toolInputOptions),
    ).toEqual({ tool: "edit", path: "src/a.ts" });
    expect(
      extractToolFields("hermes", "terminal", { cmd: "pnpm test" }, HOST_REGISTRY.hermes.toolInputOptions),
    ).toEqual({ tool: "bash", command: "pnpm test" });
    expect(
      extractToolFields("hermes", "patch", { target: "src/a.ts", patch: "+x" }, HOST_REGISTRY.hermes.toolInputOptions),
    ).toEqual({ tool: "edit", path: "src/a.ts", content: "+x" });
    expect(
      extractToolFields("openclaw", "exec", { command: "pnpm test" }, HOST_REGISTRY.openclaw.toolInputOptions),
    ).toEqual({ tool: "bash", command: "pnpm test" });
    expect(
      extractToolFields("openclaw", "apply_patch", { file_path: "src/a.ts" }, HOST_REGISTRY.openclaw.toolInputOptions),
    ).toEqual({ tool: "edit", path: "src/a.ts" });
  });
});

describe("cross-host shared-fixture parity across all 7 KNOWN_HOSTS", () => {
  test("SHARED_FIXTURE_RULES and SHARED_FIXTURE_FLOWS are complete and offline", () => {
    expect(Object.keys(SHARED_FIXTURE_RULES).sort()).toEqual([
      "ask-rm.md",
      "block-npm.md",
      "inject-edit.md",
      "prompt-block.md",
      "prompt-inject.md",
      "result-err.md",
      "stop-block.md",
    ]);
    expect(Object.keys(SHARED_FIXTURE_FLOWS)).toEqual(["verify.md"]);
  });

  test.each(KNOWN_HOSTS)("%s: tool blocking, unless, ask handling, and prompt/tool/result/stop/flow parity", async (host) => {
    writeSharedFixture(sb.home);

    // 1. Tool block & unless + ask handling
    const s = await createParitySession(host, sb, {
      sessionId: `main-${host}`,
      hasUI: false,
      confirm: false,
    });

    const blockedNpm = await s.toolBash("npm install left-pad", "tc-npm");
    expect(blockedNpm.blocked).toBe(true);
    expect(blockedNpm.reason).toContain("Use pnpm instead of npm or npx.");
    expect(blockedNpm.reason).toContain("— reflex user/block-npm");

    const allowedNpmVer = await s.toolBash("npm --version", "tc-npm-ver");
    expect(allowedNpmVer.blocked).toBe(false);

    // ask-rm: native UI ask for claude-code/antigravity, fail-closed block without UI for omp/pi/codex/hermes/openclaw
    const askRes = await s.toolBash("rm -rf dist", "tc-rm");
    if (host === "claude-code" || host === "antigravity") {
      expect(askRes.askNative).toBe(true);
      expect(askRes.reason).toContain("Confirm recursive deletion.");
    } else {
      expect(askRes.blocked).toBe(true);
      expect(askRes.reason).toContain("Confirm recursive deletion.");
      if (host !== "omp") {
        expect(askRes.reason).toContain("(needs confirmation, no UI)");
      }
    }

    // 2. Prompt inject & prompt veto vs inject-only
    const pInj = await s.prompt("deploy production");
    expect(pInj.blocked).toBe(false);
    expect(pInj.injects.join("\n")).toContain("Check release checklist before deploying.");

    const pBlk = await s.prompt("forbid-prompt");
    const caps = hostProfile(host);
    if (caps.promptVeto !== "none") {
      expect(pBlk.blocked).toBe(true);
      expect(pBlk.reason ?? "").toContain("This prompt is forbidden.");
    } else {
      expect(pBlk.blocked).toBe(false);
      expect(readLogs(sb.home).some((r) => r.kind === "fired" && r.reflex === "prompt-block" && r.delivered === false)).toBe(
        true,
      );
    }

    // 3. Tool inject + verify.md flow start -> run-tests -> pnpm test -> done
    const editPre = await s.toolEdit("src/app.ts", "export const x = 1;", "tc-edit");
    expect(editPre.blocked).toBe(false);
    const editPost = await s.toolResult({
      tool: "edit",
      path: "src/app.ts",
      text: "updated",
      isError: false,
      callId: "tc-edit",
    });
    const immediateOrPostEdit = [...editPre.injects, ...editPost.injects];
    const flushedEdit = await s.flushAfterTurn();
    const editCombined = [...immediateOrPostEdit, ...flushedEdit.injects].join("\n\n");
    expect(editCombined).toContain("Keep edits minimal and covered by tests.");
    expect(editCombined).toContain('Flow verify, step "run-tests": Run pnpm test after editing src/.');

    // 4. Error flag parsing: non-error ENOENT must NOT trigger result-err; error ENOENT triggers result-err
    // on hosts that surface failed tool results (codex PostToolUse lacks a failure event / isResultError hook).
    const okRead = await s.toolResult({
      tool: "read",
      path: "src/ok.ts",
      text: "ENOENT in comment",
      isError: false,
      callId: "tc-read-ok",
    });
    const okFlush = await s.flushAfterTurn();
    expect([...okRead.injects, ...okFlush.injects].join("\n")).not.toContain(
      "Verify the file path exists before retrying.",
    );

    const errRead = await s.toolResult({
      tool: "read",
      path: "src/missing.ts",
      text: "ENOENT: no such file",
      isError: true,
      callId: "tc-read-err",
    });
    const errFlush = await s.flushAfterTurn();
    const errCombined = [...errRead.injects, ...errFlush.injects].join("\n");
    if (host === "codex") {
      expect(errCombined).not.toContain("Verify the file path exists before retrying.");
    } else {
      expect(errCombined).toContain("Verify the file path exists before retrying.");
    }

    // 5. Stop enforcement vs observer-only
    const stop1 = await s.stop("Work is UNFINISHED");
    if (caps.stopTiming === "main-final") {
      expect(stop1.blocked).toBe(true);
      expect(stop1.reason).toContain("Finish pending work before stopping.");
    } else {
      expect(stop1.blocked).toBe(false);
    }

    // 6. Complete verify.md flow via pnpm test
    const testPre = await s.toolBash("pnpm test", "tc-test");
    expect(testPre.blocked).toBe(false);
    const testPost = await s.toolResult({
      tool: "bash",
      command: "pnpm test",
      text: "All tests pass",
      isError: false,
      callId: "tc-test",
    });
    const testFlush = await s.flushAfterTurn();
    expect([...testPost.injects, ...testFlush.injects].join("\n")).toContain(
      'Flow verify, step "done": Verified with pnpm test.',
    );

    // Now stop succeeds even on enforcing hosts (stop-block is once: session and verify flow is done)
    const stop2 = await s.stop("All done.");
    expect(stop2.blocked).toBe(false);

    const logs = readLogs(sb.home);
    const sess = logs.find((r): r is Extract<LogRow, { kind: "session" }> => r.kind === "session");
    expect(sess?.host).toBe(host);
  });

  test.each(["omp", "pi"] as const)("%s: native UI ask approval logs override", async (host) => {
    writeSharedFixture(sb.home, { includeFlows: false, ruleIds: ["ask-rm.md"] });
    const s = await createParitySession(host, sb, {
      sessionId: `ui-${host}`,
      hasUI: true,
      confirm: true,
    });
    const askRes = await s.toolBash("rm -rf tmp-dir", "tc-ui");
    expect(askRes.blocked).toBe(false);
    expect(readLogs(sb.home).filter((r) => r.kind === "override" && r.reflex === "ask-rm")).toHaveLength(1);
  });

  test.each(KNOWN_HOSTS)("%s: subagent isolation gates when: sub only in subagent sessions", async (host) => {
    writeFileSync(
      join(sb.home, "sub-guard.md"),
      "---\non: tool\nwhen: sub\nmatch: tool~^bash$\ndo: block\n---\nSubagent bash blocked.\n",
      "utf8",
    );

    const mainSess = await createParitySession(host, sb, { sessionId: `main-iso-${host}`, subagent: false });
    expect((await mainSess.toolBash("echo ok", "m1")).blocked).toBe(false);

    const subSess = await createParitySession(host, sb, { sessionId: `sub-iso-${host}`, subagent: true });
    const subBlocked = await subSess.toolBash("echo sub", "s1");
    expect(subBlocked.blocked).toBe(true);
    expect(subBlocked.reason).toContain("Subagent bash blocked.");

    const desc = getHostDescriptor(host);
    if (desc?.stateDir) {
      // Subagent journal uses isolated writer key for hook/plugin hosts.
      const mainJournal = journalPath(sb.home, `main-iso-${host}`, desc.stateDir);
      expect(existsSync(mainJournal)).toBe(true);
      expect(readFileSync(mainJournal, "utf8")).not.toContain("echo sub");

      const childWriterByHost: Partial<Record<KnownHostName, string>> = {
        "claude-code": `sub-iso-${host}:cc-sub-1`,
        codex: `sub-iso-${host}:cx-sub-1`,
        antigravity: `sub-iso-${host}:ag-sub-1`,
        hermes: `sub-iso-${host}:sub-iso-${host}`,
        openclaw: `sub-iso-${host}:oc-worker`,
      };
      const childWriter = childWriterByHost[host];
      expect(childWriter).toBeDefined();
      const childJournal = journalPath(sb.home, childWriter!, desc.stateDir);
      expect(existsSync(childJournal)).toBe(true);
      expect(readFileSync(childJournal, "utf8")).toContain("echo sub");
      expect(existsSync(journalPath(sb.home, `sub-iso-${host}`, desc.stateDir))).toBe(false);
    }
  });

  test.each(KNOWN_HOSTS)("%s: untrusted project rules remain inert and paused suppresses actions", async (host) => {
    const projectDir = join(sb.repo, ".reflex");
    mkdirSync(projectDir, { recursive: true });
    const ruleContent = "---\non: tool\nmatch: cmd \"npm\"\ndo: block\n---\nProject blocked npm.\n";
    writeFileSync(join(projectDir, "proj-block.md"), ruleContent, "utf8");

    const untrustedSess = await createParitySession(host, sb, { sessionId: `untrust-${host}` });
    expect((await untrustedSess.toolBash("npm install foo", "u1")).blocked).toBe(false);

    // Trust and verify pause behavior: REFLEX_PAUSED + pausedFlag for hook/plugin hosts, /reflex pause for omp/pi
    trustHashes(sb.home, [sha256(ruleContent)]);
    const pausedFlagFn: Partial<Record<KnownHostName, (h: string) => string>> = {
      "claude-code": claudePausedFlag,
      codex: codexPausedFlag,
      antigravity: antigravityPausedFlag,
      hermes: hermesPausedFlag,
      openclaw: openclawPausedFlag,
    };
    const flagFor = pausedFlagFn[host];
    if (flagFor) {
      // Prove the trusted project rule actively blocks before exercising either pause mechanism.
      const trustedActiveSess = await createParitySession(host, sb, { sessionId: `trusted-active-${host}` });
      const activeBlock = await trustedActiveSess.toolBash("npm install foo", "t1");
      expect(activeBlock.blocked).toBe(true);
      expect(activeBlock.reason).toContain("Project blocked npm.");

      process.env.REFLEX_PAUSED = "1";
      const pausedEnvSess = await createParitySession(host, sb, { sessionId: `paused-env-${host}` });
      expect((await pausedEnvSess.toolBash("npm install foo", "p1")).blocked).toBe(false);
      process.env.REFLEX_PAUSED = "";

      const flag = flagFor(sb.home);
      mkdirSync(join(flag, ".."), { recursive: true });
      writeFileSync(flag, "", "utf8");
      const pausedFileSess = await createParitySession(host, sb, { sessionId: `paused-file-${host}` });
      expect((await pausedFileSess.toolBash("npm install foo", "p2")).blocked).toBe(false);
    } else {
      const extSess = await createParitySession(host, sb, { sessionId: `ext-pause-${host}` });
      expect((await extSess.toolBash("npm install foo", "a1")).blocked).toBe(true);
      await extSess.pause?.();
      expect((await extSess.toolBash("npm install foo", "a2")).blocked).toBe(false);
    }
  });

  test("HOST_REGISTRY keeps sibling runtime entries refreshed on single-host init and reports /dev/null on first extension install", () => {
    // 1. Extension host creation diff uses /dev/null consistently in both preview (dryRun) and real install (#71).
    const fakeDist = join(sb.root, "fake-dist");
    mkdirSync(fakeDist, { recursive: true });
    writeFileSync(join(fakeDist, "reflex-pi.js"), "export default 1;\n", "utf8");
    writeFileSync(join(fakeDist, "hosts.json"), "{}\n", "utf8");

    const piCtxBase = {
      env: sb.env(),
      home: sb.home,
      dist: fakeDist,
      targetDir: sb.repo,
      detectedDir: sb.piDir,
      local: false,
      plugin: false,
      preflightRuntimeBundle: () => {},
      copyRuntimeBundle: (b: string) => join(sb.home, "runtime", b),
    };
    const piPreview = HOST_REGISTRY.pi.install({ ...piCtxBase, dryRun: true });
    expect(piPreview.changed).toBe(true);
    expect(piPreview.diff).toContain("--- /dev/null\n");
    const piReal = HOST_REGISTRY.pi.install({ ...piCtxBase, dryRun: false });
    expect(piReal.changed).toBe(true);
    expect(piReal.diff).toContain("--- /dev/null\n");

    // 2. Codex-only install refreshes an already-installed reflex-cc.js so shared chunk pruning never breaks Claude Code (#15).
    const runtimeDir = join(sb.home, "runtime");
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(join(runtimeDir, "reflex-cc.js"), 'import "./chunk-OLD.js";\n', "utf8");
    writeFileSync(join(runtimeDir, "chunk-OLD.js"), "export const v = 1;\n", "utf8");

    writeFileSync(join(fakeDist, "reflex-cc.js"), 'import "./chunk-NEW.js";\n', "utf8");
    writeFileSync(join(fakeDist, "reflex-hook.js"), 'import "./chunk-NEW.js";\n', "utf8");
    writeFileSync(join(fakeDist, "chunk-NEW.js"), "export const v = 2;\n", "utf8");

    const preflighted: string[] = [];
    const copied: string[] = [];
    const codexCtx = {
      env: sb.env(),
      home: sb.home,
      dist: fakeDist,
      targetDir: sb.repo,
      detectedDir: sb.codexDir,
      local: false,
      plugin: false,
      dryRun: false,
      preflightRuntimeBundle: (bundleName: string) => {
        preflighted.push(bundleName);
      },
      copyRuntimeBundle: (bundleName: string) => {
        copied.push(bundleName);
        for (const f of readdirSync(runtimeDir).filter((x) => /^chunk-.*\.js$/.test(x) && x !== "chunk-NEW.js")) {
          rmSync(join(runtimeDir, f), { force: true });
        }
        copyFileSync(join(fakeDist, bundleName), join(runtimeDir, bundleName));
        copyFileSync(join(fakeDist, "chunk-NEW.js"), join(runtimeDir, "chunk-NEW.js"));
        return join(runtimeDir, bundleName);
      },
    };
    const codexRes = HOST_REGISTRY.codex.install(codexCtx);
    expect(codexRes.changed).toBe(true);
    expect(preflighted).toEqual(["reflex-hook.js", "reflex-cc.js"]);
    expect(copied).toEqual(["reflex-hook.js", "reflex-cc.js"]);
    expect(readFileSync(join(runtimeDir, "reflex-cc.js"), "utf8")).toContain("chunk-NEW.js");
    expect(existsSync(join(runtimeDir, "chunk-OLD.js"))).toBe(false);
    expect(existsSync(join(runtimeDir, "chunk-NEW.js"))).toBe(true);
  });
});

describe("cross-host version skew and malformed input safety", () => {
  test("REFLEX_HOST_VERSION skew (0.0.1, 99.0.0, v1-dev) resolves '*' capabilities cleanly for all 7 hosts", () => {
    const versions = ["0.0.1", "99.0.0", "v1-dev"] as const;
    for (const ver of versions) {
      process.env.REFLEX_HOST_VERSION = ver;
      for (const host of KNOWN_HOSTS) {
        const caps = hostProfile(host);
        expect(caps.errorFlags).not.toBe("unknown");
        expect(caps.stopTiming).not.toBe("unknown");
        expect(caps.promptVeto).not.toBe("unknown");
        expect(caps.flowResultNormalization).not.toBe("unknown");
      }
    }
    delete process.env.REFLEX_HOST_VERSION;
  });

  test("malformed payloads, missing cwd/session, and unknown events fail open across all 5 hook/plugin dialects", async () => {
    const dialects = [
      { host: "claude-code", run: runClaudeCodeHook, dialect: claudeCodeDialect },
      { host: "codex", run: runCodexHook, dialect: codexDialect },
      { host: "antigravity", run: runAntigravityHook, dialect: antigravityDialect },
      { host: "hermes", run: runHermesHook, dialect: hermesDialect },
    ] as const;

    for (const { run, dialect } of dialects) {
      const firstEvent = dialect.events[0]!;
      for (const bad of ["", "{bad", "[]", "{}"]) {
        expect(await run(firstEvent, bad, { home: sb.home, git: noGit })).toEqual({ exitCode: 0 });
      }
      expect(await run("FutureUnknownHookEvent", JSON.stringify({ session_id: "s1", cwd: sb.repo }), { home: sb.home, git: noGit })).toEqual({
        exitCode: 0,
      });
    }

    // OpenClaw in-process fail-open checks
    for (const bad of [null, "", "{bad", [], {}]) {
      expect(await runOpenClawHook("before_tool_call", bad, { home: sb.home, git: noGit })).toEqual({ exitCode: 0 });
    }
    expect(
      await runOpenClawHook("future_event", { sessionKey: "s1", workspaceDir: sb.repo }, { home: sb.home, git: noGit }),
    ).toEqual({ exitCode: 0 });

    // Unused import check for projectKey
    expect(typeof projectKey(sb.repo)).toBe("string");
  });
});
