import { resolve } from "node:path";
import { runHook } from "../../../src/claude-code/hook.ts";
import type { HookEvent, HookOutput, HookProjection } from "../../../src/claude-code/hook.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const CC_MAIN = resolve(REPO_ROOT, "src", "claude-code", "main.ts");

export interface CCSessionOptions {
  home: string;
  cwd: string;
  sessionId?: string;
  transcriptPath?: string;
  git?: (args: string[], cwd: string) => string | undefined;
  now?: () => number;
  runId?: () => string;
}

export interface CCCliResult {
  status: number;
  stdout: string;
  stderr: string;
  json?: HookOutput;
}

export class CCSessionDriver {
  readonly sessionId: string;
  readonly cwd: string;
  readonly home: string;
  readonly transcriptPath: string;
  private callSerial = 0;
  lastProjection: HookProjection | undefined;

  constructor(private readonly opts: CCSessionOptions) {
    this.home = opts.home;
    this.cwd = opts.cwd;
    this.sessionId = opts.sessionId ?? "cc-e2e-session";
    this.transcriptPath = opts.transcriptPath ?? resolve(opts.home, "transcript-absent.jsonl");
  }

  async hook(event: HookEvent, extra: Record<string, unknown> = {}): Promise<HookOutput | undefined> {
    const payload: Record<string, unknown> = {
      session_id: this.sessionId,
      cwd: this.cwd,
      hook_event_name: event,
      transcript_path: this.transcriptPath,
      ...extra,
    };
    return runHook(event, JSON.stringify(payload), {
      home: this.home,
      git: this.opts.git ?? (() => undefined),
      now: this.opts.now,
      runId: this.opts.runId,
      observe: (proj) => {
        this.lastProjection = proj;
      },
    });
  }

  async sessionStart(opts: { agentId?: string } = {}): Promise<HookOutput | undefined> {
    return this.hook("SessionStart", opts.agentId ? { agent_id: opts.agentId } : {});
  }

  async prompt(promptText: string, opts: { agentId?: string } = {}): Promise<HookOutput | undefined> {
    return this.hook("UserPromptSubmit", {
      prompt: promptText,
      ...(opts.agentId ? { agent_id: opts.agentId } : {}),
    });
  }

  async preToolUse(
    toolName: string,
    toolInput: Record<string, unknown>,
    opts: { toolUseId?: string; agentId?: string } = {},
  ): Promise<{ output: HookOutput | undefined; callId: string }> {
    const callId = opts.toolUseId ?? `cc-call-${++this.callSerial}`;
    const output = await this.hook("PreToolUse", {
      tool_name: toolName,
      tool_input: toolInput,
      tool_use_id: callId,
      ...(opts.agentId ? { agent_id: opts.agentId } : {}),
    });
    return { output, callId };
  }

  async postToolUse(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolResponse: unknown,
    opts: { toolUseId?: string; agentId?: string } = {},
  ): Promise<HookOutput | undefined> {
    return this.hook("PostToolUse", {
      tool_name: toolName,
      tool_input: toolInput,
      tool_response: toolResponse,
      ...(opts.toolUseId ? { tool_use_id: opts.toolUseId } : {}),
      ...(opts.agentId ? { agent_id: opts.agentId } : {}),
    });
  }

  async postToolUseFailure(
    toolName: string,
    toolInput: Record<string, unknown>,
    error: string,
    opts: { toolUseId?: string; agentId?: string; isInterrupt?: boolean } = {},
  ): Promise<HookOutput | undefined> {
    return this.hook("PostToolUseFailure", {
      tool_name: toolName,
      tool_input: toolInput,
      error,
      ...(opts.isInterrupt !== undefined ? { is_interrupt: opts.isInterrupt } : {}),
      ...(opts.toolUseId ? { tool_use_id: opts.toolUseId } : {}),
      ...(opts.agentId ? { agent_id: opts.agentId } : {}),
    });
  }

  async postToolBatch(opts: { agentId?: string } = {}): Promise<HookOutput | undefined> {
    return this.hook("PostToolBatch", {
      tool_calls: [],
      ...(opts.agentId ? { agent_id: opts.agentId } : {}),
    });
  }

  async stop(
    lastAssistantMessage = "Done.",
    opts: { stopHookActive?: boolean; agentId?: string } = {},
  ): Promise<HookOutput | undefined> {
    return this.hook("Stop", {
      last_assistant_message: lastAssistantMessage,
      ...(opts.stopHookActive !== undefined ? { stop_hook_active: opts.stopHookActive } : {}),
      ...(opts.agentId ? { agent_id: opts.agentId } : {}),
    });
  }

  async sessionEnd(opts: { agentId?: string } = {}): Promise<HookOutput | undefined> {
    return this.hook("SessionEnd", opts.agentId ? { agent_id: opts.agentId } : {});
  }

  execCli(args: readonly string[], stdin?: string, extraEnv: Record<string, string | undefined> = {}): CCCliResult {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.REFLEX_HOME = this.home;
    env.HOME = this.home;
    env.USERPROFILE = this.home;
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const res = Bun.spawnSync({
      cmd: [process.execPath, CC_MAIN, ...args],
      cwd: this.cwd,
      env,
      stdin: stdin !== undefined ? Buffer.from(stdin, "utf8") : undefined,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = Buffer.from(res.stdout).toString("utf8");
    const stderr = Buffer.from(res.stderr).toString("utf8");
    let json: HookOutput | undefined;
    if (stdout.trim().startsWith("{")) {
      try {
        json = JSON.parse(stdout) as HookOutput;
      } catch {
        // non-JSON output (e.g. status/pause)
      }
    }
    return { status: res.exitCode, stdout, stderr, json };
  }

  hookCli(event: HookEvent, extra: Record<string, unknown> = {}, extraEnv: Record<string, string | undefined> = {}): CCCliResult {
    const payload = JSON.stringify({
      session_id: this.sessionId,
      cwd: this.cwd,
      hook_event_name: event,
      transcript_path: this.transcriptPath,
      ...extra,
    });
    return this.execCli(["hook", event], payload, extraEnv);
  }
}

export function ccHookSpecific(out: HookOutput | undefined): Record<string, unknown> | undefined {
  if (!out || typeof out.hookSpecificOutput !== "object" || out.hookSpecificOutput === null) return undefined;
  return out.hookSpecificOutput as Record<string, unknown>;
}

export function ccIsBlocked(out: HookOutput | undefined): boolean {
  if (!out) return false;
  if (out.decision === "block") return true;
  const spec = ccHookSpecific(out);
  return spec?.permissionDecision === "deny";
}

export function ccIsAsk(out: HookOutput | undefined): boolean {
  return ccHookSpecific(out)?.permissionDecision === "ask";
}

export function ccBlockReason(out: HookOutput | undefined): string | undefined {
  if (!out) return undefined;
  if (typeof out.reason === "string") return out.reason;
  const spec = ccHookSpecific(out);
  return typeof spec?.permissionDecisionReason === "string" ? spec.permissionDecisionReason : undefined;
}

export function ccAdditionalContext(out: HookOutput | undefined): string | undefined {
  const spec = ccHookSpecific(out);
  return typeof spec?.additionalContext === "string" ? spec.additionalContext : undefined;
}
