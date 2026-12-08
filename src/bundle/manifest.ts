// Agent Bundle Manifest (`agent.json`) and Lockfile (`bundle-manifest.json`) parser/validator.
// Zero runtime dependencies: Node builtins and in-repo modules only.
import type { ReflexError } from "../types.ts";
import { parseStrictJSON } from "../core/json.ts";
import { compareSemver, parseSemver, REFLEX_VERSION } from "../core/pack-manifest.ts";
import { VALID_ROLE_ID } from "../core/parse.ts";

export type BundleHostName = "claude-code" | "codex" | "antigravity" | "hermes" | "openclaw";

export const BUNDLE_HOSTS: readonly BundleHostName[] = ["claude-code", "codex", "antigravity", "hermes", "openclaw"];
const BUNDLE_HOST_SET = new Set<string>(BUNDLE_HOSTS);

export interface AgentSkillSpec {
  readonly id: string;
  readonly path: string;
  readonly compile?: boolean;
  readonly state?: "shadow" | "active";
}

export interface AgentSeedFileSpec {
  readonly from: string;
  readonly to: string;
}

export interface AgentBundleManifest {
  readonly schema: "reflex.agent";
  readonly version: 1;
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly reflexMin: string;
  readonly defaultKind?: string;
  readonly hosts: readonly BundleHostName[];
  readonly persona?: string;
  readonly skills: readonly AgentSkillSpec[];
  readonly packs: readonly string[];
  readonly profiles?: string;
  readonly config?: string;
  readonly mcp?: string;
  readonly agents: readonly string[];
  readonly tools: readonly string[];
  readonly workspaceDirs: readonly string[];
  readonly seedFiles: readonly AgentSeedFileSpec[];
}

export interface BundleLockV1 {
  readonly schema: "reflex.bundle.lock";
  readonly version: 1;
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly reflexVersion: string;
  readonly defaultKind?: string;
  readonly hosts: readonly BundleHostName[];
  readonly packs: readonly string[];
  readonly skills: readonly string[];
  readonly agents: readonly string[];
  readonly tools: readonly string[];
  readonly files: Readonly<Record<string, string>>;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_MANIFEST_KEYS = new Set([
  "$schema",
  "schema",
  "version",
  "name",
  "displayName",
  "description",
  "reflexMin",
  "defaultKind",
  "hosts",
  "persona",
  "skills",
  "packs",
  "profiles",
  "config",
  "mcp",
  "agents",
  "tools",
  "workspaceDirs",
  "seedFiles",
]);
const ALLOWED_SKILL_KEYS = new Set(["id", "path", "compile", "state"]);
const ALLOWED_SEED_KEYS = new Set(["from", "to"]);
const ALLOWED_LOCK_KEYS = new Set([
  "schema",
  "version",
  "name",
  "displayName",
  "description",
  "reflexVersion",
  "defaultKind",
  "hosts",
  "packs",
  "skills",
  "agents",
  "tools",
  "files",
]);

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CTRL = /[\u0000-\u001f\u007f]/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_LIST = 64;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || proto === Object.prototype;
}

/** Validate a safe relative path (forward or back slash normalized; no leading slash, drive prefix, or `..`). */
export function isSafeRelativePath(raw: string): boolean {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 256) return false;
  if (CTRL.test(raw)) return false;
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[a-zA-Z]:/.test(raw)) return false;
  const parts = raw.split(/[\\/]/);
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") return false;
  }
  return true;
}

export function normalizeRelPosix(raw: string): string {
  return raw.replaceAll("\\", "/");
}

function dedupeStrings(items: readonly string[]): string[] {
  const out: string[] = [];
  for (const item of items) if (!out.includes(item)) out.push(item);
  return out;
}

export function parseAgentBundleManifest(content: string, filePath: string): AgentBundleManifest | ReflexError {
  const fail = (message: string): ReflexError => ({ path: filePath, message: `agent.json: ${message}` });
  let parsed: unknown;
  try {
    parsed = parseStrictJSON(content.replace(/^\uFEFF/, ""));
  } catch (e) {
    return fail(e instanceof Error ? e.message : "invalid JSON");
  }
  if (!isPlainObject(parsed)) return fail("root must be a JSON object");

  for (const k of Object.keys(parsed)) {
    if (FORBIDDEN_KEYS.has(k) || !ALLOWED_MANIFEST_KEYS.has(k)) {
      return fail(`unknown key "${k}"`);
    }
  }

  if (parsed.schema !== "reflex.agent") return fail('schema must be "reflex.agent"');
  if (parsed.version !== 1) return fail("version must be 1");

  if (typeof parsed.name !== "string" || !SAFE_ID.test(parsed.name)) {
    return fail("name must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}");
  }
  if (
    typeof parsed.displayName !== "string" ||
    parsed.displayName.trim().length === 0 ||
    parsed.displayName.length > 120 ||
    CTRL.test(parsed.displayName)
  ) {
    return fail("displayName must be a non-empty string up to 120 chars without control characters");
  }

  const description = parsed.description === undefined ? "" : parsed.description;
  if (typeof description !== "string" || description.length > 512 || CTRL.test(description)) {
    return fail("description must be a string up to 512 chars without control characters");
  }

  const reflexMin = parsed.reflexMin === undefined ? "0.2.0" : parsed.reflexMin;
  if (typeof reflexMin !== "string") return fail("reflexMin must be a valid SemVer 2.0.0 string");
  const minVer = parseSemver(reflexMin);
  const curVer = parseSemver(REFLEX_VERSION)!;
  if (!minVer) return fail(`invalid reflexMin "${reflexMin}"`);
  if (compareSemver(curVer, minVer) < 0) {
    return fail(`agent "${parsed.name}" requires reflex >= ${reflexMin} (current ${REFLEX_VERSION})`);
  }

  let defaultKind: string | undefined;
  if (parsed.defaultKind !== undefined) {
    if (typeof parsed.defaultKind !== "string") {
      return fail("defaultKind must be a valid role identifier string");
    }
    if (!VALID_ROLE_ID.test(parsed.defaultKind)) {
      return fail(`invalid defaultKind "${parsed.defaultKind}"`);
    }
    defaultKind = parsed.defaultKind;
  }

  let hosts: BundleHostName[] = ["claude-code"];
  if (parsed.hosts !== undefined) {
    if (!Array.isArray(parsed.hosts) || parsed.hosts.length === 0 || parsed.hosts.length > BUNDLE_HOSTS.length) {
      return fail(`hosts must be a non-empty array of (${BUNDLE_HOSTS.join(", ")})`);
    }
    const seen = new Set<BundleHostName>();
    hosts = [];
    for (const h of parsed.hosts) {
      if (typeof h !== "string") {
        return fail(`hosts entries must be strings (expected one of: ${BUNDLE_HOSTS.join(", ")})`);
      }
      if (!BUNDLE_HOST_SET.has(h)) {
        return fail(`unsupported host "${h}" (expected one of: ${BUNDLE_HOSTS.join(", ")})`);
      }
      const typed = h as BundleHostName;
      if (seen.has(typed)) {
        return fail(`duplicate host "${typed}"`);
      }
      seen.add(typed);
      hosts.push(typed);
    }
  }

  const parseOptRelPath = (field: string): string | undefined | ReflexError => {
    const val = parsed[field];
    if (val === undefined) return undefined;
    if (typeof val !== "string" || !isSafeRelativePath(val)) {
      return fail(`${field} must be a safe relative path`);
    }
    return normalizeRelPosix(val);
  };

  const persona = parseOptRelPath("persona");
  if (persona && typeof persona !== "string") return persona;
  const profiles = parseOptRelPath("profiles");
  if (profiles && typeof profiles !== "string") return profiles;
  const config = parseOptRelPath("config");
  if (config && typeof config !== "string") return config;
  const mcp = parseOptRelPath("mcp");
  if (mcp && typeof mcp !== "string") return mcp;

  const parseRelPathList = (field: string): string[] | ReflexError => {
    const raw = parsed[field];
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.length > MAX_LIST) {
      return fail(`${field} must be an array of at most ${MAX_LIST} relative paths`);
    }
    const out: string[] = [];
    for (const entry of raw) {
      if (typeof entry !== "string") {
        return fail(`${field} entries must be safe relative path strings`);
      }
      if (!isSafeRelativePath(entry)) {
        return fail(`${field} contains invalid relative path "${entry}"`);
      }
      out.push(normalizeRelPosix(entry));
    }
    return dedupeStrings(out);
  };

  const packs = parseRelPathList("packs");
  if (!Array.isArray(packs)) return packs;
  const agents = parseRelPathList("agents");
  if (!Array.isArray(agents)) return agents;
  const tools = parseRelPathList("tools");
  if (!Array.isArray(tools)) return tools;
  const workspaceDirs = parseRelPathList("workspaceDirs");
  if (!Array.isArray(workspaceDirs)) return workspaceDirs;

  const skills: AgentSkillSpec[] = [];
  if (parsed.skills !== undefined) {
    if (!Array.isArray(parsed.skills) || parsed.skills.length > MAX_LIST) {
      return fail(`skills must be an array of at most ${MAX_LIST} entries`);
    }
    const seenSkillIds = new Set<string>();
    for (const entry of parsed.skills) {
      if (!isPlainObject(entry)) return fail("each skill entry must be an object");
      for (const k of Object.keys(entry)) {
        if (FORBIDDEN_KEYS.has(k) || !ALLOWED_SKILL_KEYS.has(k)) {
          return fail(`skill entry has unknown key "${k}"`);
        }
      }
      if (typeof entry.id !== "string") {
        return fail("skill id must be a valid identifier string");
      }
      if (!SAFE_ID.test(entry.id)) {
        return fail(`invalid skill id "${entry.id}"`);
      }
      if (seenSkillIds.has(entry.id)) return fail(`duplicate skill id "${entry.id}"`);
      seenSkillIds.add(entry.id);
      if (typeof entry.path !== "string" || !isSafeRelativePath(entry.path)) {
        return fail(`skill "${entry.id}" has invalid relative path`);
      }
      if (entry.compile !== undefined && typeof entry.compile !== "boolean") {
        return fail(`skill "${entry.id}" compile must be a boolean`);
      }
      if (entry.state !== undefined && entry.state !== "shadow" && entry.state !== "active") {
        return fail(`skill "${entry.id}" state must be "shadow" or "active"`);
      }
      skills.push({
        id: entry.id,
        path: normalizeRelPosix(entry.path),
        ...(entry.compile !== undefined ? { compile: entry.compile } : {}),
        ...(entry.state !== undefined ? { state: entry.state } : {}),
      });
    }
  }

  const seedFiles: AgentSeedFileSpec[] = [];
  if (parsed.seedFiles !== undefined) {
    if (!Array.isArray(parsed.seedFiles) || parsed.seedFiles.length > MAX_LIST) {
      return fail(`seedFiles must be an array of at most ${MAX_LIST} entries`);
    }
    const seenTargets = new Set<string>();
    for (const entry of parsed.seedFiles) {
      if (!isPlainObject(entry)) return fail("each seedFiles entry must be an object");
      for (const k of Object.keys(entry)) {
        if (FORBIDDEN_KEYS.has(k) || !ALLOWED_SEED_KEYS.has(k)) {
          return fail(`seedFiles entry has unknown key "${k}"`);
        }
      }
      if (typeof entry.from !== "string") {
        return fail('seedFiles "from" must be a safe relative path string');
      }
      if (!isSafeRelativePath(entry.from)) {
        return fail(`seedFiles has invalid "from" path "${entry.from}"`);
      }
      if (typeof entry.to !== "string") {
        return fail('seedFiles "to" must be a safe relative path string');
      }
      if (!isSafeRelativePath(entry.to)) {
        return fail(`seedFiles has invalid "to" path "${entry.to}"`);
      }
      const to = normalizeRelPosix(entry.to);
      if (seenTargets.has(to)) return fail(`duplicate seedFiles target "${to}"`);
      seenTargets.add(to);
      seedFiles.push({ from: normalizeRelPosix(entry.from), to });
    }
  }

  return {
    schema: "reflex.agent",
    version: 1,
    name: parsed.name,
    displayName: parsed.displayName.trim(),
    description,
    reflexMin,
    ...(defaultKind !== undefined ? { defaultKind } : {}),
    hosts,
    ...(persona !== undefined ? { persona } : {}),
    skills,
    packs,
    ...(profiles !== undefined ? { profiles } : {}),
    ...(config !== undefined ? { config } : {}),
    ...(mcp !== undefined ? { mcp } : {}),
    agents,
    tools,
    workspaceDirs,
    seedFiles,
  };
}

export function parseBundleLock(content: string, filePath: string): BundleLockV1 | ReflexError {
  const fail = (message: string): ReflexError => ({ path: filePath, message: `bundle-manifest.json: ${message}` });
  let parsed: unknown;
  try {
    parsed = parseStrictJSON(content.replace(/^\uFEFF/, ""));
  } catch (e) {
    return fail(e instanceof Error ? e.message : "invalid JSON");
  }
  if (!isPlainObject(parsed)) return fail("root must be a JSON object");
  for (const k of Object.keys(parsed)) {
    if (FORBIDDEN_KEYS.has(k) || !ALLOWED_LOCK_KEYS.has(k)) return fail(`unknown key "${k}"`);
  }
  if (parsed.schema !== "reflex.bundle.lock") return fail('schema must be "reflex.bundle.lock"');
  if (parsed.version !== 1) return fail("version must be 1");
  if (typeof parsed.name !== "string" || !SAFE_ID.test(parsed.name)) return fail("invalid name");
  if (typeof parsed.displayName !== "string" || parsed.displayName.trim().length === 0) return fail("invalid displayName");
  if (typeof parsed.description !== "string") return fail("invalid description");
  if (typeof parsed.reflexVersion !== "string" || !parseSemver(parsed.reflexVersion)) return fail("invalid reflexVersion");
  if (parsed.defaultKind !== undefined && (typeof parsed.defaultKind !== "string" || !VALID_ROLE_ID.test(parsed.defaultKind))) {
    return fail("invalid defaultKind");
  }
  if (!Array.isArray(parsed.hosts) || parsed.hosts.some((h) => typeof h !== "string" || !BUNDLE_HOST_SET.has(h))) {
    return fail("invalid hosts");
  }
  const strArray = (v: unknown, field: string): string[] | ReflexError => {
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) return fail(`invalid ${field}`);
    return v as string[];
  };
  const packs = strArray(parsed.packs, "packs");
  if (!Array.isArray(packs)) return packs;
  const skills = strArray(parsed.skills, "skills");
  if (!Array.isArray(skills)) return skills;
  const agents = parsed.agents === undefined ? [] : strArray(parsed.agents, "agents");
  if (!Array.isArray(agents)) return agents;
  const tools = strArray(parsed.tools, "tools");
  if (!Array.isArray(tools)) return tools;
  if (!isPlainObject(parsed.files)) return fail("files must be an object");
  const files: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const rel of Object.keys(parsed.files)) {
    if (FORBIDDEN_KEYS.has(rel) || rel.includes("\\") || !isSafeRelativePath(rel)) return fail(`invalid file key "${rel}"`);
    const hash = parsed.files[rel];
    if (typeof hash !== "string" || !SHA256_RE.test(hash)) return fail(`invalid sha256 for "${rel}"`);
    Object.defineProperty(files, rel, { value: hash, enumerable: true, writable: true, configurable: true });
  }
  return {
    schema: "reflex.bundle.lock",
    version: 1,
    name: parsed.name,
    displayName: parsed.displayName,
    description: parsed.description,
    reflexVersion: parsed.reflexVersion,
    ...(parsed.defaultKind !== undefined ? { defaultKind: parsed.defaultKind } : {}),
    hosts: parsed.hosts as BundleHostName[],
    packs,
    skills,
    agents,
    tools,
    files,
  };
}
