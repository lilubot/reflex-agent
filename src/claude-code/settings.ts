// Idempotent, backup-protected ~/.claude/settings.json merger and unmerger.
// Zero runtime dependencies: uses Node builtins and ../hooks/constants.ts only.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { HOOK_EVENTS, installedClaudeScript as installedScript, reflexHome, type HookEvent } from "../hooks/constants.ts";

export type SettingsErrorCode =
 | "MALFORMED_JSON"
 | "INVALID_ROOT"
 | "INVALID_HOOKS"
 | "SYMLINK_REFUSED"
 | "READ_ERROR"
 | "WRITE_ERROR";

export interface ClaudeHookCommand {
 type: "command";
 command: string;
 timeout?: number;
 [key: string]: unknown;
}

export interface ClaudeHookGroup {
 matcher?: string;
 hooks: ClaudeHookCommand[];
 [key: string]: unknown;
}

export interface ClaudeSettingsOptions {
 /** Override exact path to settings.json (takes precedence over configDir/env). */
 settingsPath?: string;
 /** Override .claude directory (defaults to CLAUDE_CONFIG_DIR or ~/.claude). */
 configDir?: string;
 /** Path to reflex-cc.js bundle (defaults to installedScript(reflexHome())). */
 scriptPath?: string;
 /** Preview diff without creating directories, backups, or writing settings.json. */
 dryRun?: boolean;
 /** Clock injection for deterministic backup filenames in tests. */
 now?: () => Date;
}

export interface ClaudeSettingsResult {
 ok: boolean;
 path: string;
 changed: boolean;
 dryRun: boolean;
 eventsAffected: string[];
 backupPath?: string;
 diff: string;
 code?: SettingsErrorCode;
 error?: string;
}

export type ParsedClaudeSettings =
 | {
   ok: true;
   doc: Record<string, unknown>;
   hasBom: boolean;
   eol: "\n" | "\r\n";
   indent: string | number;
   trailingNewline: boolean;
  }
 | {
   ok: false;
   code: SettingsErrorCode;
   error: string;
  };

export interface HooksTransformResult {
 doc: Record<string, unknown>;
 changed: boolean;
 eventsAffected: string[];
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
 typeof v === "object" && v !== null && !Array.isArray(v);

/** Resolve Claude Code configuration directory, honoring CLAUDE_CONFIG_DIR. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
 const override = env.CLAUDE_CONFIG_DIR?.trim();
 return override ? resolve(override) : join(homedir(), ".claude");
}

/** Resolve the settings.json file path under the Claude configuration directory. */
export function claudeSettingsPath(configDir?: string): string {
 return join(configDir ?? claudeConfigDir(), "settings.json");
}

/** Build the command string for a Reflex hook entry (matches cli.ts settingsSnippet). */
export function reflexHookCommand(scriptPath: string, event: HookEvent): string {
 return `node '${scriptPath.replaceAll("'", "'\\''")}' hook ${event}`;
}

/** Build the full Reflex hooks map across all handled Claude Code hook events. */
export function buildReflexHooks(scriptPath: string): Record<HookEvent, ClaudeHookGroup[]> {
 const hooks = {} as Record<HookEvent, ClaudeHookGroup[]>;
 for (const event of HOOK_EVENTS) {
  hooks[event] = [{ hooks: [{ type: "command", command: reflexHookCommand(scriptPath, event), timeout: 10 }] }];
 }
 return hooks;
}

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

function isReflexTarget(token: string): boolean {
 const base = commandBasename(token);
 return base === "reflex-cc" || base === "reflex-cc.js";
}

function hasHookSubcommand(tokens: string[], startIdx: number): boolean {
 if (startIdx >= tokens.length || tokens[startIdx] !== "hook") return false;
 if (tokens.length === startIdx + 1) return true;
 return tokens.length === startIdx + 2 && /^[A-Za-z]+$/.test(tokens[startIdx + 1]!);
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
    // PowerShell call operator `& <cmd>` at start of a command segment.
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

function isReflexSegment(tokens: string[], depth: number): boolean {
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
 if (isReflexTarget(exe)) {
  return hasHookSubcommand(tokens, idx + 1);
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
  return j < tokens.length && isReflexTarget(tokens[j]!) && hasHookSubcommand(tokens, j + 1);
 }

 if (depth < 3) {
  if (POSIX_SHELLS.has(exeLower)) {
   let j = idx + 1;
   while (j < tokens.length) {
    const arg = tokens[j]!;
    if (/^-[a-zA-Z]*c$/.test(arg)) {
     return j + 1 < tokens.length && isReflexCommandDepth(tokens[j + 1]!, depth + 1);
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
    if (tokens.length === j + 2) return isReflexCommandDepth(tokens[j + 1]!, depth + 1);
    return isReflexSegment(tokens.slice(j + 1), depth + 1);
   }
   return false;
  }
  if (PWSH_SHELLS.has(exeLower)) {
   let j = idx + 1;
   while (j < tokens.length) {
    const lower = tokens[j]!.toLowerCase();
    if (lower === "-c" || lower === "-command") {
     if (j + 1 >= tokens.length) return false;
     if (tokens.length === j + 2) return isReflexCommandDepth(tokens[j + 1]!, depth + 1);
     return isReflexSegment(tokens.slice(j + 1), depth + 1);
    }
    if (lower === "-file" || lower === "-f") return false;
    if (lower === "-executionpolicy" || lower === "-ep" || lower === "-windowstyle" || lower === "-w" || lower === "-inputformat" || lower === "-outputformat") {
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

function isReflexCommandDepth(command: string, depth: number): boolean {
 const trimmed = command.trim();
 if (!trimmed) return false;
 const segments = tokenizeCommandSegments(trimmed);
 if (!segments) return false;
 return segments.some((seg) => isReflexSegment(seg, depth));
}

/**
 * Identify whether a hook command belongs to Reflex.
 * Matches exclusively by command invoking `reflex-cc` / `reflex-cc.js` with `hook`,
 * never by structural absence of `matcher`.
 */
export function isReflexHookCommand(command: unknown): boolean {
 if (typeof command !== "string") return false;
 return isReflexCommandDepth(command, 0);
}

/** Parse and validate settings.json text while capturing formatting metadata. */
export function parseClaudeSettings(raw: string, pathForError = "settings.json"): ParsedClaudeSettings {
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
  return {
   ok: false,
   code: "MALFORMED_JSON",
   error: `Malformed JSON in ${pathForError}: ${e instanceof Error ? e.message : String(e)}`,
  };
 }

 if (!isPlainObject(parsed)) {
  return {
   ok: false,
   code: "INVALID_ROOT",
   error: `Invalid root in ${pathForError}: expected a JSON object`,
  };
 }

 if ("hooks" in parsed && parsed.hooks !== undefined) {
  if (!isPlainObject(parsed.hooks)) {
   return {
    ok: false,
    code: "INVALID_HOOKS",
    error: `Invalid "hooks" in ${pathForError}: expected an object`,
   };
  }
  for (const [event, groups] of Object.entries(parsed.hooks)) {
   if (!Array.isArray(groups)) {
    return {
     ok: false,
     code: "INVALID_HOOKS",
     error: `Invalid "hooks.${event}" in ${pathForError}: expected an array`,
    };
   }
   for (const group of groups) {
    if (!isPlainObject(group)) {
     return {
      ok: false,
      code: "INVALID_HOOKS",
      error: `Invalid group in "hooks.${event}" in ${pathForError}: expected an object`,
     };
    }
    if ("hooks" in group && group.hooks !== undefined) {
     if (!Array.isArray(group.hooks)) {
      return {
       ok: false,
       code: "INVALID_HOOKS",
       error: `Invalid inner "hooks" array in "hooks.${event}" in ${pathForError}: expected an array`,
      };
     }
     for (const item of group.hooks) {
      if (!isPlainObject(item)) {
       return {
        ok: false,
        code: "INVALID_HOOKS",
        error: `Invalid hook entry in "hooks.${event}" in ${pathForError}: expected an object`,
       };
      }
     }
    }
   }
  }
 }

 return { ok: true, doc: parsed, hasBom, eol, indent, trailingNewline };
}

/**
 * Pure, idempotent merge of Reflex hooks into a parsed Claude settings document.
 * Preserves all existing top-level keys, non-Reflex events, user matcher groups,
 * and matcher-less user hooks.
 */
export function mergeClaudeHooks(doc: Record<string, unknown>, scriptPath: string): HooksTransformResult {
 const nextDoc = structuredClone(doc);
 if (!isPlainObject(nextDoc.hooks)) {
  nextDoc.hooks = {};
 }
 const hooksObj = nextDoc.hooks as Record<string, unknown>;
 let changed = false;
 const eventsAffected: string[] = [];

 for (const event of HOOK_EVENTS) {
  const expectedCmd = reflexHookCommand(scriptPath, event);
  const expectedEntry: ClaudeHookCommand = { type: "command", command: expectedCmd, timeout: 10 };
  const expectedGroup: ClaudeHookGroup = { hooks: [expectedEntry] };

  const existing = hooksObj[event] as ClaudeHookGroup[] | undefined;
  if (!existing || existing.length === 0) {
   hooksObj[event] = [expectedGroup];
   changed = true;
   eventsAffected.push(event);
   continue;
  }

  let keptReflexGroupIndex = -1;
  let eventChanged = false;
  const nextGroups: ClaudeHookGroup[] = [];

  for (const group of existing) {
   const inner = Array.isArray(group.hooks) ? group.hooks : undefined;
   if (!inner) {
    nextGroups.push(group);
    continue;
   }

   const hasReflex = inner.some((h) => isPlainObject(h) && isReflexHookCommand(h.command));
   if (!hasReflex) {
    nextGroups.push(group);
    continue;
   }

   const isMatcherless = !group.matcher;
   const allReflex = inner.length >= 1 && inner.every((h) => isPlainObject(h) && isReflexHookCommand(h.command));

   if (isMatcherless && allReflex) {
    if (keptReflexGroupIndex === -1) {
     keptReflexGroupIndex = nextGroups.length;
     const first = inner[0]!;
     const matchesExact =
      inner.length === 1 &&
      group.matcher === undefined &&
      first.type === "command" &&
      first.command === expectedCmd &&
      first.timeout === 10;
     if (matchesExact) {
      nextGroups.push(group);
     } else {
      const normalized: ClaudeHookGroup = { ...group, hooks: [expectedEntry] };
      if ("matcher" in normalized && !normalized.matcher) delete normalized.matcher;
      nextGroups.push(normalized);
      eventChanged = true;
     }
    } else {
     // Drop duplicate standalone Reflex group
     eventChanged = true;
    }
   } else {
    // Mixed group (contains user hooks) or group with a non-empty matcher:
    // remove Reflex entries from this group, keep user entries intact,
    // and ensure a standalone matcher-less Reflex group exists.
    const remaining = inner.filter((h) => !(isPlainObject(h) && isReflexHookCommand(h.command)));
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

/**
 * Pure removal of Reflex hook entries from a parsed Claude settings document.
 * Drops empty groups, events, and `hooks` object ONLY when Reflex hooks were removed from them.
 */
export function unmergeClaudeHooks(doc: Record<string, unknown>): HooksTransformResult {
 const nextDoc = structuredClone(doc);
 if (!isPlainObject(nextDoc.hooks)) {
  return { doc: nextDoc, changed: false, eventsAffected: [] };
 }
 const hooksObj = nextDoc.hooks as Record<string, unknown>;
 let changed = false;
 const eventsAffected: string[] = [];

 for (const [event, rawGroups] of Object.entries(hooksObj)) {
  if (!Array.isArray(rawGroups)) continue;
  let eventModified = false;
  const nextGroups: ClaudeHookGroup[] = [];

  for (const group of rawGroups) {
   if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
    nextGroups.push(group as ClaudeHookGroup);
    continue;
   }
   const remaining = group.hooks.filter((h) => !(isPlainObject(h) && isReflexHookCommand(h.command)));
   if (remaining.length === group.hooks.length) {
    nextGroups.push(group as ClaudeHookGroup);
   } else {
    eventModified = true;
    if (remaining.length > 0) {
     nextGroups.push({ ...(group as ClaudeHookGroup), hooks: remaining });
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

 if (changed && Object.keys(hooksObj).length === 0) {
  delete nextDoc.hooks;
 }

 return { doc: nextDoc, changed, eventsAffected };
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
  // Bounded prefix/suffix fallback to avoid quadratic blowup on huge files.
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

function serializeSettings(
 doc: Record<string, unknown>,
 fmt: { hasBom: boolean; eol: "\n" | "\r\n"; indent: string | number; trailingNewline: boolean },
): string {
 let json = JSON.stringify(doc, null, fmt.indent);
 if (fmt.eol === "\r\n") json = json.replace(/\n/g, "\r\n");
 if (fmt.trailingNewline) json += fmt.eol;
 if (fmt.hasBom) json = `\uFEFF${json}`;
 return json;
}

function writeRawBackup(settingsPath: string, rawBytes: Buffer, mode: number, now: () => Date): string {
 const safeTs = now().toISOString().replace(/[:.]/g, "-");
 const base = `${settingsPath}.bak-${safeTs}`;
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

function resolveTarget(opts?: ClaudeSettingsOptions): { settingsPath: string; scriptPath: string; dryRun: boolean; now: () => Date } {
 const settingsPath = opts?.settingsPath ? resolve(opts.settingsPath) : claudeSettingsPath(opts?.configDir);
 const scriptPath = resolve(opts?.scriptPath ?? installedScript(reflexHome()));
 const dryRun = opts?.dryRun === true;
 const now = opts?.now ?? (() => new Date());
 return { settingsPath, scriptPath, dryRun, now };
}

function checkNotSymlink(filePath: string, dryRun: boolean): ClaudeSettingsResult | undefined {
 try {
  const dirSt = lstatSync(dirname(filePath));
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
   return {
    ok: false,
    path: filePath,
    changed: false,
    dryRun,
    eventsAffected: [],
    diff: "",
    code: "SYMLINK_REFUSED",
    error: dirSt.isSymbolicLink()
     ? `Refusing symlinked Claude config directory: ${dirname(filePath)}`
     : `Expected directory at ${dirname(filePath)}`,
   };
  }
 } catch (e) {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
   return {
    ok: false,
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
    path: filePath,
    changed: false,
    dryRun,
    eventsAffected: [],
    diff: "",
    code: "SYMLINK_REFUSED",
    error: `Refusing symlinked Claude settings: ${filePath}`,
   };
  }
 } catch (e) {
  if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  return {
   ok: false,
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
 * Safely merge Reflex hooks into Claude Code's settings.json.
 * Refuses malformed JSON/structure or symlinks without touching disk, supports dry-run diff previews,
 * and writes a Windows-safe raw-byte backup whenever an existing file is mutated.
 */
export function installClaudeSettings(opts?: ClaudeSettingsOptions): ClaudeSettingsResult {
 const { settingsPath, scriptPath, dryRun, now } = resolveTarget(opts);
 const symlinkFail = checkNotSymlink(settingsPath, dryRun);
 if (symlinkFail) return symlinkFail;
 const exists = existsSync(settingsPath);

 let beforeBytes: Buffer | undefined;
 let beforeText = "";
 let fileMode = 0o600;
 let fmt: { hasBom: boolean; eol: "\n" | "\r\n"; indent: string | number; trailingNewline: boolean } = {
  hasBom: false,
  eol: "\n",
  indent: 2,
  trailingNewline: true,
 };
 let doc: Record<string, unknown> = {};

 if (exists) {
  try {
   beforeBytes = readFileSync(settingsPath);
   fileMode = statSync(settingsPath).mode & 0o777;
  } catch (e) {
   return {
    ok: false,
    path: settingsPath,
    changed: false,
    dryRun,
    eventsAffected: [],
    diff: "",
    code: "READ_ERROR",
    error: `Failed to read ${settingsPath}: ${e instanceof Error ? e.message : String(e)}`,
   };
  }
  beforeText = beforeBytes.toString("utf8");
  const parsed = parseClaudeSettings(beforeText, settingsPath);
  if (!parsed.ok) {
   return {
    ok: false,
    path: settingsPath,
    changed: false,
    dryRun,
    eventsAffected: [],
    diff: "",
    code: parsed.code,
    error: parsed.error,
   };
  }
  doc = parsed.doc;
  fmt = {
   hasBom: parsed.hasBom,
   eol: parsed.eol,
   indent: parsed.indent,
   trailingNewline: parsed.trailingNewline,
  };
 }

 const merged = mergeClaudeHooks(doc, scriptPath);
 if (!merged.changed) {
  return { ok: true, path: settingsPath, changed: false, dryRun, eventsAffected: [], diff: "" };
 }

 const afterText = serializeSettings(merged.doc, fmt);
 const diffBefore = fmt.hasBom && beforeText.startsWith("\uFEFF") ? beforeText.slice(1) : beforeText;
 const diffAfter = fmt.hasBom && afterText.startsWith("\uFEFF") ? afterText.slice(1) : afterText;
 const diff = formatUnifiedDiff(diffBefore, diffAfter, settingsPath);

 if (dryRun) {
  return {
   ok: true,
   path: settingsPath,
   changed: true,
   dryRun: true,
   eventsAffected: merged.eventsAffected,
   diff,
  };
 }

 try {
  mkdirSync(dirname(settingsPath), { recursive: true });
  const backupPath = beforeBytes !== undefined ? writeRawBackup(settingsPath, beforeBytes, fileMode, now) : undefined;
  atomicWriteBytes(settingsPath, Buffer.from(afterText, "utf8"), fileMode);
  return {
   ok: true,
   path: settingsPath,
   changed: true,
   dryRun: false,
   eventsAffected: merged.eventsAffected,
   ...(backupPath !== undefined ? { backupPath } : {}),
   diff,
  };
 } catch (e) {
  return {
   ok: false,
   path: settingsPath,
   changed: false,
   dryRun: false,
   eventsAffected: [],
   diff: "",
   code: "WRITE_ERROR",
   error: `Failed to write ${settingsPath}: ${e instanceof Error ? e.message : String(e)}`,
  };
 }
}

/**
 * Safely remove Reflex hooks from Claude Code's settings.json.
 * Refuses malformed JSON/structure without touching disk, supports dry-run diff previews,
 * and writes a Windows-safe raw-byte backup whenever an existing file is mutated.
 */
export function uninstallClaudeSettings(opts?: ClaudeSettingsOptions): ClaudeSettingsResult {
 const { settingsPath, dryRun, now } = resolveTarget(opts);
 const symlinkFail = checkNotSymlink(settingsPath, dryRun);
 if (symlinkFail) return symlinkFail;
 if (!existsSync(settingsPath)) {
  return { ok: true, path: settingsPath, changed: false, dryRun, eventsAffected: [], diff: "" };
 }

 let beforeBytes: Buffer;
 let fileMode = 0o600;
 try {
  beforeBytes = readFileSync(settingsPath);
  fileMode = statSync(settingsPath).mode & 0o777;
 } catch (e) {
  return {
   ok: false,
   path: settingsPath,
   changed: false,
   dryRun,
   eventsAffected: [],
   diff: "",
   code: "READ_ERROR",
   error: `Failed to read ${settingsPath}: ${e instanceof Error ? e.message : String(e)}`,
  };
 }

 const beforeText = beforeBytes.toString("utf8");
 const parsed = parseClaudeSettings(beforeText, settingsPath);
 if (!parsed.ok) {
  return {
   ok: false,
   path: settingsPath,
   changed: false,
   dryRun,
   eventsAffected: [],
   diff: "",
   code: parsed.code,
   error: parsed.error,
  };
 }

 const unmerged = unmergeClaudeHooks(parsed.doc);
 if (!unmerged.changed) {
  return { ok: true, path: settingsPath, changed: false, dryRun, eventsAffected: [], diff: "" };
 }

 const fmt = {
  hasBom: parsed.hasBom,
  eol: parsed.eol,
  indent: parsed.indent,
  trailingNewline: parsed.trailingNewline,
 };
 const afterText = serializeSettings(unmerged.doc, fmt);
 const diffBefore = fmt.hasBom && beforeText.startsWith("\uFEFF") ? beforeText.slice(1) : beforeText;
 const diffAfter = fmt.hasBom && afterText.startsWith("\uFEFF") ? afterText.slice(1) : afterText;
 const diff = formatUnifiedDiff(diffBefore, diffAfter, settingsPath);

 if (dryRun) {
  return {
   ok: true,
   path: settingsPath,
   changed: true,
   dryRun: true,
   eventsAffected: unmerged.eventsAffected,
   diff,
  };
 }

 try {
  const backupPath = writeRawBackup(settingsPath, beforeBytes, fileMode, now);
  atomicWriteBytes(settingsPath, Buffer.from(afterText, "utf8"), fileMode);
  return {
   ok: true,
   path: settingsPath,
   changed: true,
   dryRun: false,
   eventsAffected: unmerged.eventsAffected,
   backupPath,
   diff,
  };
 } catch (e) {
  return {
   ok: false,
   path: settingsPath,
   changed: false,
   dryRun: false,
   eventsAffected: [],
   diff: "",
   code: "WRITE_ERROR",
   error: `Failed to write ${settingsPath}: ${e instanceof Error ? e.message : String(e)}`,
  };
 }
}
