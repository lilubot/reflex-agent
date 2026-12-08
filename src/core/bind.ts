// Subagent write binding (#258, SPEC §12.1): one `reflex-bind:` line in a child's dispatch
// text declares its write roots. Pure text and path math only — no I/O, never throws.

import path from "node:path";
import type { FlowBindingRef, SubagentBinding, WriteBinding } from "../types.ts";
import { VALID_ROLE_ID } from "./parse.ts";

type PlatformPath = typeof path;

const KEY = "reflex-bind:";
const CTRL = /[\u0000-\u001f\u007f]/;
const DRIVE = /^[a-zA-Z]:/;
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const BARE_DRIVE = /^[a-zA-Z]:$/;
const FLOW_REF = /^(project|user|pack)\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
const INVALID_SUBAGENT: SubagentBinding = { write: { roots: [] }, flows: [], invalid: true };

/** `~`, `~/…` or `~\…` expands under `home`; every other value passes through. */
const expandHome = (t: string, home: string, p: PlatformPath): string =>
 t === "~" || t.startsWith("~/") || t.startsWith("~\\") ? p.join(home, t.slice(1)) : t;

/** `$ROOT`, `$ROOT/…` or `$ROOT\…` expands under `projectRoot` without escaping it; undefined on invalid escape or missing root. */
const expandProjectRoot = (t: string, projectRoot: string | undefined, p: PlatformPath): string | undefined => {
 if (t !== "$ROOT" && !t.startsWith("$ROOT/") && !t.startsWith("$ROOT\\")) return t;
 if (!projectRoot || !isRootPath(projectRoot, p)) return undefined;
 const base = p.resolve(projectRoot);
 const tail = t === "$ROOT" ? "" : t.slice("$ROOT/".length);
 const target = tail === "" ? base : p.resolve(base, tail);
 const rel = p.relative(base, target);
 if (rel === ".." || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel)) return undefined;
 return target;
};

/** Win32 absolute paths must name a drive or a complete UNC share, not just the current drive. */
const isRootPath = (t: string, p: PlatformPath): boolean => {
 if (!p.isAbsolute(t)) return false;
 if (p.sep !== "\\") return true;
 const { root } = p.parse(t);
 return DRIVE.test(root) || root.startsWith("\\\\") || root.startsWith("//");
};

/** Forward-slashed, one trailing `/` stripped unless that leaves `""` or `c:`; lowercase iff win32. */
const norm = (resolved: string, p: PlatformPath): string => {
 let n = resolved;
 if (p.sep === "\\") n = n.replace(/\\/g, "/"); // a POSIX backslash is a name character
 if (n.endsWith("/") && n.length > 1 && !BARE_DRIVE.test(n.slice(0, -1))) n = n.slice(0, -1);
 return p.sep === "\\" ? n.toLowerCase() : n;
};

/** Validate and normalize 1–8 write root candidates (shared by `reflex-bind:` and `profiles.json`). */
export function validateWriteRoots(parts: readonly string[], home: string, p: PlatformPath = path, projectRoot?: string): string[] | undefined {
 if (parts.length === 0 || parts.length > 8) return undefined;
 const roots: string[] = [];
 for (const part of parts) {
  const candidate = part.trim();
  if (candidate === "" || candidate.length > 1024 || CTRL.test(candidate)) return undefined;
  const rootExpanded = expandProjectRoot(candidate, projectRoot, p);
  if (rootExpanded === undefined) return undefined;
  const expanded = expandHome(rootExpanded, home, p);
  if (!isRootPath(expanded, p)) return undefined;
  const resolved = p.resolve(expanded);
  // Reject whole filesystems and Win32 device namespaces (not ordinary drive/UNC paths).
  if (resolved === p.parse(resolved).root || (p.sep === "\\" && /^\\\\[?.]\\/.test(resolved))) return undefined;
  const n = norm(resolved, p);
  if (!roots.includes(n)) roots.push(n);
 }
 return roots;
}

/**
 * Parse a child's `reflex-bind:` line into write roots, inherited flows, and/or role `kind` (SPEC §12.1):
 * undefined = no bind line (unbound), `invalid: true` = fail-closed (`write: []`, `flows: []`).
 */
export function parseSubagentBinding(text: string, home: string, p: PlatformPath = path): SubagentBinding | undefined {
 let sawLine = false;
 try {
  const values: string[] = [];
  for (const raw of String(text).split("\n")) {
   const line = (raw.endsWith("\r") ? raw.slice(0, -1) : raw).replace(/^[ \t]*/, "");
   if (line.slice(0, KEY.length).toLowerCase() === KEY) { sawLine = true; values.push(line.slice(KEY.length).trim()); }
  }
  if (values.length === 0) return undefined;
  if (values.length > 1) return INVALID_SUBAGENT; // a parent that binds twice fails closed
  const value = values[0]!;
  if (value === "") return INVALID_SUBAGENT;
  const segments = value.split(";");
  let sawWrite = false;
  let sawFlow = false;
  let sawKind = false;
  let write: WriteBinding | undefined;
  let kind: string | undefined;
  const flows: FlowBindingRef[] = [];
  const seenFlows = new Set<string>();
  for (const rawSeg of segments) {
   const seg = rawSeg.trim();
   if (seg === "") return INVALID_SUBAGENT;
   if (seg === "write=none") {
    if (sawWrite) return INVALID_SUBAGENT;
    sawWrite = true;
    write = { roots: [] };
   } else if (seg.startsWith("write=")) {
    if (sawWrite) return INVALID_SUBAGENT;
    sawWrite = true;
    const roots = validateWriteRoots(seg.slice("write=".length).split(","), home, p);
    if (!roots) return INVALID_SUBAGENT;
    write = { roots };
   } else if (seg.startsWith("flow=")) {
    if (sawFlow) return INVALID_SUBAGENT;
    sawFlow = true;
    const parts = seg.slice("flow=".length).split(",");
    if (parts.length > 8) return INVALID_SUBAGENT;
    for (const part of parts) {
     const candidate = part.trim();
     if (candidate === "" || candidate.length > 256 || CTRL.test(candidate)) return INVALID_SUBAGENT;
     const m = FLOW_REF.exec(candidate);
     if (!m) return INVALID_SUBAGENT;
     const scope = m[1] as FlowBindingRef["scope"];
     const id = m[2]!;
     const key = `${scope}/${id}`;
     if (!seenFlows.has(key)) {
      seenFlows.add(key);
      flows.push({ scope, id });
     }
    }
   } else if (seg.startsWith("kind=")) {
    if (sawKind) return INVALID_SUBAGENT;
    sawKind = true;
    const candidate = seg.slice("kind=".length).trim();
    if (!VALID_ROLE_ID.test(candidate)) return INVALID_SUBAGENT;
    kind = candidate;
   } else {
    return INVALID_SUBAGENT;
   }
  }
  return { ...(write !== undefined ? { write } : {}), flows, ...(kind !== undefined ? { kind } : {}) };
 } catch {
  return sawLine ? INVALID_SUBAGENT : undefined; // a seen line never silently unbinds
 }
}

/** The write binding a dispatch text declares: undefined = unbound (`flow=` alone leaves writes unbound), `roots: []` = bound to no root. */
export function parseBinding(text: string, home: string, p: PlatformPath = path): WriteBinding | undefined {
 const res = parseSubagentBinding(text, home, p);
 return res?.invalid ? { roots: [] } : res?.write;
}

/** The `outside` tool field (SPEC §12.1): `tool command|path` lines naming what falls outside the roots. */
export function outsideOf(
 binding: WriteBinding,
 cwd: string,
 home: string,
 call: { tool: string; targets: readonly string[]; command?: string },
 p: PlatformPath = path,
): string | undefined {
 try {
  const roots = binding.roots;
  const inside = (t: string): boolean =>
   roots.some((r) => t === r || t.startsWith(r.endsWith("/") ? r : `${r}/`));
  const lines: string[] = [];
  for (const given of Array.isArray(call.targets) ? call.targets : []) {
   if (typeof given !== "string" || given === "" || SCHEME.test(given)) continue; // a scheme target is not a path
   const expanded = expandHome(given, home, p);
   const n = norm(p.isAbsolute(expanded) ? p.resolve(expanded) : p.resolve(cwd, expanded), p);
   if (!inside(n)) lines.push(`${call.tool} ${given}`);
  }
  if (roots.length === 0) { // write=none: commands match as text, everything else falls through to the bare name
   const command = typeof call.command === "string" ? call.command : "";
   if (command !== "") lines.push(`${call.tool} ${command}`);
   else if (lines.length === 0) lines.push(`${call.tool}`);
  }
  return lines.length === 0 ? undefined : lines.join("\n");
 } catch {
  return undefined; // fail open: an internal error leaves the field absent
 }
}
