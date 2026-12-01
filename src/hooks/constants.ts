// Zero-engine leaf constants and path helpers shared by settings mergers and hook adapters.
// Uses Node builtins (node:os, node:path) only so CLI settings helpers do not pull hooks/engine.ts.
import { homedir } from "node:os";
import { join } from "node:path";

export type HookEvent =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "PostToolBatch"
  | "Stop"
  | "SessionEnd";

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

export const CODEX_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
] as const;

export type CodexHookEvent = (typeof CODEX_HOOK_EVENTS)[number];

export function reflexHome(): string {
  return process.env.REFLEX_HOME || join(homedir(), ".reflex");
}

/** Where `install.sh --claude-code` / `install.ps1 -ClaudeCode` / `reflex init` put the CC bundle. */
export function installedClaudeScript(home = reflexHome()): string {
  return join(home, "runtime", "reflex-cc.js");
}

/** Where `reflex init` puts the Codex bundle. */
export function installedCodexScript(home = reflexHome()): string {
  return join(home, "runtime", "reflex-hook.js");
}
