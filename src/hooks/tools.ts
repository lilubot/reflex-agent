// Host-neutral tool normalization, signal field extraction, and verdict text formatting.
import { hostProfile } from "../core/hosts.ts";
import { outsideOf } from "../core/index.ts";
import type { KindProfile, Reflex, Verdict } from "../types.ts";

export interface ToolInputOptions {
 commandKeys?: readonly string[];
 pathKeys?: readonly string[];
 contentKeys?: readonly string[];
 dispatchToolNames?: readonly string[];
}

const DEFAULT_COMMAND_KEYS = ["command"] as const;
const DEFAULT_PATH_KEYS = ["file_path", "path", "notebook_path"] as const;
const DEFAULT_CONTENT_KEYS = ["content", "new_string", "new_source"] as const;
const DEFAULT_DISPATCH_TOOLS = ["Task", "Agent"] as const;

export const CODEX_TOOL_INPUT_OPTIONS: ToolInputOptions = {
 commandKeys: ["command", "cmd"],
 pathKeys: ["file_path", "path", "notebook_path"],
 contentKeys: ["content", "new_string", "new_source", "patch"],
};

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const obj = (v: unknown): Record<string, unknown> =>
 v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function firstStr(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
 let empty: string | undefined;
 for (const key of keys) {
  if (!Object.hasOwn(record, key)) continue;
  const val = str(record[key]);
  if (val === undefined) continue;
  if (val.length > 0) return val;
  empty ??= val;
 }
 return empty;
}

export function plainObject(v: unknown): Record<string, unknown> | undefined {
 return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export function normalizeToolName(host: string, name: string): string {
 const aliases = hostProfile(host).toolAliases;
 return aliases !== "unknown" && Object.hasOwn(aliases, name) ? aliases[name]! : name;
}

export function extractToolFields(
 host: string,
 name: string,
 input: unknown,
 opts?: ToolInputOptions,
): { tool: string; command?: string; path?: string; content?: string } {
 const i = obj(input);
 const commandKeys = opts?.commandKeys ?? DEFAULT_COMMAND_KEYS;
 const pathKeys = opts?.pathKeys ?? DEFAULT_PATH_KEYS;
 const contentKeys = opts?.contentKeys ?? DEFAULT_CONTENT_KEYS;
 const dispatchToolNames = opts?.dispatchToolNames ?? DEFAULT_DISPATCH_TOOLS;

 const command = firstStr(i, commandKeys);
 const path = firstStr(i, pathKeys);
 const content = firstStr(i, dispatchToolNames.includes(name) ? [...contentKeys, "prompt"] : contentKeys);

 return {
  tool: normalizeToolName(host, name),
  ...(command !== undefined ? { command } : {}),
  ...(path !== undefined ? { path } : {}),
  ...(content !== undefined ? { content } : {}),
 };
}

export function extractResultText(host: string, name: string, response: unknown): { text: string; flowText: string } {
 if (typeof response === "string") return { text: response, flowText: response };
 const r = obj(response);
 const normalized = normalizeToolName(host, name);
 if ((normalized === "bash" || name === "Bash") && (typeof r.stdout === "string" || typeof r.stderr === "string")) {
  const stdout = str(r.stdout) ?? "";
  const stderr = str(r.stderr) ?? "";
  return { text: [stdout, stderr].filter(Boolean).join("\n"), flowText: stdout };
 }
 // A write/edit response carries the written file and the previous one: rules and logs see only filePath/type.
 if (normalized === "write" || normalized === "edit") {
  const text = JSON.stringify({
   ...(r.filePath !== undefined ? { filePath: r.filePath } : {}),
   ...(r.type !== undefined ? { type: r.type } : {}),
  });
  return { text, flowText: text };
 }
 const direct = str(r.output) ?? str(r.content) ?? str(r.result) ?? str(r.stdout) ?? str(obj(r.file).content);
 if (direct !== undefined) return { text: direct, flowText: direct };
 if (Array.isArray(response)) {
  const parts = response.map((c) => str(obj(c).text)).filter((t): t is string => t !== undefined);
  if (parts.length > 0) return { text: parts.join("\n"), flowText: parts.join("\n") };
 }
 let json = "";
 try {
  json = response === undefined || response === null ? "" : JSON.stringify(response);
 } catch {
  json = "";
 }
 return { text: json, flowText: json };
}

export function collectToolTargets(
 fields: { path?: string },
 toolArgs: Record<string, unknown> | undefined,
): string[] {
 return [
  ...(fields.path ? [fields.path] : []),
  ...(Array.isArray(toolArgs?.paths) ? toolArgs.paths.filter((x): x is string => typeof x === "string") : []),
 ];
}

export function computeOutsideField(
 profile: KindProfile | undefined,
 cwd: string,
 userHome: string,
 tool: string,
 targets: readonly string[],
 command: string | undefined,
): string | undefined {
 if (!profile?.write) return undefined;
 return outsideOf(profile.write, cwd, userHome, { tool, targets, command });
}

export const attributedReason = (r: Reflex, body = r.body): string => `${body}\n— reflex ${r.scope}/${r.id}`;
export const injectText = (v: Verdict): string => v.inject.map((f) => f.reflex.body).join("\n\n");
export const joinText = (...parts: string[]): string => parts.filter(Boolean).join("\n\n");
