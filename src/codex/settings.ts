// Safe, idempotent Codex CLI hooks.json and optional .codex-plugin/plugin.json merger/unmerger.
// Zero runtime dependencies: Node builtins and ../hooks/constants.ts only.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CODEX_HOOK_EVENTS, installedCodexScript as installedScript, reflexHome, type CodexHookEvent } from "../hooks/constants.ts";

export { CODEX_HOOK_EVENTS, type CodexHookEvent };

export type CodexSettingsErrorCode =
 | "MALFORMED_JSON"
 | "INVALID_ROOT"
 | "INVALID_HOOKS"
 | "SYMLINK_REFUSED"
 | "READ_ERROR"
 | "WRITE_ERROR";

export interface CodexHookCommand {
 type: "command";
 command: string;
 timeoutSec?: number;
 [key: string]: unknown;
}

export interface CodexHookGroup {
 matcher?: string;
 hooks: CodexHookCommand[];
 [key: string]: unknown;
}

export interface CodexInstallOptions {
 /** Exact path to hooks.json (overrides codexDir / CODEX_HOME). */
 hooksPath?: string;
 /** Override .codex directory (defaults to CODEX_HOME or ~/.codex). */
 codexDir?: string;
 /** Path to reflex-hook.js bundle (defaults to installedCodexScript()). */
 script?: string;
 /** Alias for `script`. */
 scriptPath?: string;
 /** Preview diff without creating directories, backups, or writing files. */
 dryRun?: boolean;
 /** Clock seam for deterministic backup filenames in tests. */
 now?: () => Date | number;
 /** Platform seam for cross-platform command formatting tests. */
 platform?: NodeJS.Platform;
}

export type CodexInstallResult =
 | {
   ok: true;
   hooksPath: string;
   path: string;
   changed: boolean;
   dryRun: boolean;
   eventsAffected: string[];
   backupPath?: string;
   before: string;
   after: string;
   diff: string;
  }
 | {
   ok: false;
   hooksPath: string;
   path: string;
   changed: false;
   dryRun: boolean;
   eventsAffected: string[];
   diff: string;
   code: CodexSettingsErrorCode;
   error: string;
  };

export interface CodexPluginOptions {
 root: string;
 script?: string;
 scriptPath?: string;
 dryRun?: boolean;
 name?: string;
 version?: string;
 description?: string;
 now?: () => Date | number;
 platform?: NodeJS.Platform;
}

export interface CodexPluginResult {
 ok: boolean;
 pluginPath: string;
 hooksPath: string;
 changed: boolean;
 dryRun: boolean;
 pluginBackupPath?: string;
 pluginContent: string;
 pluginDiff: string;
 hooksResult: CodexInstallResult;
 code?: CodexSettingsErrorCode | "PLUGIN_ERROR";
 error?: string;
}

interface TextFormat {
 hasBom: boolean;
 eol: "\n" | "\r\n";
 indent: string | number;
 trailingNewline: boolean;
}

const DEFAULT_FORMAT: TextFormat = {
 hasBom: false,
 eol: "\n",
 indent: 2,
 trailingNewline: true,
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
 typeof v === "object" && v !== null && !Array.isArray(v);

/** Resolve Codex configuration directory, honoring CODEX_HOME. */
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
 const override = env.CODEX_HOME?.trim();
 return override ? resolve(override) : join(homedir(), ".codex");
}

/** Resolve the hooks.json path under CODEX_HOME (or explicit dir). */
export function codexHooksPath(dir = codexHome()): string {
 return join(dir, "hooks.json");
}

/** Default installed bundle path under Reflex home: `<home>/runtime/reflex-hook.js`. */
export function installedCodexScript(home = reflexHome()): string {
 return installedScript(home);
}

/** Resolve `<root>/.codex-plugin/plugin.json`. */
export function codexPluginManifestPath(root: string): string {
 return join(resolve(root), ".codex-plugin", "plugin.json");
}

/** Format a Reflex Codex hook command string for POSIX sh or Windows cmd/PowerShell. */
export function formatHookCommand(
 script: string,
 event: CodexHookEvent,
 platform: NodeJS.Platform = process.platform,
): string {
 if (platform === "win32") {
  return `node "${script.replaceAll('"', '\\"')}" hook ${event}`;
 }
 return `node '${script.replaceAll("'", "'\\''")}' hook ${event}`;
}

const CODEX_EVENT_SET = new Set<string>(CODEX_HOOK_EVENTS);
const JS_RUNTIMES = new Set(["node", "node.exe", "bun", "bun.exe"]);
const POSIX_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);
const CMD_SHELLS = new Set(["cmd", "cmd.exe"]);
const PWSH_SHELLS = new Set(["powershell", "powershell.exe", "pwsh", "pwsh.exe"]);
const NODE_EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-c", "--check"]);
const NODE_VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--env-file", "--conditions", "-C"]);

function isNodeEvalFlag(arg: string): boolean {
 return (
  NODE_EVAL_FLAGS.has(arg) ||
  arg.startsWith("--eval=") ||
  arg.startsWith("--print=") ||
  arg.startsWith("--check=") ||
  /^-[epc]+$/.test(arg)
 );
}

function commandBasename(token: string): string {
 const parts = token.split(/[/\\]/);
 return parts[parts.length - 1] ?? "";
}

function isReflexCodexTarget(token: string): boolean {
 const base = commandBasename(token);
 return base === "reflex-hook" || base === "reflex-hook.js";
}

function hasCodexHookSubcommand(tokens: string[], startIdx: number): boolean {
 if (startIdx >= tokens.length) return false;
 const sub = tokens[startIdx]!;
 if (sub === "hook") {
  if (tokens.length === startIdx + 1) return true;
  return tokens.length === startIdx + 2 && /^[A-Za-z]+$/.test(tokens[startIdx + 1]!);
 }
 return tokens.length === startIdx + 1 && CODEX_EVENT_SET.has(sub);
}

function tokenizeCommandSegments(input: string): string[][] | null {
 const segments: string[][] = [];
 let tokens: string[] = [];
 let current = "";
 let inToken = false;
 let quote: "'" | '"' | null = null;

 const flushToken = (): void => {
  if (inToken) {
   tokens.push(current);
   current = "";
   inToken = false;
  }
 };

 const flushSegment = (): void => {
  flushToken();
  if (tokens.length > 0) {
   segments.push(tokens);
   tokens = [];
  }
 };

 for (let i = 0; i < input.length; i++) {
  const ch = input[i]!;
  if (quote === "'") {
   if (ch === "'") {
    quote = null;
   } else {
    current += ch;
   }
   continue;
  }
  if (quote === '"') {
   if (ch === '"') {
    quote = null;
   } else if (ch === "\\" && i + 1 < input.length) {
    const next = input[i + 1]!;
    if (next === '"' || next === "\\") {
     current += next;
     i++;
    } else {
     current += ch;
    }
   } else {
    current += ch;
   }
   continue;
  }

  if (ch === " " || ch === "\t") {
   flushToken();
   continue;
  }
  if (ch === "\n" || ch === "\r") {
   flushSegment();
   continue;
  }
  if (ch === "#" && !inToken) {
   flushSegment();
   while (i + 1 < input.length && input[i + 1] !== "\n") i++;
   continue;
  }
  if (ch === "'" || ch === '"') {
   quote = ch;
   inToken = true;
   continue;
  }
  if (ch === ";") {
   flushSegment();
   continue;
  }
  if (ch === "|") {
   if (input[i + 1] === "|") i++;
   flushSegment();
   continue;
  }
  if (ch === "&") {
   if (input[i + 1] === "&") {
    i++;
    flushSegment();
   } else if (!inToken && tokens.length === 0) {
    tokens.push("&");
   } else {
    flushSegment();
   }
   continue;
  }
  if (ch === "\\" && i + 1 < input.length) {
   inToken = true;
   const next = input[i + 1]!;
   if (next === "'" || next === '"' || next === "\\" || next === " " || next === "\t") {
    current += next;
    i++;
   } else {
    current += ch;
   }
   continue;
  }
  inToken = true;
  current += ch;
 }

 if (quote !== null) return null;
 flushSegment();
 return segments;
}

function isReflexCodexSegment(tokens: string[], depth: number): boolean {
 let idx = 0;
 while (idx < tokens.length) {
  const tok = tokens[idx]!;
  if (tok === "&" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
   idx++;
   continue;
  }
  break;
 }
 if (idx >= tokens.length) return false;

 if (commandBasename(tokens[idx]!).toLowerCase() === "env") {
  idx++;
  while (idx < tokens.length) {
   const tok = tokens[idx]!;
   if (tok === "-u" || tok === "--unset" || tok === "-C" || tok === "--chdir") {
    idx += 2;
    continue;
   }
   if (tok.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
    idx++;
    continue;
   }
   break;
  }
 }
 if (idx < tokens.length && tokens[idx] === "exec") {
  idx++;
  while (idx < tokens.length) {
   const tok = tokens[idx]!;
   if (tok === "-a") {
    idx += 2;
    continue;
   }
   if (tok.startsWith("-")) {
    idx++;
    continue;
   }
   break;
  }
 }
 if (idx >= tokens.length) return false;

 const exe = tokens[idx]!;
 if (isReflexCodexTarget(exe)) {
  return hasCodexHookSubcommand(tokens, idx + 1);
 }

 const exeLower = commandBasename(exe).toLowerCase();
 if (JS_RUNTIMES.has(exeLower)) {
  const isBun = exeLower.startsWith("bun");
  let bunRunSkipped = false;
  let j = idx + 1;
  while (j < tokens.length) {
   const arg = tokens[j]!;
   if (arg === "--") {
    j++;
    break;
   }
   if (isBun && !bunRunSkipped && arg === "run") {
    bunRunSkipped = true;
    j++;
    continue;
   }
   if (isNodeEvalFlag(arg)) return false;
   if (NODE_VALUE_FLAGS.has(arg)) {
    j += 2;
    continue;
   }
   if (arg.startsWith("-")) {
    j++;
    continue;
   }
   break;
  }
  return j < tokens.length && isReflexCodexTarget(tokens[j]!) && hasCodexHookSubcommand(tokens, j + 1);
 }

 if (depth < 3) {
  if (POSIX_SHELLS.has(exeLower)) {
   let j = idx + 1;
   while (j < tokens.length) {
    const arg = tokens[j]!;
    if (/^-[a-zA-Z]*c$/.test(arg)) {
     return j + 1 < tokens.length && isReflexCodexCommandDepth(tokens[j + 1]!, depth + 1);
    }
    if (arg === "-o" || arg === "+o") {
     j += 2;
     continue;
    }
    if (arg.startsWith("-") || arg.startsWith("+")) {
     j++;
     continue;
    }
    break;
   }
   return false;
  }
  if (CMD_SHELLS.has(exeLower)) {
   let j = idx + 1;
   while (j < tokens.length && /^\/(?:d|q|s|a|u|e:(?:on|off)|f:(?:on|off)|v:(?:on|off))$/i.test(tokens[j]!)) {
    j++;
   }
   const flag = tokens[j]?.toLowerCase();
   if ((flag === "/c" || flag === "/k") && j + 1 < tokens.length) {
    if (tokens.length === j + 2) return isReflexCodexCommandDepth(tokens[j + 1]!, depth + 1);
    return isReflexCodexSegment(tokens.slice(j + 1), depth + 1);
   }
   return false;
  }
  if (PWSH_SHELLS.has(exeLower)) {
   let j = idx + 1;
   while (j < tokens.length) {
    const lower = tokens[j]!.toLowerCase();
    if (lower === "-c" || lower === "-command") {
     if (j + 1 >= tokens.length) return false;
     if (tokens.length === j + 2) return isReflexCodexCommandDepth(tokens[j + 1]!, depth + 1);
     return isReflexCodexSegment(tokens.slice(j + 1), depth + 1);
    }
    if (lower === "-file" || lower === "-f") return false;
    if (
     lower === "-executionpolicy" ||
     lower === "-ep" ||
     lower === "-windowstyle" ||
     lower === "-w" ||
     lower === "-inputformat" ||
     lower === "-outputformat"
    ) {
     j += 2;
     continue;
    }
    if (lower.startsWith("-")) {
     j++;
     continue;
    }
    break;
   }
   return false;
  }
 }

 return false;
}

function isReflexCodexCommandDepth(command: string, depth: number): boolean {
 const trimmed = command.trim();
 if (!trimmed) return false;
 const segments = tokenizeCommandSegments(trimmed);
 if (!segments) return false;
 return segments.some((seg) => isReflexCodexSegment(seg, depth));
}

/** Identify whether a command string belongs to Reflex's Codex hook bundle. */
export function isReflexCodexCommand(command: unknown): boolean {
 if (typeof command !== "string") return false;
 return isReflexCodexCommandDepth(command, 0);
}

/** Build the Codex hooks object covering all 5 handled events (`timeoutSec: 10`). */
export function codexHooksBlock(
 script: string,
 platform: NodeJS.Platform = process.platform,
): Record<CodexHookEvent, CodexHookGroup[]> {
 const hooks = {} as Record<CodexHookEvent, CodexHookGroup[]>;
 for (const event of CODEX_HOOK_EVENTS) {
  hooks[event] = [
   {
    hooks: [{ type: "command", command: formatHookCommand(script, event, platform), timeoutSec: 10 }],
   },
  ];
 }
 return hooks;
}

/** Render a standalone `hooks.json` string for the given script path. */
export function codexHooksJson(
 script = installedCodexScript(),
 platform: NodeJS.Platform = process.platform,
): string {
 return `${JSON.stringify({ hooks: codexHooksBlock(script, platform) }, null, 2)}\n`;
}

class HooksParseError extends Error {
 constructor(readonly code: CodexSettingsErrorCode, message: string) {
  super(message);
 }
}

function parseHooksWithFormat(
 raw: string,
 pathForError = "hooks.json",
): { doc: Record<string, unknown>; fmt: TextFormat } {
 const hasBom = raw.startsWith("\uFEFF");
 const body = hasBom ? raw.slice(1) : raw;
 const eol: "\n" | "\r\n" = body.includes("\r\n") ? "\r\n" : "\n";
 const trailingNewline = body.endsWith("\n");
 const indentMatch = body.match(/(?:\r?\n)([ \t]+)\S/);
 const indent: string | number = indentMatch ? indentMatch[1]! : 2;

 let parsed: unknown;
 try {
  parsed = JSON.parse(body);
 } catch (e) {
  throw new HooksParseError(
   "MALFORMED_JSON",
   `Malformed JSON in ${pathForError}: ${e instanceof Error ? e.message : String(e)}`,
  );
 }

 if (!isPlainObject(parsed)) {
  throw new HooksParseError("INVALID_ROOT", `Invalid root in ${pathForError}: expected a JSON object`);
 }

 if ("hooks" in parsed && parsed.hooks !== undefined) {
  if (!isPlainObject(parsed.hooks)) {
   throw new HooksParseError("INVALID_HOOKS", `Invalid "hooks" in ${pathForError}: expected an object`);
  }
  for (const [event, groups] of Object.entries(parsed.hooks)) {
   if (!Array.isArray(groups)) {
    throw new HooksParseError("INVALID_HOOKS", `Invalid "hooks.${event}" in ${pathForError}: expected an array`);
   }
   for (const group of groups) {
    if (!isPlainObject(group)) {
     throw new HooksParseError(
      "INVALID_HOOKS",
      `Invalid group in "hooks.${event}" in ${pathForError}: expected an object`,
     );
    }
    if ("hooks" in group && group.hooks !== undefined) {
     if (!Array.isArray(group.hooks)) {
      throw new HooksParseError(
       "INVALID_HOOKS",
       `Invalid inner "hooks" array in "hooks.${event}" in ${pathForError}: expected an array`,
      );
     }
     for (const item of group.hooks) {
      if (!isPlainObject(item)) {
       throw new HooksParseError(
        "INVALID_HOOKS",
        `Invalid hook entry in "hooks.${event}" in ${pathForError}: expected an object`,
       );
      }
     }
    }
   }
  }
 }

 return { doc: parsed, fmt: { hasBom, eol, indent, trailingNewline } };
}

/** Parse and validate a Codex `hooks.json` document; throws descriptive Error on invalid JSON or structure. */
export function parseHooksDocument(raw: string, pathForError = "hooks.json"): Record<string, unknown> {
 return parseHooksWithFormat(raw, pathForError).doc;
}

function mergeWithDetails(
 existing: Record<string, unknown>,
 script: string,
 platform: NodeJS.Platform = process.platform,
): { doc: Record<string, unknown>; changed: boolean; eventsAffected: string[] } {
 const nextDoc = structuredClone(existing);
 if ("hooks" in nextDoc && nextDoc.hooks !== undefined && !isPlainObject(nextDoc.hooks)) {
  throw new HooksParseError("INVALID_HOOKS", 'Invalid "hooks": expected an object');
 }
 if (!isPlainObject(nextDoc.hooks)) {
  nextDoc.hooks = {};
 }
 const hooksObj = nextDoc.hooks as Record<string, unknown>;
 let changed = false;
 const eventsAffected: string[] = [];

 for (const event of CODEX_HOOK_EVENTS) {
  const expectedCmd = formatHookCommand(script, event, platform);
  const expectedEntry: CodexHookCommand = { type: "command", command: expectedCmd, timeoutSec: 10 };
  const expectedGroup: CodexHookGroup = { hooks: [expectedEntry] };

  const rawGroups = hooksObj[event];
  if (rawGroups !== undefined && !Array.isArray(rawGroups)) {
   throw new HooksParseError("INVALID_HOOKS", `Invalid "hooks.${event}": expected an array`);
  }
  const existingGroups = (rawGroups as CodexHookGroup[] | undefined) ?? [];
  if (existingGroups.length === 0) {
   hooksObj[event] = [expectedGroup];
   changed = true;
   eventsAffected.push(event);
   continue;
  }

  let keptReflexGroupIndex = -1;
  let eventChanged = false;
  const nextGroups: CodexHookGroup[] = [];

  for (const group of existingGroups) {
   if (!isPlainObject(group)) {
    throw new HooksParseError("INVALID_HOOKS", `Invalid group in "hooks.${event}": expected an object`);
   }
   const inner = Array.isArray(group.hooks) ? group.hooks : undefined;
   if (!inner) {
    nextGroups.push(group);
    continue;
   }

   const hasReflex = inner.some((h) => isPlainObject(h) && isReflexCodexCommand(h.command));
   if (!hasReflex) {
    nextGroups.push(group);
    continue;
   }

   const isMatcherless = !group.matcher;
   const allReflex = inner.length >= 1 && inner.every((h) => isPlainObject(h) && isReflexCodexCommand(h.command));

   if (isMatcherless && allReflex) {
    if (keptReflexGroupIndex === -1) {
     keptReflexGroupIndex = nextGroups.length;
     const first = inner[0]!;
     const matchesExact =
      inner.length === 1 &&
      group.matcher === undefined &&
      first.type === "command" &&
      first.command === expectedCmd &&
      first.timeoutSec === 10 &&
      Object.keys(first).length === 3 &&
      Object.keys(group).length === 1;
     if (matchesExact) {
      nextGroups.push(group);
     } else {
      nextGroups.push(expectedGroup);
      eventChanged = true;
     }
    } else {
     eventChanged = true;
    }
   } else {
    const remaining = inner.filter((h) => !(isPlainObject(h) && isReflexCodexCommand(h.command)));
    eventChanged = true;
    if (remaining.length > 0) {
     nextGroups.push({ ...group, hooks: remaining });
    }
   }
  }

  if (keptReflexGroupIndex === -1) {
   nextGroups.push(expectedGroup);
   eventChanged = true;
  }

  if (eventChanged) {
   hooksObj[event] = nextGroups;
   changed = true;
   eventsAffected.push(event);
  }
 }

 return { doc: nextDoc, changed, eventsAffected };
}

/** Pure, idempotent merge of Reflex hooks into a parsed Codex `hooks.json` object. */
export function mergeCodexHooksDoc(
 existing: Record<string, unknown>,
 script: string,
 platform: NodeJS.Platform = process.platform,
): Record<string, unknown> {
 return mergeWithDetails(existing, script, platform).doc;
}

function unmergeWithDetails(existing: Record<string, unknown>): {
 doc: Record<string, unknown>;
 changed: boolean;
 eventsAffected: string[];
} {
 const nextDoc = structuredClone(existing);
 if (!isPlainObject(nextDoc.hooks)) {
  return { doc: nextDoc, changed: false, eventsAffected: [] };
 }
 const hooksObj = nextDoc.hooks as Record<string, unknown>;
 let changed = false;
 const eventsAffected: string[] = [];

 for (const [event, rawGroups] of Object.entries(hooksObj)) {
  if (!Array.isArray(rawGroups)) continue;
  let eventModified = false;
  const nextGroups: CodexHookGroup[] = [];

  for (const group of rawGroups) {
   if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
    nextGroups.push(group as CodexHookGroup);
    continue;
   }
   const remaining = group.hooks.filter((h) => !(isPlainObject(h) && isReflexCodexCommand(h.command)));
   if (remaining.length === group.hooks.length) {
    nextGroups.push(group as CodexHookGroup);
   } else {
    eventModified = true;
    if (remaining.length > 0) {
     nextGroups.push({ ...(group as CodexHookGroup), hooks: remaining });
    }
   }
  }

  if (eventModified) {
   changed = true;
   eventsAffected.push(event);
   if (nextGroups.length === 0) {
    delete hooksObj[event];
   } else {
    hooksObj[event] = nextGroups;
   }
  }
 }

 return { doc: nextDoc, changed, eventsAffected };
}

/** Pure removal of Reflex hook commands from a parsed Codex `hooks.json` object. */
export function unmergeCodexHooksDoc(existing: Record<string, unknown>): Record<string, unknown> {
 return unmergeWithDetails(existing).doc;
}

function splitDiffLines(text: string): string[] {
 if (text === "") return [];
 const lines = text.split("\n");
 if (lines.at(-1) === "") lines.pop();
 return lines;
}

interface DiffOp {
 type: " " | "-" | "+";
 line: string;
 oldLine?: number;
 newLine?: number;
}

/** Format a standard unified diff between two text strings. */
export function formatUnifiedDiff(before: string, after: string, pathLabel: string): string {
 const beforeNorm = before.replaceAll("\r\n", "\n");
 const afterNorm = after.replaceAll("\r\n", "\n");
 if (beforeNorm === afterNorm) return "";

 const oldLines = splitDiffLines(beforeNorm);
 const newLines = splitDiffLines(afterNorm);
 const m = oldLines.length;
 const n = newLines.length;
 const beforeLabel = beforeNorm === "" ? "/dev/null" : pathLabel;

 const ops: DiffOp[] = [];
 if (m * n > 2_000_000) {
  let prefix = 0;
  while (prefix < m && prefix < n && oldLines[prefix] === newLines[prefix]) {
   ops.push({ type: " ", line: oldLines[prefix]!, oldLine: prefix + 1, newLine: prefix + 1 });
   prefix++;
  }
  let suffix = 0;
  while (
   suffix < m - prefix &&
   suffix < n - prefix &&
   oldLines[m - 1 - suffix] === newLines[n - 1 - suffix]
  ) {
   suffix++;
  }
  for (let i = prefix; i < m - suffix; i++) ops.push({ type: "-", line: oldLines[i]!, oldLine: i + 1 });
  for (let j = prefix; j < n - suffix; j++) ops.push({ type: "+", line: newLines[j]!, newLine: j + 1 });
  for (let k = 0; k < suffix; k++) {
   const oi = m - suffix + k;
   const ni = n - suffix + k;
   ops.push({ type: " ", line: oldLines[oi]!, oldLine: oi + 1, newLine: ni + 1 });
  }
 } else {
  const cols = n + 1;
  const dp = new Int32Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i--) {
   for (let j = n - 1; j >= 0; j--) {
    if (oldLines[i] === newLines[j]) {
     dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)]! + 1;
    } else {
     const down = dp[(i + 1) * cols + j]!;
     const right = dp[i * cols + (j + 1)]!;
     dp[i * cols + j] = down >= right ? down : right;
    }
   }
  }
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
   if (i < m && j < n && oldLines[i] === newLines[j]) {
    ops.push({ type: " ", line: oldLines[i]!, oldLine: i + 1, newLine: j + 1 });
    i++;
    j++;
   } else if (i < m && (j === n || dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!)) {
    ops.push({ type: "-", line: oldLines[i]!, oldLine: i + 1 });
    i++;
   } else {
    ops.push({ type: "+", line: newLines[j]!, newLine: j + 1 });
    j++;
   }
  }
 }

 const CONTEXT = 3;
 const changeIndices: number[] = [];
 for (let k = 0; k < ops.length; k++) {
  if (ops[k]!.type !== " ") changeIndices.push(k);
 }
 if (changeIndices.length === 0) return "";

 const hunks: Array<[number, number]> = [];
 for (const idx of changeIndices) {
  const start = Math.max(0, idx - CONTEXT);
  const end = Math.min(ops.length - 1, idx + CONTEXT);
  const prev = hunks.at(-1);
  if (prev && start <= prev[1] + 1) {
   prev[1] = Math.max(prev[1], end);
  } else {
   hunks.push([start, end]);
  }
 }

 const out: string[] = [`--- ${beforeLabel}`, `+++ ${pathLabel}`];
 for (const [start, end] of hunks) {
  let oldCount = 0;
  let newCount = 0;
  let firstOld: number | undefined;
  let firstNew: number | undefined;
  for (let k = start; k <= end; k++) {
   const op = ops[k]!;
   if (op.type !== "+") {
    oldCount++;
    if (firstOld === undefined) firstOld = op.oldLine;
   }
   if (op.type !== "-") {
    newCount++;
    if (firstNew === undefined) firstNew = op.newLine;
   }
  }
  let oldBefore = 0;
  let newBefore = 0;
  for (let k = 0; k < start; k++) {
   if (ops[k]!.type !== "+") oldBefore++;
   if (ops[k]!.type !== "-") newBefore++;
  }
  const oldStart = oldCount === 0 ? oldBefore : (firstOld ?? 1);
  const newStart = newCount === 0 ? newBefore : (firstNew ?? 1);
  out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
  for (let k = start; k <= end; k++) {
   const op = ops[k]!;
   out.push(`${op.type}${op.line}`);
  }
 }

 return `${out.join("\n")}\n`;
}

function serializeDocument(doc: Record<string, unknown>, fmt: TextFormat): string {
 let json = JSON.stringify(doc, null, fmt.indent);
 if (fmt.eol === "\r\n") json = json.replace(/\n/g, "\r\n");
 if (fmt.trailingNewline) json += fmt.eol;
 if (fmt.hasBom) json = `\uFEFF${json}`;
 return json;
}

function toDate(now?: () => Date | number): Date {
 if (!now) return new Date();
 const v = now();
 return v instanceof Date ? v : new Date(v);
}

function writeRawBackup(targetPath: string, rawBytes: Buffer, mode: number, now?: () => Date | number): string {
 const safeTs = toDate(now).toISOString().replace(/[:.]/g, "-");
 const base = `${targetPath}.bak-${safeTs}`;
 for (let attempt = 0; ; attempt++) {
  const candidate = attempt === 0 ? base : `${base}-${attempt}`;
  try {
   writeFileSync(candidate, rawBytes, { flag: "wx", mode });
   return candidate;
  } catch (e) {
   if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
   throw e;
  }
 }
}

function atomicWriteBytes(file: string, content: Buffer, mode: number): void {
 const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
 const wait = new Int32Array(new SharedArrayBuffer(4));
 try {
  writeFileSync(tmp, content, { mode });
  const deadline = Date.now() + 500;
  for (; ;) {
   try {
    renameSync(tmp, file);
    return;
   } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "";
    if (!["EPERM", "EACCES", "EBUSY"].includes(code) || Date.now() >= deadline) throw e;
    Atomics.wait(wait, 0, 0, 10);
   }
  }
 } finally {
  try {
   rmSync(tmp, { force: true });
  } catch {
   // best-effort cleanup
  }
 }
}

function resolveTarget(opts?: CodexInstallOptions): {
 hooksPath: string;
 scriptPath: string;
 dryRun: boolean;
 now?: () => Date | number;
 platform: NodeJS.Platform;
} {
 const hooksPath = opts?.hooksPath ? resolve(opts.hooksPath) : codexHooksPath(opts?.codexDir);
 const scriptPath = resolve(opts?.script ?? opts?.scriptPath ?? installedCodexScript(reflexHome()));
 const dryRun = opts?.dryRun === true;
 const platform = opts?.platform ?? process.platform;
 return { hooksPath, scriptPath, dryRun, now: opts?.now, platform };
}

function checkNotSymlink(filePath: string, dryRun: boolean): CodexInstallResult | undefined {
 try {
  const dirSt = lstatSync(dirname(filePath));
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
   return {
    ok: false,
    hooksPath: filePath,
    path: filePath,
    changed: false,
    dryRun,
    eventsAffected: [],
    diff: "",
    code: "SYMLINK_REFUSED",
    error: dirSt.isSymbolicLink()
     ? `Refusing symlinked Codex hooks directory: ${dirname(filePath)}`
     : `Expected directory at ${dirname(filePath)}`,
   };
  }
 } catch (e) {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
   return {
    ok: false,
    hooksPath: filePath,
    path: filePath,
    changed: false,
    dryRun,
    eventsAffected: [],
    diff: "",
    code: "READ_ERROR",
    error: `Failed to inspect ${dirname(filePath)}: ${e instanceof Error ? e.message : String(e)}`,
   };
  }
 }
 try {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink()) {
   return {
    ok: false,
    hooksPath: filePath,
    path: filePath,
    changed: false,
    dryRun,
    eventsAffected: [],
    diff: "",
    code: "SYMLINK_REFUSED",
    error: `Refusing symlinked Codex hooks file: ${filePath}`,
   };
  }
 } catch (e) {
  if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  return {
   ok: false,
   hooksPath: filePath,
   path: filePath,
   changed: false,
   dryRun,
   eventsAffected: [],
   diff: "",
   code: "READ_ERROR",
   error: `Failed to inspect ${filePath}: ${e instanceof Error ? e.message : String(e)}`,
  };
 }
 return undefined;
}

/**
 * Safely merge Reflex hooks into Codex CLI's `hooks.json`.
 * Refuses malformed JSON/structure or symlinks without writing anything, supports `dryRun` diff previews,
 * and writes a Windows-safe raw-byte backup (`hooks.json.bak-...`) whenever an existing file is updated.
 */
export function installCodexHooks(opts?: CodexInstallOptions): CodexInstallResult {
 const { hooksPath, scriptPath, dryRun, now, platform } = resolveTarget(opts);
 const symlinkFail = checkNotSymlink(hooksPath, dryRun);
 if (symlinkFail) return symlinkFail;
 const exists = existsSync(hooksPath);

 let beforeBytes: Buffer | undefined;
 let beforeText = "";
 let fileMode = 0o600;
 let fmt: TextFormat = DEFAULT_FORMAT;
 let doc: Record<string, unknown> = {};

 if (exists) {
  try {
   beforeBytes = readFileSync(hooksPath);
   fileMode = statSync(hooksPath).mode & 0o777;
  } catch (e) {
   return {
    ok: false,
    hooksPath,
    path: hooksPath,
    changed: false,
    dryRun,
    eventsAffected: [],
    diff: "",
    code: "READ_ERROR",
    error: `Failed to read ${hooksPath}: ${e instanceof Error ? e.message : String(e)}`,
   };
  }
  beforeText = beforeBytes.toString("utf8");
  try {
   const parsed = parseHooksWithFormat(beforeText, hooksPath);
   doc = parsed.doc;
   fmt = parsed.fmt;
  } catch (e) {
   const code = e instanceof HooksParseError ? e.code : "MALFORMED_JSON";
   return {
    ok: false,
    hooksPath,
    path: hooksPath,
    changed: false,
    dryRun,
    eventsAffected: [],
    diff: "",
    code,
    error: e instanceof Error ? e.message : String(e),
   };
  }
 }

 const merged = mergeWithDetails(doc, scriptPath, platform);
 if (!merged.changed) {
  return {
   ok: true,
   hooksPath,
   path: hooksPath,
   changed: false,
   dryRun,
   eventsAffected: [],
   before: beforeText,
   after: beforeText,
   diff: "",
  };
 }

 const afterText = serializeDocument(merged.doc, fmt);
 const diffBefore = fmt.hasBom && beforeText.startsWith("\uFEFF") ? beforeText.slice(1) : beforeText;
 const diffAfter = fmt.hasBom && afterText.startsWith("\uFEFF") ? afterText.slice(1) : afterText;
 const diff = formatUnifiedDiff(diffBefore, diffAfter, hooksPath);

 if (dryRun) {
  return {
   ok: true,
   hooksPath,
   path: hooksPath,
   changed: true,
   dryRun: true,
   eventsAffected: merged.eventsAffected,
   before: beforeText,
   after: afterText,
   diff,
  };
 }

 let backupPath: string | undefined;
 try {
  mkdirSync(dirname(hooksPath), { recursive: true });
  backupPath = beforeBytes !== undefined ? writeRawBackup(hooksPath, beforeBytes, fileMode, now) : undefined;
  atomicWriteBytes(hooksPath, Buffer.from(afterText, "utf8"), fileMode);
  return {
   ok: true,
   hooksPath,
   path: hooksPath,
   changed: true,
   dryRun: false,
   eventsAffected: merged.eventsAffected,
   ...(backupPath !== undefined ? { backupPath } : {}),
   before: beforeText,
   after: afterText,
   diff,
  };
 } catch (e) {
  if (backupPath) {
   try {
    rmSync(backupPath, { force: true });
   } catch {
    // best-effort cleanup
   }
  }
  return {
   ok: false,
   hooksPath,
   path: hooksPath,
   changed: false,
   dryRun: false,
   eventsAffected: [],
   diff: "",
   code: "WRITE_ERROR",
   error: `Failed to write ${hooksPath}: ${e instanceof Error ? e.message : String(e)}`,
  };
 }
}

/**
 * Safely remove Reflex hooks from Codex CLI's `hooks.json`.
 * Preserves existing user hooks, supports `dryRun`, refuses malformed JSON, and writes a backup on mutation.
 */
export function uninstallCodexHooks(opts?: CodexInstallOptions): CodexInstallResult {
 const { hooksPath, dryRun, now } = resolveTarget(opts);
 const symlinkFail = checkNotSymlink(hooksPath, dryRun);
 if (symlinkFail) return symlinkFail;
 if (!existsSync(hooksPath)) {
  return {
   ok: true,
   hooksPath,
   path: hooksPath,
   changed: false,
   dryRun,
   eventsAffected: [],
   before: "",
   after: "",
   diff: "",
  };
 }

 let beforeBytes: Buffer;
 let fileMode = 0o600;
 try {
  beforeBytes = readFileSync(hooksPath);
  fileMode = statSync(hooksPath).mode & 0o777;
 } catch (e) {
  return {
   ok: false,
   hooksPath,
   path: hooksPath,
   changed: false,
   dryRun,
   eventsAffected: [],
   diff: "",
   code: "READ_ERROR",
   error: `Failed to read ${hooksPath}: ${e instanceof Error ? e.message : String(e)}`,
  };
 }

 const beforeText = beforeBytes.toString("utf8");
 let doc: Record<string, unknown>;
 let fmt: TextFormat;
 try {
  const parsed = parseHooksWithFormat(beforeText, hooksPath);
  doc = parsed.doc;
  fmt = parsed.fmt;
 } catch (e) {
  const code = e instanceof HooksParseError ? e.code : "MALFORMED_JSON";
  return {
   ok: false,
   hooksPath,
   path: hooksPath,
   changed: false,
   dryRun,
   eventsAffected: [],
   diff: "",
   code,
   error: e instanceof Error ? e.message : String(e),
  };
 }

 const unmerged = unmergeWithDetails(doc);
 if (!unmerged.changed) {
  return {
   ok: true,
   hooksPath,
   path: hooksPath,
   changed: false,
   dryRun,
   eventsAffected: [],
   before: beforeText,
   after: beforeText,
   diff: "",
  };
 }

 const afterText = serializeDocument(unmerged.doc, fmt);
 const diffBefore = fmt.hasBom && beforeText.startsWith("\uFEFF") ? beforeText.slice(1) : beforeText;
 const diffAfter = fmt.hasBom && afterText.startsWith("\uFEFF") ? afterText.slice(1) : afterText;
 const diff = formatUnifiedDiff(diffBefore, diffAfter, hooksPath);

 if (dryRun) {
  return {
   ok: true,
   hooksPath,
   path: hooksPath,
   changed: true,
   dryRun: true,
   eventsAffected: unmerged.eventsAffected,
   before: beforeText,
   after: afterText,
   diff,
  };
 }

 let backupPath: string | undefined;
 try {
  backupPath = writeRawBackup(hooksPath, beforeBytes, fileMode, now);
  atomicWriteBytes(hooksPath, Buffer.from(afterText, "utf8"), fileMode);
  return {
   ok: true,
   hooksPath,
   path: hooksPath,
   changed: true,
   dryRun: false,
   eventsAffected: unmerged.eventsAffected,
   backupPath,
   before: beforeText,
   after: afterText,
   diff,
  };
 } catch (e) {
  if (backupPath) {
   try {
    rmSync(backupPath, { force: true });
   } catch {
    // best-effort cleanup
   }
  }
  return {
   ok: false,
   hooksPath,
   path: hooksPath,
   changed: false,
   dryRun: false,
   eventsAffected: [],
   diff: "",
   code: "WRITE_ERROR",
   error: `Failed to write ${hooksPath}: ${e instanceof Error ? e.message : String(e)}`,
  };
 }
}

/** Build the `.codex-plugin/plugin.json` manifest object referencing sibling `./hooks.json`. */
export function codexPluginManifest(opts?: {
 name?: string;
 version?: string;
 description?: string;
}): Record<string, unknown> {
 return {
  name: opts?.name ?? "reflex",
  version: opts?.version ?? "0.2.0",
  description:
   opts?.description ??
   "Reflex — evidence-backed behavioral guardrails and deterministic workflows for coding agents.",
  hooks: "./hooks.json",
 };
}

/**
 * Install `<root>/.codex-plugin/plugin.json` (`hooks: "./hooks.json"`) and cleanly merge
 * sibling `<root>/hooks.json` via `installCodexHooks`.
 */
export function installCodexPlugin(opts: CodexPluginOptions): CodexPluginResult {
 const root = resolve(opts.root);
 const pluginPath = codexPluginManifestPath(root);
 const pluginDir = dirname(pluginPath);
 const hooksPath = join(root, "hooks.json");
 const dryRun = opts.dryRun === true;
 const pluginContent = `${JSON.stringify(codexPluginManifest(opts), null, 2)}\n`;

 // Dry-run hooks.json validation and diff before mutating anything on disk.
 const hooksDryRun = installCodexHooks({
  hooksPath,
  script: opts.script ?? opts.scriptPath,
  dryRun: true,
  now: opts.now,
  platform: opts.platform,
 });
 if (!hooksDryRun.ok) {
  return {
   ok: false,
   pluginPath,
   hooksPath,
   changed: false,
   dryRun,
   pluginContent,
   pluginDiff: "",
   hooksResult: { ...hooksDryRun, dryRun },
   code: hooksDryRun.code,
   error: hooksDryRun.error,
  };
 }

 const failPrecondition = (error: string, code: CodexSettingsErrorCode | "PLUGIN_ERROR" = "PLUGIN_ERROR"): CodexPluginResult => ({
  ok: false,
  pluginPath,
  hooksPath,
  changed: false,
  dryRun,
  pluginContent,
  pluginDiff: "",
  hooksResult: { ...hooksDryRun, changed: false, dryRun },
  code,
  error,
 });

 if (existsSync(root)) {
  try {
   if (!statSync(root).isDirectory()) {
    return failPrecondition(`Invalid plugin root ${root}: expected a directory`);
   }
  } catch (e) {
   return failPrecondition(`Failed to inspect ${root}: ${e instanceof Error ? e.message : String(e)}`, "READ_ERROR");
  }
 }

 let pluginDirExisted = false;
 try {
  const lstDir = lstatSync(pluginDir);
  if (lstDir.isSymbolicLink()) {
   return failPrecondition(`Refusing symlinked Codex plugin directory: ${pluginDir}`, "SYMLINK_REFUSED");
  }
  if (!lstDir.isDirectory()) {
   return failPrecondition(`Failed to prepare ${pluginDir}: path exists and is not a directory`);
  }
  pluginDirExisted = true;
 } catch (e) {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
   return failPrecondition(`Failed to inspect ${pluginDir}: ${e instanceof Error ? e.message : String(e)}`, "READ_ERROR");
  }
 }

 let beforeBytes: Buffer | undefined;
 let beforeText = "";
 let fileMode = 0o600;
 try {
  const lst = lstatSync(pluginPath);
  if (lst.isSymbolicLink()) {
   return failPrecondition(`Refusing symlinked Codex plugin manifest: ${pluginPath}`, "SYMLINK_REFUSED");
  }
  if (!lst.isFile()) {
   return failPrecondition(`Failed to read ${pluginPath}: path is not a regular file`);
  }
  beforeBytes = readFileSync(pluginPath);
  beforeText = beforeBytes.toString("utf8");
  fileMode = lst.mode & 0o777;
 } catch (e) {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
   return failPrecondition(`Failed to read ${pluginPath}: ${e instanceof Error ? e.message : String(e)}`, "READ_ERROR");
  }
 }

 const pluginChanged = beforeText !== pluginContent;
 const pluginDiff = pluginChanged ? formatUnifiedDiff(beforeText, pluginContent, pluginPath) : "";
 const changed = pluginChanged || hooksDryRun.changed;

 if (dryRun) {
  return {
   ok: true,
   pluginPath,
   hooksPath,
   changed,
   dryRun: true,
   pluginContent,
   pluginDiff,
   hooksResult: hooksDryRun,
  };
 }

 // Write plugin.json first (when changed) so plugin write errors never leave hooks.json mutated.
 let pluginBackupPath: string | undefined;
 let wrotePlugin = false;
 if (pluginChanged) {
  try {
   mkdirSync(pluginDir, { recursive: true });
   pluginBackupPath =
    beforeBytes !== undefined ? writeRawBackup(pluginPath, beforeBytes, fileMode, opts.now) : undefined;
   atomicWriteBytes(pluginPath, Buffer.from(pluginContent, "utf8"), fileMode);
   wrotePlugin = true;
  } catch (e) {
   if (pluginBackupPath) {
    try {
     rmSync(pluginBackupPath, { force: true });
    } catch {
     // best-effort cleanup
    }
   }
   if (!pluginDirExisted) {
    try {
     rmdirSync(pluginDir);
    } catch {
     // best-effort cleanup
    }
   }
   return {
    ok: false,
    pluginPath,
    hooksPath,
    changed: false,
    dryRun: false,
    pluginContent,
    pluginDiff,
    hooksResult: { ...hooksDryRun, changed: false, dryRun: false },
    code: "WRITE_ERROR",
    error: `Failed to write ${pluginPath}: ${e instanceof Error ? e.message : String(e)}`,
   };
  }
 }

 const hooksResult = installCodexHooks({
  hooksPath,
  script: opts.script ?? opts.scriptPath,
  dryRun: false,
  now: opts.now,
  platform: opts.platform,
 });

 if (!hooksResult.ok) {
  if (wrotePlugin) {
   try {
    if (beforeBytes !== undefined) {
     atomicWriteBytes(pluginPath, beforeBytes, fileMode);
    } else {
     rmSync(pluginPath, { force: true });
    }
    if (pluginBackupPath) {
     rmSync(pluginBackupPath, { force: true });
    }
    if (!pluginDirExisted) {
     rmdirSync(pluginDir);
    }
   } catch {
    // best-effort rollback
   }
  }
  return {
   ok: false,
   pluginPath,
   hooksPath,
   changed: false,
   dryRun: false,
   pluginContent,
   pluginDiff,
   hooksResult,
   code: hooksResult.code,
   error: hooksResult.error,
  };
 }

 return {
  ok: true,
  pluginPath,
  hooksPath,
  changed,
  dryRun: false,
  ...(pluginBackupPath !== undefined ? { pluginBackupPath } : {}),
  pluginContent,
  pluginDiff,
  hooksResult,
 };
}
