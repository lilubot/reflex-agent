// Antigravity CLI plugin dialect over host-neutral src/hooks/engine.ts.
import { installedCodexScript, reflexHome, type EngineHookEvent, type HookEvent } from "../hooks/constants.ts";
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
import { plainObject, type ToolInputOptions } from "../hooks/tools.ts";

export const ANTIGRAVITY_HOOK_EVENTS = [
  "SessionStart",
  "PreInvocation",
  "PreToolUse",
  "PostToolUse",
  "PostInvocation",
  "Stop",
] as const;

export type AntigravityHookEvent = (typeof ANTIGRAVITY_HOOK_EVENTS)[number];

export const ANTIGRAVITY_TOOL_INPUT_OPTIONS: ToolInputOptions = {
  commandKeys: ["command", "CommandLine"],
  pathKeys: [
    "file_path",
    "path",
    "Path",
    "TargetFile",
    "AbsolutePath",
    "DirectoryPath",
    "SearchDirectory",
    "SearchPath",
  ],
  contentKeys: ["content", "new_string", "Content", "Replacement", "CodeContent", "ReplacementContent", "Prompt"],
  dispatchToolNames: ["invoke_subagent", "Task", "Agent"],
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
export const HOST = "antigravity";

/** Global pause for every Antigravity session: logging continues, nothing acts. */
export const pausedFlag = (home: string): string => sharedPausedFlag(home, "antigravity");
export const judgeEpoch = (home: string): string => sharedJudgeEpoch(home, "antigravity");

/** Default installed bundle path under Reflex home: `<home>/runtime/reflex-hook.js`. */
export const installedScript = (home: string): string => installedCodexScript(home);

export function journalDays(home: string): number {
  return sharedJournalDays(home, "antigravityJournalDays");
}

export function sweepJournals(home: string, current: string, days: number, now = Date.now()): string[] {
  return sharedSweepJournals(home, current, days, "antigravity", now);
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const nonEmptyStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v : undefined;

function mapAntigravityEvent(event: string): EngineHookEvent | undefined {
  switch (event) {
    case "SessionStart":
      return "SessionStart";
    case "PreInvocation":
      return "UserPromptSubmit";
    case "PreToolUse":
      return "PreToolUse";
    case "PostToolUse":
      return "PostToolUse";
    case "PostInvocation":
      return "PostInvocation";
    case "Stop":
      return "Stop";
    default:
      return undefined;
  }
}

function firstWorkspacePath(raw: unknown): string | undefined {
  if (!Array.isArray(raw)) return undefined;
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim().length > 0) return entry;
  }
  return undefined;
}

function parseAntigravityInput(raw: unknown, event: EngineHookEvent): Record<string, unknown> | undefined {
  const r = plainObject(raw);
  if (!r) return undefined;

  const sessionId = nonEmptyStr(r.conversationId) ?? nonEmptyStr(r.session_id);
  const cwd = firstWorkspacePath(r.workspacePaths) ?? nonEmptyStr(r.cwd);
  if (!sessionId || !cwd) return undefined;

  const agentObj = plainObject(r.agent);
  const agentId =
    agentObj && agentObj.kind === "sub" && typeof agentObj.id === "string" && agentObj.id.length > 0
      ? agentObj.id
      : undefined;
  const agentType =
    agentObj && agentObj.kind === "sub"
      ? nonEmptyStr(agentObj.type) ?? nonEmptyStr(agentObj.role) ?? nonEmptyStr(agentObj.name)
      : undefined;

  const model = nonEmptyStr(r.modelName) ?? nonEmptyStr(r.model);
  const transcriptPath = nonEmptyStr(r.transcriptPath) ?? nonEmptyStr(r.transcript_path);

  const normalized: Record<string, unknown> = {
    session_id: sessionId,
    cwd,
    ...(agentId !== undefined ? { agent_id: agentId } : {}),
    ...(agentType !== undefined ? { agent_type: agentType } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(transcriptPath !== undefined ? { transcript_path: transcriptPath } : {}),
  };

  if (event === "UserPromptSubmit") {
    normalized.prompt = str(r.lastUserInput) ?? str(r.prompt) ?? "";
    return normalized;
  }

  if (event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure") {
    const toolCall = plainObject(r.toolCall);
    const toolName = str(toolCall?.name) ?? str(r.tool_name) ?? "";
    const toolInput = plainObject(toolCall?.args) ?? plainObject(r.tool_input) ?? {};
    const toolUseId =
      typeof r.stepIdx === "number" && Number.isFinite(r.stepIdx)
        ? String(r.stepIdx)
        : nonEmptyStr(r.stepIdx) ?? nonEmptyStr(toolCall?.id) ?? nonEmptyStr(r.tool_use_id);

    normalized.tool_name = toolName;
    normalized.tool_input = toolInput;
    if (toolUseId !== undefined) normalized.tool_use_id = toolUseId;

    if (event === "PostToolUse" || event === "PostToolUseFailure") {
      // Antigravity omits tool stdout in PostToolUse; keep tool_response empty and surface error/rejection flags.
      normalized.tool_response = {};
      const rejected = r.rejected === true;
      const errBool = r.error === true;
      const errStr = typeof r.error === "string" && r.error.length > 0 ? r.error : undefined;
      if (rejected) normalized.rejected = true;
      if (rejected || errBool || errStr !== undefined) {
        normalized.is_error = true;
        normalized.error = errStr ?? (rejected ? "rejected" : "error");
      }
    }
    return normalized;
  }

  if (event === "Stop") {
    normalized.last_assistant_message = str(r.lastAssistantMessage) ?? str(r.last_assistant_message) ?? "";
    normalized.stop_hook_active =
      r.continuationActive === true || r.stopHookActive === true || r.stop_hook_active === true;
    return normalized;
  }

  return normalized;
}

export const antigravityDialect: HookDialect = {
  host: HOST,
  stateDir: "antigravity",
  journalPrefix: "dev.reflex.antigravity",
  journalDaysConfigKey: "antigravityJournalDays",
  commandName: "reflex",
  events: ANTIGRAVITY_HOOK_EVENTS,
  supportsPostToolBatch: false,
  supportsToolAsk: true,
  deferToolInject: true,
  omitsToolStdout: true,
  toolInputOptions: ANTIGRAVITY_TOOL_INPUT_OPTIONS,

  mapEvent: mapAntigravityEvent,
  parseInput: parseAntigravityInput,
  isResultError: (input) =>
    input.is_error === true ||
    input.rejected === true ||
    input.error === true ||
    (typeof input.error === "string" && input.error.length > 0),
  isToolRefusal: (input) => input.rejected === true,

  canVetoPrompt: (caps) => caps.promptVeto === "hook-submit",
  canInjectPrompt: (caps) => caps.promptVeto === "hook-submit",
  canParseErrors: (caps) => caps.errorFlags === "hook-result",
  canEnforceStop: (caps) => caps.stopTiming === "main-final",

  formatOutcome: (
    outcome: HookOutcome,
    takeNotices: () => string[],
    event?: EngineHookEvent,
  ): HookProcessResult => {
    const noticeSteps = (): Record<string, unknown>[] => {
      const fresh = takeNotices();
      return fresh.length > 0 ? [{ systemMessage: { systemMessage: fresh.join("\n") } }] : [];
    };

    switch (event) {
      case "SessionStart": {
        const steps = noticeSteps();
        return steps.length > 0 ? { exitCode: 0, stdout: { injectSteps: steps } } : { exitCode: 0 };
      }

      case "UserPromptSubmit": {
        if (outcome.kind === "block" || outcome.kind === "ask") {
          return {
            exitCode: 0,
            stdout: {
              injectSteps: [{ errorMessage: { userMessage: outcome.reason } }],
              terminationBehavior: "terminate",
            },
          };
        }
        const steps = noticeSteps();
        if (outcome.kind === "inject") steps.push({ ephemeralMessage: outcome.text });
        return steps.length > 0 ? { exitCode: 0, stdout: { injectSteps: steps } } : { exitCode: 0 };
      }

      case "PreToolUse": {
        if (outcome.kind === "block") {
          return { exitCode: 0, stdout: { decision: "deny", reason: outcome.reason } };
        }
        if (outcome.kind === "ask") {
          return { exitCode: 0, stdout: { decision: "ask", reason: outcome.reason } };
        }
        return { exitCode: 0 };
      }

      case "PostToolUse":
      case "PostToolUseFailure":
        // Observer-only response; never consumes notices.
        return { exitCode: 0 };

      case "PostInvocation": {
        const steps = noticeSteps();
        if (outcome.kind === "inject") steps.push({ ephemeralMessage: outcome.text });
        return steps.length > 0 ? { exitCode: 0, stdout: { injectSteps: steps } } : { exitCode: 0 };
      }

      case "Stop": {
        if (outcome.kind === "block" || outcome.kind === "ask") {
          return { exitCode: 0, stdout: { decision: "continue", reason: outcome.reason } };
        }
        if (outcome.kind === "inject") {
          return { exitCode: 0, stdout: { decision: "continue", reason: outcome.text } };
        }
        return { exitCode: 0 };
      }

      default:
        return { exitCode: 0 };
    }
  },
};

/** Execute one Antigravity CLI hook invocation against the shared lifecycle engine. */
export async function runAntigravityHook(
  event: string,
  raw: string,
  opts: HookOptions = {},
): Promise<HookProcessResult> {
  return runHookEngine(antigravityDialect, event, raw, opts);
}

/** Execute one Antigravity CLI hook invocation from an already-parsed payload object. */
export async function runAntigravityInput(
  event: string,
  rawInput: unknown,
  opts: HookOptions = {},
): Promise<HookProcessResult> {
  return runHookInput(antigravityDialect, event, rawInput, opts);
}
