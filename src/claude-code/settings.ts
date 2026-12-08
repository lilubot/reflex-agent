// Idempotent, backup-protected ~/.claude/settings.json merger and unmerger.
// Zero runtime dependencies: uses Node builtins, ../hooks/constants.ts, and ../hooks/config-fs.ts only.
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  atomicWriteBytes,
  checkNotSymlink as checkNotSymlinkFs,
  DEFAULT_TEXT_FORMAT,
  detectTextFormat,
  formatUnifiedDiff,
  serializeJsonWithFormat,
  writeRawBackup,
  type ConfigFsErrorCode,
  type TextFormat,
} from "../hooks/config-fs.ts";
import {
  HOOK_EVENTS,
  installedClaudeScript as installedScript,
  reflexHome,
  resolveOsHome,
  SUBAGENT_HOOK_EVENTS,
  type ClaudeHookEvent,
} from "../hooks/constants.ts";

export { formatUnifiedDiff };

export type SettingsErrorCode = ConfigFsErrorCode | "INVALID_HOOKS";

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
 /** Path to reflex-cc.js bundle (defaults to installedScript(reflexHome(env))). */
 scriptPath?: string;
 /** Preview diff without creating directories, backups, or writing settings.json. */
 dryRun?: boolean;
 /** Environment override for resolving CLAUDE_CONFIG_DIR, REFLEX_HOME, and HOME/USERPROFILE. */
 env?: NodeJS.ProcessEnv;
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

/** Resolve Claude Code configuration directory, honoring CLAUDE_CONFIG_DIR and HOME/USERPROFILE. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
 const override = env.CLAUDE_CONFIG_DIR?.trim();
 return override ? resolve(override) : join(resolveOsHome(env), ".claude");
}

/** Resolve the settings.json file path under the Claude configuration directory. */
export function claudeSettingsPath(configDir?: string, env: NodeJS.ProcessEnv = process.env): string {
 return join(configDir ?? claudeConfigDir(env), "settings.json");
}

/** Build the command string for a Reflex hook entry (matches cli.ts settingsSnippet). */
export function reflexHookCommand(
 scriptPath: string,
 event: ClaudeHookEvent,
 opts: { homeFlag?: string; kindFlag?: string; providerFlags?: readonly string[] } = {},
): string {
 const quote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;
 const parts = ["node", quote(scriptPath)];
 if (opts.homeFlag) parts.push("--home", quote(opts.homeFlag));
 if (opts.kindFlag) parts.push("--kind", quote(opts.kindFlag));
 if (opts.providerFlags) {
  for (const p of opts.providerFlags) {
   if (p) parts.push("--provider", quote(p));
  }
 }
 parts.push("hook", event);
 return parts.join(" ");
}

/** Build the full Reflex hooks map across handled Claude Code hook events. */
export function buildReflexHooks(
 scriptPath: string,
 opts: { homeFlag?: string; kindFlag?: string; includeSubagentHooks?: boolean } = {},
): Record<string, ClaudeHookGroup[]> {
 const hooks: Record<string, ClaudeHookGroup[]> = {};
 const events: readonly ClaudeHookEvent[] = opts.includeSubagentHooks
  ? [...HOOK_EVENTS, ...SUBAGENT_HOOK_EVENTS]
  : HOOK_EVENTS;
 for (const event of events) {
  hooks[event] = [{ hooks: [{ type: "command", command: reflexHookCommand(scriptPath, event, opts), timeout: 10 }] }];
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

const REFLEX_VALUE_FLAGS = new Set(["--home", "--kind", "--provider"]);

interface ReflexHookFlags {
 homeFlag?: string;
 kindFlag?: string;
 providerFlags: string[];
}

function hasExplicitReflexFlags(flags: ReflexHookFlags | null): flags is ReflexHookFlags {
 return flags !== null && (flags.homeFlag !== undefined || flags.kindFlag !== undefined || flags.providerFlags.length > 0);
}

function parseHookSubcommand(tokens: string[], startIdx: number): ReflexHookFlags | null {
 let i = startIdx;
 let homeFlag: string | undefined;
 let kindFlag: string | undefined;
 const providerFlags: string[] = [];
 while (i < tokens.length) {
  const tok = tokens[i]!;
  if (REFLEX_VALUE_FLAGS.has(tok)) {
   if (i + 1 >= tokens.length) return null;
   const val = tokens[i + 1]!;
   if (tok === "--home" && val) homeFlag = val;
   else if (tok === "--kind" && val) kindFlag = val;
   else if (tok === "--provider" && val) providerFlags.push(val);
   i += 2;
   continue;
  }
  if (tok.startsWith("--home=") || tok.startsWith("--kind=") || tok.startsWith("--provider=")) {
   const eq = tok.indexOf("=");
   const flag = tok.slice(0, eq);
   const val = tok.slice(eq + 1);
   if (flag === "--home" && val) homeFlag = val;
   else if (flag === "--kind" && val) kindFlag = val;
   else if (flag === "--provider" && val) providerFlags.push(val);
   i += 1;
   continue;
  }
  break;
 }
 if (i >= tokens.length || tokens[i] !== "hook") return null;
 const result: ReflexHookFlags = {
  ...(homeFlag !== undefined ? { homeFlag } : {}),
  ...(kindFlag !== undefined ? { kindFlag } : {}),
  providerFlags,
 };
 if (tokens.length === i + 1) return result;
 return tokens.length === i + 2 && /^[A-Za-z]+$/.test(tokens[i + 1]!) ? result : null;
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

function matchReflexSegment(tokens: string[], depth: number): ReflexHookFlags | null {
 let idx = 0;
 while (idx < tokens.length) {
  const tok = tokens[idx]!;
  if (tok === "&" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
   idx++;
   continue;
  }
  break;
 }
 if (idx >= tokens.length) return null;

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
 if (idx >= tokens.length) return null;

 const exe = tokens[idx]!;
 if (isReflexTarget(exe)) {
  return parseHookSubcommand(tokens, idx + 1);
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
   if (isNodeEvalFlag(arg)) return null;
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
  return j < tokens.length && isReflexTarget(tokens[j]!) ? parseHookSubcommand(tokens, j + 1) : null;
 }

 if (depth < 3) {
  if (POSIX_SHELLS.has(exeLower)) {
   let j = idx + 1;
   while (j < tokens.length) {
    const arg = tokens[j]!;
    if (/^-[a-zA-Z]*c$/.test(arg)) {
     return j + 1 < tokens.length ? matchReflexCommandDepth(tokens[j + 1]!, depth + 1) : null;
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
   return null;
  }
  if (CMD_SHELLS.has(exeLower)) {
   let j = idx + 1;
   while (j < tokens.length && /^\/(?:d|q|s|a|u|e:(?:on|off)|f:(?:on|off)|v:(?:on|off))$/i.test(tokens[j]!)) {
    j++;
   }
   const flag = tokens[j]?.toLowerCase();
   if ((flag === "/c" || flag === "/k") && j + 1 < tokens.length) {
    if (tokens.length === j + 2) return matchReflexCommandDepth(tokens[j + 1]!, depth + 1);
    return matchReflexSegment(tokens.slice(j + 1), depth + 1);
   }
   return null;
  }
  if (PWSH_SHELLS.has(exeLower)) {
   let j = idx + 1;
   while (j < tokens.length) {
    const lower = tokens[j]!.toLowerCase();
    if (lower === "-c" || lower === "-command") {
     if (j + 1 >= tokens.length) return null;
     if (tokens.length === j + 2) return matchReflexCommandDepth(tokens[j + 1]!, depth + 1);
     return matchReflexSegment(tokens.slice(j + 1), depth + 1);
    }
    if (lower === "-file" || lower === "-f") return null;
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
   return null;
  }
 }

 return null;
}

function matchReflexCommandDepth(command: string, depth: number): ReflexHookFlags | null {
 const trimmed = command.trim();
 if (!trimmed) return null;
 const segments = tokenizeCommandSegments(trimmed);
 if (!segments) return null;
 for (const seg of segments) {
  const matched = matchReflexSegment(seg, depth);
  if (matched !== null) return matched;
 }
 return null;
}

/**
 * Identify whether a hook command belongs to Reflex.
 * Matches exclusively by command invoking `reflex-cc` / `reflex-cc.js` with `hook`,
 * never by structural absence of `matcher`.
 */
export function isReflexHookCommand(command: unknown): boolean {
 if (typeof command !== "string") return false;
 return matchReflexCommandDepth(command, 0) !== null;
}

/** Parse and validate settings.json text while capturing formatting metadata. */
export function parseClaudeSettings(raw: string, pathForError = "settings.json"): ParsedClaudeSettings {
 const { body, fmt } = detectTextFormat(raw);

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

 return { ok: true, doc: parsed, ...fmt };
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

  let preservedFlags: ReflexHookFlags | undefined;
  for (const group of existing) {
   if (!Array.isArray(group.hooks)) continue;
   for (const h of group.hooks) {
    if (!isPlainObject(h) || typeof h.command !== "string") continue;
    const flags = matchReflexCommandDepth(h.command, 0);
    if (hasExplicitReflexFlags(flags)) {
     preservedFlags = flags;
     break;
    }
   }
   if (preservedFlags) break;
  }

  const targetCmd = preservedFlags ? reflexHookCommand(scriptPath, event, preservedFlags) : expectedCmd;
  const targetEntry: ClaudeHookCommand = { type: "command", command: targetCmd, timeout: 10 };
  const targetGroup: ClaudeHookGroup = { hooks: [targetEntry] };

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
      first.command === targetCmd &&
      first.timeout === 10;
     if (matchesExact) {
      nextGroups.push(group);
     } else {
      const normalized: ClaudeHookGroup = { ...group, hooks: [targetEntry] };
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
   nextGroups.push(targetGroup);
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

function resolveTarget(opts?: ClaudeSettingsOptions): { settingsPath: string; scriptPath: string; dryRun: boolean; now: () => Date } {
 const env = opts?.env ?? process.env;
 const settingsPath = opts?.settingsPath ? resolve(opts.settingsPath) : claudeSettingsPath(opts?.configDir, env);
 const scriptPath = resolve(opts?.scriptPath ?? installedScript(reflexHome(env)));
 const dryRun = opts?.dryRun === true;
 const now = opts?.now ?? (() => new Date());
 return { settingsPath, scriptPath, dryRun, now };
}

function checkNotSymlink(filePath: string, dryRun: boolean): ClaudeSettingsResult | undefined {
 const err = checkNotSymlinkFs(filePath);
 if (!err) return undefined;
 return {
  ok: false,
  path: filePath,
  changed: false,
  dryRun,
  eventsAffected: [],
  diff: "",
  code: err.code,
  error: err.error,
 };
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
 let fmt: TextFormat = DEFAULT_TEXT_FORMAT;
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

 const afterText = serializeJsonWithFormat(merged.doc, fmt);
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

 const fmt: TextFormat = {
  hasBom: parsed.hasBom,
  eol: parsed.eol,
  indent: parsed.indent,
  trailingNewline: parsed.trailingNewline,
 };
 const afterText = serializeJsonWithFormat(unmerged.doc, fmt);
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
