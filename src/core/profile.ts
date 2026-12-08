// Role profiles (`profiles.json`, SPEC §8.2): strict schema parsing, bounded loading, and pack/flow filtering.
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import path, { isAbsolute, join, relative } from "node:path";
import type { Flow, KindProfile, ProfilesConfig, Reflex, ReflexError, UntrustedProfile, WriteBinding } from "../types.ts";
import { validateWriteRoots } from "./bind.ts";
import { parseStrictJSON } from "./json.ts";
import { VALID_ROLE_ID } from "./parse.ts";

type PlatformPath = typeof path;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PACK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FLOW_REF = /^(project|user|pack)\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
const MAX_LIST = 64;
const MAX_PROFILE_BYTES = 64 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;

function isPlainObject(v: unknown): v is Record<string, unknown> {
 if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
 const proto = Object.getPrototypeOf(v);
 return proto === null || proto === Object.prototype;
}

function dedupeStrings(arr: readonly string[]): string[] {
 const out: string[] = [];
 for (const item of arr) if (!out.includes(item)) out.push(item);
 return out;
}

export function parseProfiles(content: string, filePath: string, userHome: string, p: PlatformPath = path, projectRoot?: string): ProfilesConfig | ReflexError {
 const fail = (message: string): ReflexError => ({ path: filePath, message: `profiles.json: ${message}` });
 let parsed: unknown;
 try {
  parsed = parseStrictJSON(content.replace(/^\uFEFF/, ""));
 } catch (e) {
  return fail(e instanceof Error ? e.message : "invalid JSON");
 }
 if (!isPlainObject(parsed)) return fail("root must be a JSON object");
 for (const k of Object.keys(parsed)) {
  if (FORBIDDEN_KEYS.has(k) || k !== "kinds") return fail(`unknown top-level key "${k}"`);
 }
 if (!Object.hasOwn(parsed, "kinds") || !isPlainObject(parsed.kinds)) return fail('missing or invalid "kinds" object');

 const kinds: Record<string, KindProfile> = Object.create(null) as Record<string, KindProfile>;
 for (const role of Object.keys(parsed.kinds)) {
  if (FORBIDDEN_KEYS.has(role) || !VALID_ROLE_ID.test(role)) return fail(`invalid kind "${role}"`);
  const rawSpec = parsed.kinds[role];
  if (!isPlainObject(rawSpec)) return fail(`kind "${role}" must be an object`);
  let write: WriteBinding | undefined;
  let packs: string[] | undefined;
  let flows: string[] | undefined;
  for (const key of Object.keys(rawSpec)) {
   if (FORBIDDEN_KEYS.has(key) || (key !== "write" && key !== "packs" && key !== "flows")) {
    return fail(`kind "${role}" has unknown key "${key}"`);
   }
   const val = rawSpec[key];
   if (key === "write") {
    if (val === "none") {
     write = { roots: [] };
    } else if (Array.isArray(val)) {
     if (val.length === 0 || val.length > 8 || val.some((x) => typeof x !== "string")) {
      return fail(`kind "${role}" write must be "none" or 1-8 path strings`);
     }
     const roots = validateWriteRoots(val as string[], userHome, p, projectRoot);
     if (!roots) return fail(`kind "${role}" has invalid write root`);
     write = { roots };
    } else {
     return fail(`kind "${role}" write must be "none" or an array of roots`);
    }
   } else if (key === "packs") {
    if (!Array.isArray(val) || val.length > MAX_LIST || val.some((x) => typeof x !== "string" || !PACK_NAME.test(x))) {
     return fail(`kind "${role}" packs must be an array of valid pack names`);
    }
    packs = dedupeStrings(val as string[]);
   } else if (key === "flows") {
    if (!Array.isArray(val) || val.length > MAX_LIST || val.some((x) => typeof x !== "string" || !FLOW_REF.test(x))) {
     return fail(`kind "${role}" flows must be an array of <scope>/<id> flow keys`);
    }
    flows = dedupeStrings(val as string[]);
   }
  }
  const entry: KindProfile = {
   ...(write !== undefined ? { write } : {}),
   ...(packs !== undefined ? { packs } : {}),
   ...(flows !== undefined ? { flows } : {}),
  };
  Object.defineProperty(kinds, role, { value: entry, enumerable: true, writable: true, configurable: true });
 }
 return { kinds };
}

export type BoundedReader = (filePath: string, maxBytes: number) => { content?: Buffer; err?: string; bytes: number };

export function loadProfiles(opts: {
 root: string;
 home: string;
 userHome?: string;
 isTrusted: (hash: string) => boolean;
 projectRefused?: boolean;
 projectBudget: { entries: number; bytes: number };
 homeBudget: { entries: number; bytes: number };
 projectStopped?: boolean;
 homeStopped?: boolean;
 readBounded: BoundedReader;
}): {
 profiles?: ProfilesConfig;
 untrustedProfiles?: UntrustedProfile[];
 errors: ReflexError[];
 stopped: ("project" | "home")[];
} {
 const errors: ReflexError[] = [];
 const untrustedProfiles: UntrustedProfile[] = [];
 const stopped: ("project" | "home")[] = [];
 const userHome = opts.userHome ?? homedir();

 const readOne = (
  filePath: string,
  budget: { entries: number; bytes: number },
  domain: "project" | "home",
  alreadyStopped: boolean,
  requireTrust: boolean,
 ): ProfilesConfig | undefined => {
  if (alreadyStopped) return undefined;
  let st;
  try {
   st = lstatSync(filePath);
  } catch {
   return undefined;
  }
  if (!st.isFile()) {
   errors.push({ path: filePath, message: "not a regular file" });
   return undefined;
  }
  const read = opts.readBounded(filePath, Math.min(MAX_PROFILE_BYTES, MAX_TOTAL_BYTES - budget.bytes));
  budget.bytes += read.bytes;
  if (budget.bytes > MAX_TOTAL_BYTES) {
   errors.push({ path: filePath, message: `aggregate rule bytes exceed ${MAX_TOTAL_BYTES}; profiles.json was not loaded` });
   stopped.push(domain);
   return undefined;
  }
  if (read.err) {
   errors.push({ path: filePath, message: read.err });
   return undefined;
  }
  const buf = read.content!;
  if (requireTrust) {
   const hash = createHash("sha256").update(buf).digest("hex");
   if (!opts.isTrusted(hash)) {
    untrustedProfiles.push({ path: filePath, hash });
    return undefined;
   }
  }
  const parsed = parseProfiles(buf.toString("utf8"), filePath, userHome, path, opts.root);
  if ("message" in parsed) {
   errors.push(parsed);
   return undefined;
  }
  return parsed;
 };

 const userProfile = readOne(join(opts.home, "profiles.json"), opts.homeBudget, "home", opts.homeStopped === true, false);
 const projectProfile = opts.projectRefused
  ? undefined
  : readOne(join(opts.root, ".reflex", "profiles.json"), opts.projectBudget, "project", opts.projectStopped === true, true);

 let profiles: ProfilesConfig | undefined;
 if (userProfile || projectProfile) {
  const merged: Record<string, KindProfile> = Object.create(null) as Record<string, KindProfile>;
  if (userProfile) {
   for (const k of Object.keys(userProfile.kinds)) {
    Object.defineProperty(merged, k, { value: userProfile.kinds[k]!, enumerable: true, writable: true, configurable: true });
   }
  }
  if (projectProfile) {
   for (const k of Object.keys(projectProfile.kinds)) {
    Object.defineProperty(merged, k, { value: projectProfile.kinds[k]!, enumerable: true, writable: true, configurable: true });
   }
  }
  profiles = { kinds: merged };
 }
 return {
  ...(profiles !== undefined ? { profiles } : {}),
  ...(untrustedProfiles.length > 0 ? { untrustedProfiles } : {}),
  errors,
  stopped,
 };
}

/** Return the pack directory name for a pack-scope file path under `<home>/packs/<name>/...`. */
export function packNameOf(filePath: string, home: string): string | undefined {
 const packsRoot = join(home, "packs");
 const rel = relative(packsRoot, filePath);
 if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
 const first = rel.split(/[\\/]/)[0];
 return first || undefined;
}

/** Safely look up the active role profile, guarding prototype keys. */
export function activeProfileFor(profiles: ProfilesConfig | undefined, kind: string | undefined): KindProfile | undefined {
 if (!profiles || !kind || FORBIDDEN_KEYS.has(kind)) return undefined;
 return Object.hasOwn(profiles.kinds, kind) ? profiles.kinds[kind] : undefined;
}

/** Filter pack-scope reflexes against `profile.packs` when defined; other scopes stay unchanged. */
export function filterReflexesByProfile(reflexes: readonly Reflex[], home: string, profile: KindProfile | undefined): Reflex[] {
 if (!profile || profile.packs === undefined) return [...reflexes];
 const allowed = new Set(profile.packs);
 return reflexes.filter((r) => {
  if (r.scope !== "pack") return true;
  const pack = packNameOf(r.path, home);
  return pack !== undefined && allowed.has(pack);
 });
}

/**
 * Filter pack-scope signal-start flows against `profile.packs` and `profile.flows`.
 * `start: parent` child definitions remain in the inventory so parent `run:` stacks can still push them.
 */
export function filterFlowsByProfile(flows: readonly Flow[], home: string, profile: KindProfile | undefined): Flow[] {
 if (!profile || profile.packs === undefined) return [...flows];
 const allowedPacks = new Set(profile.packs);
 const allowedFlows = new Set(profile.flows ?? []);
 return flows.filter((f) => {
  if (f.scope !== "pack" || f.start.event === "parent") return true;
  if (allowedFlows.has(`${f.scope}/${f.id}`)) return true;
  const pack = packNameOf(f.path, home);
  return pack !== undefined && allowedPacks.has(pack);
 });
}
