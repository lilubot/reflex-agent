// Compatibility re-export facade over src/claude-code/adapter.ts.
// Preserves 100% of historical exports for callers and tests.
export {
 claudeCodeDialect,
 envPaused,
 HOOK_EVENTS,
 HOST,
 installedScript,
 JOURNAL_DAYS,
 journalDays,
 JUDGE_TYPE,
 judgeEpoch,
 pausedFlag,
 reflexHome,
 runClaudeCodeHook,
 runHook,
 sweepJournals,
 type HookEvent,
 type HookOptions,
 type HookOutput,
 type HookProcessResult,
 type HookProjection,
} from "./adapter.ts";
