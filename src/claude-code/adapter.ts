// Claude Code adapter over host-neutral src/hooks/engine.ts.
// Hosts the Claude Code HookDialect, home/journal helpers, and transcript usage binding.
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { readBounded } from "../core/load.ts";
import { HOOK_EVENTS, installedClaudeScript, reflexHome, SUBAGENT_HOOK_EVENTS, type HookEvent } from "../hooks/constants.ts";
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
import { claudeCodeSegmentUsage } from "../loop/harvest-cc.ts";
import { validUsageNumber } from "../loop/usage.ts";

export {
 envPaused,
 HOOK_EVENTS,
 JOURNAL_DAYS,
 JUDGE_TYPE,
 reflexHome,
 type HookEvent,
 type HookOptions,
 type HookOutput,
 type HookProcessResult,
 type HookProjection,
};

/** The `host` tag on this runtime's `session` log rows. */
export const HOST = "claude-code";

/** Global pause for every Claude Code session (`reflex-cc pause|resume`): logging continues, nothing acts. */
export const pausedFlag = (home: string): string => sharedPausedFlag(home, "claude-code");
export const judgeEpoch = (home: string): string => sharedJudgeEpoch(home, "claude-code");

/** Where `install.sh --claude-code` / `install.ps1 -ClaudeCode` put the bundle: `<home>/runtime/reflex-cc.js`. */
export const installedScript = (home: string): string => installedClaudeScript(home);

export function journalDays(home: string): number {
 return sharedJournalDays(home, "claudeCodeJournalDays");
}

export function sweepJournals(home: string, current: string, days: number, now = Date.now()): string[] {
 return sharedSweepJournals(home, current, days, "claude-code", now);
}

const MAX_TRANSCRIPT = 64 * 1024 * 1024;
function transcriptBytes(path: string): Buffer | undefined {
 try {
  if (!statSync(path).isFile()) return undefined;
  return readBounded(path, MAX_TRANSCRIPT).content;
 } catch {
  return undefined;
 }
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export const claudeCodeDialect: HookDialect = {
 host: HOST,
 stateDir: "claude-code",
 journalPrefix: "dev.reflex.cc",
 journalDaysConfigKey: "claudeCodeJournalDays",
 commandName: "reflex-cc",
 events: [...HOOK_EVENTS, ...SUBAGENT_HOOK_EVENTS],
 supportsPostToolBatch: true,
 supportsToolAsk: true,

 canVetoPrompt: (caps) => caps.promptVeto === "claude-code-submit",
 canParseErrors: (caps) => caps.errorFlags === "claude-code-hook",
 canEnforceStop: (caps) => caps.stopTiming === "main-final",

 isBackgroundCall: (toolName, toolInput) =>
  toolName === "Bash" &&
  toolInput !== null &&
  typeof toolInput === "object" &&
  "run_in_background" in toolInput &&
  (toolInput as { run_in_background?: unknown }).run_in_background === true,

 isToolRefusal: (input, errText) =>
  input.is_interrupt === true || /^\s*the user (?:doesn't|does not) want to proceed with this tool use\b/i.test(errText),

 bindTranscriptStart: (input, caps) => {
  const path = caps.transcriptUsage === "claude-code-transcript-path" ? str(input.transcript_path) : undefined;
  const bytes = path ? (existsSync(path) ? transcriptBytes(path) : Buffer.alloc(0)) : undefined;
  if (path && bytes !== undefined && (bytes.length === 0 || bytes.at(-1) === 10)) {
   return {
    transcript: resolve(path),
    cursor: bytes.length,
    prefix: createHash("sha256").update(bytes).digest("hex"),
    lines: bytes.reduce((n, byte) => n + (byte === 10 ? 1 : 0), 0),
   };
  }
  return undefined;
 },

 extractTranscriptUsage: (input, binding, hostSession) => {
  const path = str(input.transcript_path);
  if (
   path &&
   binding.transcript === resolve(path) &&
   validUsageNumber(binding.cursor, true) &&
   validUsageNumber(binding.lines, true) &&
   typeof binding.prefix === "string"
  ) {
   const bytes = transcriptBytes(path);
   if (
    bytes !== undefined &&
    bytes.length >= binding.cursor &&
    (bytes.length === 0 || bytes.at(-1) === 10) &&
    createHash("sha256").update(bytes.subarray(0, binding.cursor)).digest("hex") === binding.prefix
   ) {
    return claudeCodeSegmentUsage(bytes.toString("utf8").split("\n"), { session: hostSession, after: binding.lines }).usage;
   }
  }
  return {};
 },

 formatOutcome: (outcome: HookOutcome, takeNotices: () => string[]): HookProcessResult => {
  let out: HookOutput | undefined;
  if (outcome.kind === "inject") {
   out = { hookSpecificOutput: { hookEventName: outcome.event, additionalContext: outcome.text } };
  } else if (outcome.kind === "block") {
   if (outcome.event === "PreToolUse") {
    out = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: outcome.reason } };
   } else {
    out = { decision: "block", reason: outcome.reason };
   }
  } else if (outcome.kind === "ask") {
   out = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: outcome.reason } };
  }
  const fresh = takeNotices();
  if (fresh.length > 0) out = { ...out, systemMessage: fresh.join("\n") };
  return { exitCode: 0, ...(out !== undefined ? { stdout: out } : {}) };
 },
};

/**
 * Execute one Claude Code hook and return the full process result (exitCode + optional stdout).
 */
export async function runClaudeCodeHook(event: string, raw: string, opts: HookOptions = {}): Promise<HookProcessResult> {
 return runHookEngine(claudeCodeDialect, event, raw, opts);
}

/**
 * Handle one Claude Code hook. `raw` is the hook's stdin. Returns the JSON object to print, or
 * undefined for "no output" (exit 0, the host proceeds as if no hook ran).
 */
export async function runHook(event: string, raw: string, opts: HookOptions = {}): Promise<HookOutput | undefined> {
 return (await runClaudeCodeHook(event, raw, opts)).stdout;
}
