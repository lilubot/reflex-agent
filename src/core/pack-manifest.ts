import type { PackManifest, ReflexError } from "../types.ts";
import { parseStrictJSON } from "./json.ts";

export const REFLEX_VERSION = "0.3.0";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_KEYS = new Set(["name", "version", "description", "reflexMin", "depends", "pairsWithSkill", "corpus"]);
const PACK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CTRL_CHAR = /[\u0000-\u001f\u007f]/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const SOURCE_REF_RE = /^(?:https?:\/\/[^/\s]\S*|file:(?:\/*[^/\s]\S*)|github:[^/\s]\S*)$/i;
const MAX_DEPENDS = 64;
const MAX_DESCRIPTION = 512;
const MAX_SOURCE_REF = 512;
const MAX_CORPUS_PATH = 256;

export interface Semver {
 readonly major: number;
 readonly minor: number;
 readonly patch: number;
 readonly prerelease: readonly (number | string)[];
 readonly build?: readonly string[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
 if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
 const proto = Object.getPrototypeOf(v);
 return proto === null || proto === Object.prototype;
}

export function parseSemver(raw: string): Semver | undefined {
 if (typeof raw !== "string" || raw.length === 0 || raw.length > 128) return undefined;
 const m = SEMVER_RE.exec(raw);
 if (!m) return undefined;
 const major = Number(m[1]);
 const minor = Number(m[2]);
 const patch = Number(m[3]);
 if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined;
 const prerelease: (number | string)[] = [];
 if (m[4] !== undefined) {
  for (const part of m[4].split(".")) {
   if (/^\d+$/.test(part)) {
    if (part.length > 1 && part.startsWith("0")) return undefined;
    const n = Number(part);
    if (!Number.isSafeInteger(n)) return undefined;
    prerelease.push(n);
   } else {
    prerelease.push(part);
   }
  }
 }
 const build = m[5] !== undefined ? m[5].split(".") : undefined;
 return {
  major,
  minor,
  patch,
  prerelease,
  ...(build !== undefined ? { build } : {}),
 };
}

export function compareSemver(a: Semver, b: Semver): -1 | 0 | 1 {
 if (a.major !== b.major) return a.major < b.major ? -1 : 1;
 if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
 if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
 const aPre = a.prerelease;
 const bPre = b.prerelease;
 if (aPre.length === 0 && bPre.length === 0) return 0;
 if (aPre.length === 0) return 1;
 if (bPre.length === 0) return -1;
 const len = Math.min(aPre.length, bPre.length);
 for (let i = 0; i < len; i++) {
  const x = aPre[i]!;
  const y = bPre[i]!;
  if (x === y) continue;
  const xNum = typeof x === "number";
  const yNum = typeof y === "number";
  if (xNum !== yNum) return xNum ? -1 : 1;
  return x < y ? -1 : 1;
 }
 if (aPre.length === bPre.length) return 0;
 return aPre.length < bPre.length ? -1 : 1;
}

type Comparator =
 | { readonly op: "*" }
 | { readonly op: ">=" | "<=" | ">" | "<" | "="; readonly ver: Semver };

function parseComparatorSet(rawSet: string): Comparator[] | undefined {
 const trimmed = rawSet.trim();
 if (trimmed.length === 0) return undefined;
 const tokens = trimmed.split(/\s+/);
 const out: Comparator[] = [];
 for (const tok of tokens) {
  if (tok === "*" || tok === "x" || tok === "X") {
   out.push({ op: "*" });
   continue;
  }
  if (tok.startsWith("^")) {
   const v = parseSemver(tok.slice(1));
   if (!v) return undefined;
   out.push({ op: ">=", ver: v });
   const upper: Semver = v.major > 0
    ? { major: v.major + 1, minor: 0, patch: 0, prerelease: [] }
    : v.minor > 0
     ? { major: 0, minor: v.minor + 1, patch: 0, prerelease: [] }
     : { major: 0, minor: 0, patch: v.patch + 1, prerelease: [] };
   out.push({ op: "<", ver: upper });
   continue;
  }
  if (tok.startsWith("~")) {
   const v = parseSemver(tok.slice(1));
   if (!v) return undefined;
   out.push({ op: ">=", ver: v });
   out.push({ op: "<", ver: { major: v.major, minor: v.minor + 1, patch: 0, prerelease: [] } });
   continue;
  }
  const opMatch = /^(>=|<=|>|<|=)(.+)$/.exec(tok);
  if (opMatch) {
   const op = opMatch[1] as ">=" | "<=" | ">" | "<" | "=";
   const v = parseSemver(opMatch[2]!);
   if (!v) return undefined;
   out.push({ op, ver: v });
   continue;
  }
  const exact = parseSemver(tok);
  if (!exact) return undefined;
  out.push({ op: "=", ver: exact });
 }
 return out;
}

function satisfiesSet(v: Semver, set: readonly Comparator[]): boolean {
 let hasNonWildcard = false;
 let allowsThisPrereleaseTuple = false;
 for (const c of set) {
  if (c.op === "*") continue;
  hasNonWildcard = true;
  if (
   v.prerelease.length > 0 &&
   c.ver.prerelease.length > 0 &&
   c.ver.major === v.major &&
   c.ver.minor === v.minor &&
   c.ver.patch === v.patch
  ) {
   allowsThisPrereleaseTuple = true;
  }
  const cmp = compareSemver(v, c.ver);
  if (c.op === "=" && cmp !== 0) return false;
  if (c.op === ">=" && cmp < 0) return false;
  if (c.op === "<=" && cmp > 0) return false;
  if (c.op === ">" && cmp <= 0) return false;
  if (c.op === "<" && cmp >= 0) return false;
 }
 if (v.prerelease.length > 0 && hasNonWildcard && !allowsThisPrereleaseTuple) {
  return false;
 }
 return true;
}

export function satisfiesRange(version: string, range: string): boolean | undefined {
 const v = parseSemver(version);
 if (!v || typeof range !== "string") return undefined;
 const trimmed = range.trim();
 if (trimmed.length === 0 || trimmed.length > 128) return undefined;
 const branches = trimmed.split("||");
 const sets: Comparator[][] = [];
 for (const branch of branches) {
  const parsed = parseComparatorSet(branch);
  if (!parsed) return undefined;
  sets.push(parsed);
 }
 return sets.some((set) => satisfiesSet(v, set));
}

interface ParsedDep {
 readonly depName: string;
 readonly rawRange?: string;
 readonly isSourceRef: boolean;
}

function parseDepSpec(spec: string): ParsedDep | undefined {
 if (typeof spec !== "string" || spec.length === 0 || spec.length > MAX_SOURCE_REF || CTRL_CHAR.test(spec)) {
  return undefined;
 }
 const at = spec.indexOf("@");
 if (at < 0) {
  return PACK_NAME.test(spec) ? { depName: spec, isSourceRef: false } : undefined;
 }
 const depName = spec.slice(0, at);
 const rawRange = spec.slice(at + 1);
 if (!PACK_NAME.test(depName) || rawRange.length === 0) return undefined;
 if (SOURCE_REF_RE.test(rawRange)) {
  return { depName, rawRange, isSourceRef: true };
 }
 if (satisfiesRange("0.0.0", rawRange) === undefined) return undefined;
 return { depName, rawRange, isSourceRef: false };
}

export function parsePackManifest(
 content: string,
 filePath: string,
 expectedDirName?: string,
): PackManifest | ReflexError {
 const fail = (message: string): ReflexError => ({ path: filePath, message: `pack.json: ${message}` });
 let parsed: unknown;
 try {
  parsed = parseStrictJSON(content.replace(/^\uFEFF/, ""));
 } catch (e) {
  return fail(e instanceof Error ? e.message : "invalid JSON");
 }
 if (!isPlainObject(parsed)) return fail("root must be a JSON object");
 for (const k of Object.keys(parsed)) {
  if (FORBIDDEN_KEYS.has(k) || !ALLOWED_KEYS.has(k)) {
   return fail(`unknown key "${k}"`);
  }
 }

 const name = parsed.name;
 if (typeof name !== "string" || !PACK_NAME.test(name)) {
  return fail('missing or invalid "name"');
 }
 if (expectedDirName !== undefined && name !== expectedDirName) {
  return fail(`name "${name}" does not match directory "${expectedDirName}"`);
 }

 const version = parsed.version;
 if (typeof version !== "string" || !parseSemver(version)) {
  return fail('missing or invalid semver "version"');
 }

 let description = "";
 if (Object.hasOwn(parsed, "description")) {
  const rawDesc = parsed.description;
  if (typeof rawDesc !== "string" || rawDesc.length > MAX_DESCRIPTION || CTRL_CHAR.test(rawDesc)) {
   return fail('invalid "description"');
  }
  description = rawDesc;
 }

 let reflexMin = "0.0.0";
 if (Object.hasOwn(parsed, "reflexMin")) {
  const rawMin = parsed.reflexMin;
  if (typeof rawMin !== "string" || !parseSemver(rawMin)) {
   return fail('invalid semver "reflexMin"');
  }
  reflexMin = rawMin;
 }

 let depends: string[] = [];
 if (Object.hasOwn(parsed, "depends")) {
  const rawDeps = parsed.depends;
  if (!Array.isArray(rawDeps) || rawDeps.length > MAX_DEPENDS) {
   return fail('"depends" must be an array of up to 64 dependency specs');
  }
  const seen: string[] = [];
  for (const item of rawDeps) {
   if (typeof item !== "string" || !parseDepSpec(item)) {
    return fail(`invalid "depends" entry ${JSON.stringify(item)}`);
   }
   seen.push(item);
  }
  depends = seen;
 }

 let pairsWithSkill: string | undefined;
 if (Object.hasOwn(parsed, "pairsWithSkill")) {
  const rawSkill = parsed.pairsWithSkill;
  if (typeof rawSkill !== "string" || !PACK_NAME.test(rawSkill)) {
   return fail('invalid "pairsWithSkill"');
  }
  pairsWithSkill = rawSkill;
 }

 let corpus: string | undefined;
 if (Object.hasOwn(parsed, "corpus")) {
  const rawCorpus = parsed.corpus;
  if (
   typeof rawCorpus !== "string" ||
   rawCorpus.length === 0 ||
   rawCorpus.length > MAX_CORPUS_PATH ||
   CTRL_CHAR.test(rawCorpus) ||
   rawCorpus.startsWith("/") ||
   rawCorpus.startsWith("\\") ||
   /^[A-Za-z]:/.test(rawCorpus) ||
   rawCorpus.split(/[\\/]/).includes("..")
  ) {
   return fail('invalid "corpus" path');
  }
  corpus = rawCorpus;
 }

 return {
  name,
  version,
  description,
  reflexMin,
  depends,
  ...(pairsWithSkill !== undefined ? { pairsWithSkill } : {}),
  ...(corpus !== undefined ? { corpus } : {}),
 };
}

export function validatePackDependencies(
 manifests: ReadonlyMap<string, { manifest: PackManifest; path: string }>,
 presentPacks: ReadonlySet<string>,
 reflexVersion = REFLEX_VERSION,
 preInvalidPacks?: ReadonlySet<string>,
): { invalidPacks: Set<string>; errors: ReflexError[] } {
 const invalidPacks = new Set<string>();
 const errors: ReflexError[] = [];
 const current = parseSemver(reflexVersion) ?? parseSemver(REFLEX_VERSION)!;
 const names = [...manifests.keys()].sort();
 const edges = new Map<string, string[]>();
 const allDeps = new Map<string, string[]>();

 for (const name of names) {
  const entry = manifests.get(name)!;
  const minVer = parseSemver(entry.manifest.reflexMin);
  if (!minVer || compareSemver(current, minVer) < 0) {
   invalidPacks.add(name);
   errors.push({
    path: entry.path,
    message: `pack ${name} requires reflex >= ${entry.manifest.reflexMin} (current ${reflexVersion})`,
   });
  }

  const adj: string[] = [];
  const declaredDeps: string[] = [];
  for (const rawDep of entry.manifest.depends) {
   const parsed = parseDepSpec(rawDep);
   if (!parsed) {
    invalidPacks.add(name);
    errors.push({ path: entry.path, message: `pack ${name} has invalid dependency "${rawDep}"` });
    continue;
   }
   const { depName, rawRange, isSourceRef } = parsed;
   if (depName === name) {
    invalidPacks.add(name);
    errors.push({ path: entry.path, message: `pack ${name} cannot depend on itself` });
    continue;
   }
   if (!presentPacks.has(depName)) {
    invalidPacks.add(name);
    errors.push({ path: entry.path, message: `pack ${name} requires missing pack ${depName}` });
    continue;
   }
   declaredDeps.push(depName);
   if (!isSourceRef && rawRange !== undefined && rawRange !== "*" && rawRange !== "x" && rawRange !== "X") {
    const depEntry = manifests.get(depName);
    if (!depEntry) {
     invalidPacks.add(name);
     errors.push({
      path: entry.path,
      message: `pack ${name} requires ${depName}@${rawRange}, but ${depName} has no valid pack.json`,
     });
     continue;
    }
    if (!satisfiesRange(depEntry.manifest.version, rawRange)) {
     invalidPacks.add(name);
     errors.push({
      path: entry.path,
      message: `pack ${name} requires ${depName}@${rawRange}, found ${depEntry.manifest.version}`,
     });
     continue;
    }
   }
   if (manifests.has(depName)) adj.push(depName);
  }
  edges.set(name, adj);
  allDeps.set(name, declaredDeps);
 }

 // Deterministic cycle detection across valid manifest graph
 const color = new Map<string, 0 | 1 | 2>();
 const stack: string[] = [];
 const dfs = (u: string): void => {
  color.set(u, 1);
  stack.push(u);
  for (const v of edges.get(u) ?? []) {
   const c = color.get(v) ?? 0;
   if (c === 1) {
    const idx = stack.indexOf(v);
    const cycle = [...stack.slice(idx), v];
    for (const member of cycle) invalidPacks.add(member);
    errors.push({
     path: manifests.get(cycle[0]!)!.path,
     message: `pack dependency cycle: ${cycle.join(" -> ")}`,
    });
   } else if (c === 0) {
    dfs(v);
   }
  }
  stack.pop();
  color.set(u, 2);
 };
 for (const name of names) {
  if ((color.get(name) ?? 0) === 0) dfs(name);
 }

 // Propagate invalidPacks transitively along reverse dependency edges (fixed-point)
 let changed = true;
 while (changed) {
  changed = false;
  for (const name of names) {
   if (invalidPacks.has(name)) continue;
   for (const depName of allDeps.get(name) ?? []) {
    if (invalidPacks.has(depName) || preInvalidPacks?.has(depName)) {
     invalidPacks.add(name);
     errors.push({
      path: manifests.get(name)!.path,
      message: `pack ${name} depends on invalid pack ${depName}`,
     });
     changed = true;
     break;
    }
   }
  }
 }

 return { invalidPacks, errors };
}
