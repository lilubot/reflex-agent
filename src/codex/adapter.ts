// OpenAI Codex CLI dialect over host-neutral src/hooks/engine.ts.
import {
 CODEX_HOOK_EVENTS,
 installedCodexScript,
 reflexHome,
 type CodexHookEvent,
} from "../hooks/constants.ts";
import {
 JUDGE_TYPE,
 runHookEngine,
 type HookDialect,
 type HookEvent,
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
import { CODEX_TOOL_INPUT_OPTIONS } from "../hooks/tools.ts";

export {
 CODEX_HOOK_EVENTS,
 envPaused,
 JOURNAL_DAYS,
 JUDGE_TYPE,
 reflexHome,
 type CodexHookEvent,
 type HookEvent,
 type HookOptions,
 type HookOutcome,
 type HookOutput,
 type HookProcessResult,
 type HookProjection,
};

/** The `host` tag on this runtime's `session` log rows. */
export const HOST = "codex";

/** Global pause for every Codex session: logging continues, nothing acts. */
export const pausedFlag = (home: string): string => sharedPausedFlag(home, "codex");
export const judgeEpoch = (home: string): string => sharedJudgeEpoch(home, "codex");

/** Default installed bundle path under Reflex home: `<home>/runtime/reflex-hook.js`. */
export const installedScript = (home: string): string => installedCodexScript(home);

export function journalDays(home: string): number {
 return sharedJournalDays(home, "codexJournalDays");
}

export function sweepJournals(home: string, current: string, days: number, now = Date.now()): string[] {
 return sharedSweepJournals(home, current, days, "codex", now);
}

export const codexDialect: HookDialect = {
 host: HOST,
 stateDir: "codex",
 journalPrefix: "dev.reflex.codex",
 journalDaysConfigKey: "codexJournalDays",
 commandName: "reflex",
 events: CODEX_HOOK_EVENTS,
 supportsPostToolBatch: false,
 supportsToolAsk: false,
 toolInputOptions: CODEX_TOOL_INPUT_OPTIONS,

 canVetoPrompt: (caps) => caps.promptVeto === "hook-exit2",
 canParseErrors: (caps) => caps.errorFlags === "hook-result",
 canEnforceStop: (caps) => caps.stopTiming === "main-final",

 formatOutcome: (outcome: HookOutcome, takeNotices: () => string[]): HookProcessResult => {
  if (outcome.kind === "block" || outcome.kind === "ask") {
   // Exit 2 carries only stderr reason; unseen notices stay pending until a JSON exit-0 hook runs.
   return { exitCode: 2, stderr: outcome.reason };
  }
  const fresh = takeNotices();
  if (outcome.kind === "inject") {
   return {
    exitCode: 0,
    stdout: {
     hookSpecificOutput: { hookEventName: outcome.event, additionalContext: outcome.text },
     ...(fresh.length > 0 ? { systemMessage: fresh.join("\n") } : {}),
    },
   };
  }
  return {
   exitCode: 0,
   ...(fresh.length > 0 ? { stdout: { systemMessage: fresh.join("\n") } } : {}),
  };
 },
};

/** Execute one Codex CLI hook invocation against the shared lifecycle engine. */
export async function runCodexHook(
 event: string,
 raw: string,
 opts: HookOptions = {},
): Promise<HookProcessResult> {
 return runHookEngine(codexDialect, event, raw, opts);
}
