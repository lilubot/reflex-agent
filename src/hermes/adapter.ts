// Hermes Agent plugin dialect over host-neutral src/hooks/engine.ts.
import {
  installedCodexScript,
  reflexHome,
  type EngineHookEvent,
  type HookEvent,
} from "../hooks/constants.ts";
import {
  JUDGE_TYPE,
  runHookEngine,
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
import { plainObject, type ToolInputOptions } from "../hooks/tools.ts";

export const HERMES_HOOK_EVENTS = [
  "on_session_start",
  "pre_llm_call",
  "pre_tool_call",
  "post_tool_call",
  "post_llm_call",
  "on_session_end",
] as const;

export type HermesHookEvent = (typeof HERMES_HOOK_EVENTS)[number];

export const HERMES_TOOL_INPUT_OPTIONS: ToolInputOptions = {
  commandKeys: ["command", "cmd"],
  pathKeys: ["file_path", "path", "target"],
  contentKeys: ["content", "patch", "new_string"],
  dispatchToolNames: ["delegate_task", "Task", "Agent"],
};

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
export const HOST = "hermes";

/** Global pause for every Hermes session: logging continues, nothing acts. */
export const pausedFlag = (home: string): string => sharedPausedFlag(home, "hermes");
export const judgeEpoch = (home: string): string => sharedJudgeEpoch(home, "hermes");

/** Default installed bundle path under Reflex home: `<home>/runtime/reflex-hook.js`. */
export const installedScript = (home = reflexHome()): string => installedCodexScript(home);

export function journalDays(home: string): number {
  return sharedJournalDays(home, "hermesJournalDays");
}

export function sweepJournals(home: string, current: string, days: number, now = Date.now()): string[] {
  return sharedSweepJournals(home, current, days, "hermes", now);
}

const EVENT_MAP: Readonly<Record<HermesHookEvent, EngineHookEvent>> = {
  on_session_start: "SessionStart",
  pre_llm_call: "UserPromptSubmit",
  pre_tool_call: "PreToolUse",
  post_tool_call: "PostToolUse",
  post_llm_call: "Stop",
  on_session_end: "SessionEnd",
};

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const nonEmptyStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v : undefined;

function derivePostToolError(r: Record<string, unknown>): { isErr: boolean; error?: string } {
  const errType = nonEmptyStr(r.error_type);
  const rawErrObj = plainObject(r.error);
  const errMsg =
    nonEmptyStr(r.error_message) ??
    nonEmptyStr(r.error) ??
    nonEmptyStr(rawErrObj?.message);
  const isErr = r.status === "error" || errType !== undefined || errMsg !== undefined || r.error === true;
  if (!isErr) return { isErr: false };

  let error: string;
  if (errType && errMsg) {
    error = errMsg.includes(errType) ? errMsg : `${errType}: ${errMsg}`;
  } else if (errMsg) {
    error = errMsg;
  } else if (errType) {
    error = errType;
  } else {
    const resObj = plainObject(r.result);
    error =
      nonEmptyStr(r.result) ??
      nonEmptyStr(resObj?.error) ??
      nonEmptyStr(resObj?.message) ??
      "tool error";
  }
  return { isErr: true, error };
}

export const hermesDialect: HookDialect = {
  host: HOST,
  stateDir: "hermes",
  journalPrefix: "dev.reflex.hermes",
  journalDaysConfigKey: "hermesJournalDays",
  commandName: "reflex",
  events: HERMES_HOOK_EVENTS,
  supportsPostToolBatch: false,
  supportsToolAsk: false,
  deferToolInject: true,
  noticesOnPromptOnly: true,
  toolInputOptions: HERMES_TOOL_INPUT_OPTIONS,

  mapEvent(event: string): EngineHookEvent | undefined {
    return Object.hasOwn(EVENT_MAP, event) ? EVENT_MAP[event as HermesHookEvent] : undefined;
  },

  parseInput(raw: unknown, event: EngineHookEvent): Record<string, unknown> | undefined {
    const r = plainObject(raw);
    if (!r) return undefined;

    const sessionId = str(r.session_id);
    const cwd = str(r.cwd);
    const parentSessionId = nonEmptyStr(r.parent_session_id);
    const agentId = nonEmptyStr(r.agent_id) ?? (parentSessionId && sessionId ? sessionId : undefined);
    const agentType =
      agentId !== undefined
        ? nonEmptyStr(r.agent_type) ?? nonEmptyStr(r.agent_role) ?? nonEmptyStr(r.subagent_role) ?? nonEmptyStr(r.role)
        : undefined;
    const model = nonEmptyStr(r.model) ?? str(r.model);

    const base: Record<string, unknown> = {
      ...(sessionId !== undefined ? { session_id: sessionId } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(agentId !== undefined ? { agent_id: agentId } : {}),
      ...(agentType !== undefined ? { agent_type: agentType } : {}),
      ...(model !== undefined ? { model } : {}),
    };

    if (event === "UserPromptSubmit") {
      base.prompt = nonEmptyStr(r.user_message) ?? nonEmptyStr(r.prompt) ?? str(r.user_message) ?? str(r.prompt) ?? "";
      return base;
    }

    if (event === "PreToolUse" || event === "PostToolUse") {
      base.tool_name = nonEmptyStr(r.tool_name) ?? str(r.tool_name) ?? "";
      base.tool_input = plainObject(r.args) ?? plainObject(r.tool_input) ?? {};
      const toolUseId = nonEmptyStr(r.tool_call_id) ?? nonEmptyStr(r.tool_use_id) ?? str(r.tool_call_id) ?? str(r.tool_use_id);
      if (toolUseId !== undefined) base.tool_use_id = toolUseId;

      if (event === "PostToolUse") {
        const response = r.result !== undefined ? r.result : r.tool_response;
        if (response !== undefined) base.tool_response = response;
        if (r.status !== undefined) base.status = r.status;
        if (r.error_type !== undefined) base.error_type = r.error_type;
        if (r.error_message !== undefined) base.error_message = r.error_message;
        const { isErr, error } = derivePostToolError(r);
        if (isErr) {
          base._hermes_error = true;
          if (error !== undefined) base.error = error;
        }
      }
      return base;
    }

    if (event === "Stop") {
      base.last_assistant_message =
        nonEmptyStr(r.assistant_response) ??
        nonEmptyStr(r.response) ??
        nonEmptyStr(r.assistant_message) ??
        nonEmptyStr(r.last_assistant_message) ??
        nonEmptyStr(r.text) ??
        str(r.assistant_response) ??
        str(r.response) ??
        str(r.assistant_message) ??
        str(r.last_assistant_message) ??
        str(r.text) ??
        "";
      if (typeof r.stop_hook_active === "boolean") {
        base.stop_hook_active = r.stop_hook_active;
      }
      return base;
    }

    return base;
  },

  isResultError(input: Record<string, unknown>): boolean {
    return (
      input._hermes_error === true ||
      input.status === "error" ||
      nonEmptyStr(input.error_type) !== undefined ||
      nonEmptyStr(input.error_message) !== undefined ||
      nonEmptyStr(input.error) !== undefined ||
      input.error === true
    );
  },

  canVetoPrompt: () => false,
  canInjectPrompt: (caps) => caps.promptVeto !== "unknown",
  canParseErrors: (caps) => caps.errorFlags === "hook-result",
  canEnforceStop: (caps) => caps.stopTiming === "main-final",

  formatOutcome: (
    outcome: HookOutcome,
    takeNotices: () => string[],
    event?: EngineHookEvent,
  ): HookProcessResult => {
    if (event === "PreToolUse") {
      if (outcome.kind === "block" || outcome.kind === "ask") {
        return {
          exitCode: 0,
          stdout: { action: "block", message: outcome.reason },
        };
      }
      return { exitCode: 0 };
    }

    if (event === "UserPromptSubmit") {
      const fresh = takeNotices();
      const parts: string[] = [];
      if (fresh.length > 0) parts.push(fresh.join("\n"));
      if (outcome.kind === "inject" && outcome.text) parts.push(outcome.text);
      const context = parts.join("\n\n");
      return context ? { exitCode: 0, stdout: { context } } : { exitCode: 0 };
    }

    // on_session_start, post_tool_call, post_llm_call, on_session_end: observer-only; never consume notices.
    return { exitCode: 0 };
  },
};

/** Execute one Hermes Agent hook invocation against the shared lifecycle engine. */
export async function runHermesHook(
  event: string,
  raw: string,
  opts: HookOptions = {},
): Promise<HookProcessResult> {
  return runHookEngine(hermesDialect, event, raw, opts);
}
