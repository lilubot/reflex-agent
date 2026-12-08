// OpenClaw in-process plugin dialect over host-neutral src/hooks/engine.ts.
import { reflexHome, type EngineHookEvent, type HookEvent } from "../hooks/constants.ts";
import {
  JUDGE_TYPE,
  runHookEngine,
  runHookInput,
  type HookDialect,
  type HookOptions,
  type HookOutcome,
  type HookOutput,
  type HookProcessResult,
  type HookProjection,
} from "../hooks/engine.ts";
import {
  envPaused,
  JOURNAL_DAYS,
  journalDays as sharedJournalDays,
  judgeEpoch as sharedJudgeEpoch,
  pausedFlag as sharedPausedFlag,
  sweepJournals as sharedSweepJournals,
} from "../hooks/journal.ts";
import { joinText, plainObject, type ToolInputOptions } from "../hooks/tools.ts";

export {
  envPaused,
  JOURNAL_DAYS,
  JUDGE_TYPE,
  reflexHome,
  type EngineHookEvent,
  type HookEvent,
  type HookOptions,
  type HookOutcome,
  type HookOutput,
  type HookProcessResult,
  type HookProjection,
};

/** The `host` tag on this runtime's `session` log rows. */
export const HOST = "openclaw";

export const OPENCLAW_HOOK_EVENTS = [
  "session_start",
  "before_prompt_build",
  "before_tool_call",
  "after_tool_call",
  "agent_end",
  "session_end",
] as const;

export type OpenClawHookEvent = (typeof OPENCLAW_HOOK_EVENTS)[number];

export const OPENCLAW_TOOL_INPUT_OPTIONS: ToolInputOptions = {
  commandKeys: ["command", "cmd"],
  pathKeys: ["file_path", "path", "notebook_path"],
  contentKeys: ["content", "new_string", "newText", "patch", "new_source"],
  dispatchToolNames: ["sessions_spawn", "Task", "Agent"],
};

const EVENT_MAP: Readonly<Record<OpenClawHookEvent, EngineHookEvent>> = {
  session_start: "SessionStart",
  before_prompt_build: "UserPromptSubmit",
  before_tool_call: "PreToolUse",
  after_tool_call: "PostToolUse",
  agent_end: "Stop",
  session_end: "SessionEnd",
};

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const nonEmptyStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v : undefined;

function extractMessageText(message: Record<string, unknown>): string | undefined {
  if (typeof message.content === "string") return message.content;
  if (typeof message.text === "string") return message.text;
  if (Array.isArray(message.content)) {
    const parts: string[] = [];
    for (const part of message.content) {
      const p = plainObject(part);
      if (!p) continue;
      if ((p.type === undefined || p.type === "text") && typeof p.text === "string") {
        parts.push(p.text);
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return undefined;
}

function extractLastMessageByRole(messages: unknown, role: "user" | "assistant"): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = plainObject(messages[i]);
    if (!msg || msg.role !== role) continue;
    const text = extractMessageText(msg);
    if (text !== undefined) return text;
  }
  return undefined;
}

/** Global pause for every OpenClaw session: logging continues, nothing acts. */
export const pausedFlag = (home: string): string => sharedPausedFlag(home, "openclaw");
export const judgeEpoch = (home: string): string => sharedJudgeEpoch(home, "openclaw");

export function journalDays(home: string): number {
  return sharedJournalDays(home, "openclawJournalDays");
}

export function sweepJournals(home: string, current: string, days: number, now = Date.now()): string[] {
  return sharedSweepJournals(home, current, days, "openclaw", now);
}

export const openclawDialect: HookDialect = {
  host: HOST,
  stateDir: "openclaw",
  journalPrefix: "dev.reflex.openclaw",
  journalDaysConfigKey: "openclawJournalDays",
  commandName: "reflex",
  events: OPENCLAW_HOOK_EVENTS,
  supportsPostToolBatch: false,
  supportsToolAsk: false,
  deferToolInject: true,
  noticesOnPromptOnly: true,
  toolInputOptions: OPENCLAW_TOOL_INPUT_OPTIONS,

  mapEvent: (event: string): EngineHookEvent | undefined =>
    Object.hasOwn(EVENT_MAP, event) ? EVENT_MAP[event as OpenClawHookEvent] : undefined,

  parseInput: (raw: unknown, event: EngineHookEvent): Record<string, unknown> | undefined => {
    const obj = plainObject(raw);
    if (!obj) return undefined;

    const session_id =
      nonEmptyStr(obj.sessionKey) ??
      nonEmptyStr(obj.session_key) ??
      nonEmptyStr(obj.sessionId) ??
      nonEmptyStr(obj.session_id);
    const cwd =
      nonEmptyStr(obj.workspaceDir) ??
      nonEmptyStr(obj.workspace_dir) ??
      nonEmptyStr(obj.cwd);

    // Only isolate as a subagent when an explicit subagent marker is present.
    // Main session contexts commonly include `agentId: "main"` and must never be misclassified.
    const hasSubagentMarker =
      nonEmptyStr(obj.parentSessionKey) !== undefined ||
      nonEmptyStr(obj.parent_session_id) !== undefined ||
      nonEmptyStr(obj.parentSessionId) !== undefined ||
      nonEmptyStr(obj.parent_session_key) !== undefined ||
      obj.isSubagent === true ||
      obj.subagent === true;

    const agent_id = hasSubagentMarker
      ? (nonEmptyStr(obj.agentId) ??
        nonEmptyStr(obj.agent_id) ??
        nonEmptyStr(obj.sessionKey) ??
        nonEmptyStr(obj.session_key) ??
        nonEmptyStr(obj.sessionId) ??
        nonEmptyStr(obj.session_id))
      : undefined;

    const agent_type = hasSubagentMarker
      ? (nonEmptyStr(obj.agentType) ??
        nonEmptyStr(obj.agent_type) ??
        nonEmptyStr(obj.agentRole) ??
        nonEmptyStr(obj.agent_role) ??
        nonEmptyStr(obj.subagentRole) ??
        nonEmptyStr(obj.role))
      : undefined;

    const model = nonEmptyStr(obj.model);

    const out: Record<string, unknown> = {
      ...(session_id !== undefined ? { session_id } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(agent_id !== undefined ? { agent_id } : {}),
      ...(agent_type !== undefined ? { agent_type } : {}),
      ...(model !== undefined ? { model } : {}),
    };

    if (event === "UserPromptSubmit") {
      out.prompt =
        str(obj.prompt) ??
        str(obj.userMessage) ??
        str(obj.user_message) ??
        extractLastMessageByRole(obj.messages, "user") ??
        "";
    } else if (event === "PreToolUse" || event === "PostToolUse") {
      const tool_name = str(obj.toolName) ?? str(obj.tool_name) ?? "";
      const tool_input =
        plainObject(obj.params) ??
        plainObject(obj.toolInput) ??
        plainObject(obj.tool_input) ??
        {};
      const tool_use_id =
        nonEmptyStr(obj.toolCallId) ??
        nonEmptyStr(obj.tool_call_id) ??
        nonEmptyStr(obj.tool_use_id);

      out.tool_name = tool_name;
      out.tool_input = tool_input;
      if (tool_use_id !== undefined) out.tool_use_id = tool_use_id;

      if (event === "PostToolUse") {
        const errObj = plainObject(obj.error);
        const errMessage =
          errObj && errObj.message !== undefined && errObj.message !== null && String(errObj.message) !== ""
            ? String(errObj.message)
            : undefined;
        const error =
          typeof obj.error === "string"
            ? obj.error
            : errMessage !== undefined
              ? errMessage
              : obj.error
                ? "tool error"
                : "";
        out.error = error;
        const response = obj.result !== undefined ? obj.result : obj.tool_response;
        if (response !== undefined) out.tool_response = response;
      }
    } else if (event === "Stop") {
      out.last_assistant_message =
        str(obj.lastAssistantMessage) ??
        str(obj.last_assistant_message) ??
        extractLastMessageByRole(obj.messages, "assistant") ??
        "";
      out.stop_hook_active = obj.stopHookActive === true || obj.stop_hook_active === true;
    }

    return out;
  },

  isResultError: (input: Record<string, unknown>): boolean => Boolean(input.error),

  canVetoPrompt: () => false,
  canInjectPrompt: (caps) => caps.promptVeto !== "unknown",
  canParseErrors: (caps) => caps.errorFlags === "hook-result",
  canEnforceStop: (caps) => caps.stopTiming === "main-final",

  formatOutcome: (
    outcome: HookOutcome,
    takeNotices: () => string[],
    event?: EngineHookEvent,
  ): HookProcessResult => {
    if (event === "UserPromptSubmit") {
      const fresh = takeNotices();
      const text = joinText(fresh.join("\n"), outcome.kind === "inject" ? outcome.text : "");
      return text ? { exitCode: 0, stdout: { prependContext: text } } : { exitCode: 0 };
    }
    if (event === "PreToolUse" && (outcome.kind === "block" || outcome.kind === "ask")) {
      return {
        exitCode: 0,
        stdout: { block: true, blockReason: outcome.reason },
      };
    }
    // session_start, after_tool_call, agent_end, session_end (and noop/deferred before_tool_call):
    // observer-only; never consume notices so they surface on before_prompt_build.
    return { exitCode: 0 };
  },
};

/** Execute one OpenClaw hook invocation against the shared lifecycle engine. */
export async function runOpenClawHook(
  event: string,
  raw: unknown,
  opts: HookOptions = {},
): Promise<HookProcessResult> {
  if (typeof raw === "string") {
    return runHookEngine(openclawDialect, event, raw, opts);
  }
  return runHookInput(openclawDialect, event, raw, opts);
}
