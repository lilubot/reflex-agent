// Zero-engine leaf constants and path helpers shared by settings mergers and hook adapters.
// Uses Node builtins (node:os, node:path) only so CLI settings helpers do not pull hooks/engine.ts.
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type HookEvent =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "PostToolBatch"
  | "Stop"
  | "SessionEnd";

export type SubagentHookEvent = "SubagentStart" | "SubagentStop";

export type ClaudeHookEvent = HookEvent | SubagentHookEvent;

export type EngineHookEvent = ClaudeHookEvent | "PostInvocation";

export const HOOK_EVENTS: readonly HookEvent[] = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PostToolBatch",
  "Stop",
  "SessionEnd",
];

export const SUBAGENT_HOOK_EVENTS: readonly SubagentHookEvent[] = [
  "SubagentStart",
  "SubagentStop",
];

export const CODEX_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
] as const;

export type CodexHookEvent = (typeof CODEX_HOOK_EVENTS)[number];

/**
 * Resolve OS home directory, preferring HOME / USERPROFILE over os.homedir()
 * because Bun on POSIX resolves os.homedir() from /etc/passwd rather than env.HOME.
 */
export function resolveOsHome(env: NodeJS.ProcessEnv = process.env): string {
  const candidate =
    process.platform === "win32"
      ? env.USERPROFILE?.trim() || env.HOME?.trim()
      : env.HOME?.trim() || env.USERPROFILE?.trim();
  if (candidate) return resolve(candidate);
  return homedir();
}

export function reflexHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.REFLEX_HOME;
  return override && override.trim() ? resolve(override) : join(resolveOsHome(env), ".reflex");
}

/** Where `install.sh --claude-code` / `install.ps1 -ClaudeCode` / `reflex init` put the CC bundle. */
export function installedClaudeScript(home = reflexHome()): string {
  return join(home, "runtime", "reflex-cc.js");
}

/** Where `reflex init` puts the Codex bundle. */
export function installedCodexScript(home = reflexHome()): string {
  return join(home, "runtime", "reflex-hook.js");
}
