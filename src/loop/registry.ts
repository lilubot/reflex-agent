// Shareable pack registry, transactional staging, shadow quarantine, corpus verification, and provenance (SPEC §7.2).
// Zero runtime dependencies: Node builtins only, Windows-first node:path, CRLF-tolerant.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  opendirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { evaluate } from "../core/evaluate.ts";
import { checkFlow, checkFlowInventory, inspectFlow, isFlowFile } from "../core/flow.ts";
import { parseStrictJSON } from "../core/json.ts";
import { readBounded } from "../core/load.ts";
import {
  compareSemver,
  parsePackManifest,
  parseSemver,
  REFLEX_VERSION,
  satisfiesRange,
  validatePackDependencies,
} from "../core/pack-manifest.ts";
import { parseReflex } from "../core/parse.ts";
import { sha256 } from "../core/project.ts";
import {
  DEFAULT_CONFIG,
  type Flow,
  type PackManifest,
  type Reflex,
  type ReflexError,
  type ReflexEvent,
  type Signal,
} from "../types.ts";
import { atomicHomeWrite } from "./trust.ts";

const PACK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEX_SHA_RE = /^[0-9a-f]{7,64}$/i;
const GITHUB_SOURCE_RE = /^github:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(?:@(.*))?$/i;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CTRL_CHAR = /[\u0000-\u001f\u007f]/;
const VALID_EVENTS = new Set<ReflexEvent>(["prompt", "tool", "result", "stop"]);

const MAX_PACK_MD_BYTES = 64 * 1024;
const MAX_CORPUS_BYTES = 1024 * 1024;
const MAX_PACK_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_PACK_ENTRIES = 1024;
const MAX_TAR_GZ_BYTES = 8 * 1024 * 1024;
const MAX_TAR_RAW_BYTES = 16 * 1024 * 1024;
const MAX_REGISTRY_BYTES = 4 * 1024 * 1024;

export interface RegistryIssue {
  readonly code: string;
  readonly file?: string;
  readonly line?: number;
  readonly message: string;
  readonly hint?: string;
}

export class RegistryError extends Error {
  readonly exitCode: 1 | 2;
  readonly issues: readonly RegistryIssue[];

  constructor(exitCode: 1 | 2, issues: RegistryIssue | readonly RegistryIssue[]) {
    const list = Array.isArray(issues) ? [...issues] : [issues as RegistryIssue];
    super(list[0]?.message ?? "Pack registry error");
    this.name = "RegistryError";
    this.exitCode = exitCode;
    this.issues = list;
  }
}

export interface RegistryFileProvenance {
  readonly sourceSha256: string;
  readonly localSha256: string;
  readonly writtenSha256s: readonly string[];
  readonly shadowForced: boolean;
}

export interface RegistryPackSource {
  readonly type: "builtin" | "github" | "git" | "local";
  readonly spec: string;
  readonly ref?: string;
  readonly commitSha?: string;
}

export interface RegistryPackEntry {
  readonly name: string;
  readonly version: string;
  readonly source: RegistryPackSource;
  readonly thirdParty: boolean;
  readonly shadowForced: boolean;
  readonly depends: readonly string[];
  readonly resolvedDeps: readonly string[];
  readonly sourceDigest: string;
  readonly localDigest: string;
  readonly installedAt: string;
  readonly updatedAt: string;
  readonly files: Readonly<Record<string, RegistryFileProvenance>>;
}

export interface RegistryIndexV1 {
  readonly schema: "reflex.registry";
  readonly version: 1;
  readonly installId: string;
  readonly packs: Record<string, RegistryPackEntry>;
}

export type ParsedPackSource =
  | {
      readonly type: "builtin";
      readonly spec: string;
      readonly name: string;
      readonly thirdParty: false;
      readonly sha?: string;
    }
  | {
      readonly type: "local";
      readonly spec: string;
      readonly path: string;
      readonly thirdParty: true;
      readonly sha?: string;
    }
  | {
      readonly type: "github";
      readonly spec: string;
      readonly owner: string;
      readonly repo: string;
      readonly ref?: string;
      readonly sha?: string;
      readonly thirdParty: true;
    }
  | {
      readonly type: "git";
      readonly spec: string;
      readonly url: string;
      readonly ref?: string;
      readonly sha?: string;
      readonly thirdParty: true;
    };

export interface FetchedPack {
  readonly name?: string;
  readonly source: RegistryPackSource;
  readonly thirdParty: boolean;
  readonly files: ReadonlyMap<string, Buffer>;
}

export interface PackFetcher {
  fetch(source: ParsedPackSource, opts: { cwd: string }): Promise<FetchedPack>;
}

export interface AddPackOptions {
  readonly home: string;
  readonly source: string;
  readonly cwd?: string;
  readonly sha?: string;
  readonly ref?: string;
  readonly dryRun?: boolean;
  readonly fetcher?: PackFetcher;
  readonly builtinDir?: string;
  readonly reflexVersion?: string;
}

export interface AddPackItemResult {
  readonly name: string;
  readonly version: string;
  readonly source: RegistryPackSource;
  readonly thirdParty: boolean;
  readonly shadowForced: boolean;
  readonly writtenFiles: readonly string[];
  readonly preservedFiles: readonly string[];
  readonly corpusCases: number;
  readonly flowsVerified: number;
  readonly rulesVerified: number;
  readonly dependencies: readonly string[];
}

export interface AddPackResult {
  readonly dryRun: boolean;
  readonly rootPack: string;
  readonly installed: readonly AddPackItemResult[];
  readonly registryPath: string;
}

export interface PackListItem {
  readonly name: string;
  readonly version?: string;
  readonly source?: RegistryPackSource;
  readonly thirdParty?: boolean;
  readonly shadowForced?: boolean;
  readonly localDigest?: string;
  readonly depends?: readonly string[];
  readonly fileCount: number;
  readonly status: "ok" | "tampered" | "missing" | "unmanaged";
}

export interface PackVerifyItemResult {
  readonly name: string;
  readonly version?: string;
  readonly status: "ok" | "failed";
  readonly filesChecked: number;
  readonly rulesChecked: number;
  readonly flowsChecked: number;
  readonly corpusChecked: number;
  readonly issues: readonly RegistryIssue[];
}

export interface PackVerifyResult {
  readonly ok: boolean;
  readonly verified: readonly PackVerifyItemResult[];
  readonly issues: readonly RegistryIssue[];
}

export interface PackRemoveItemResult {
  readonly name: string;
  readonly removedFiles: readonly string[];
  readonly preservedFiles: readonly string[];
  readonly missingFiles: readonly string[];
  readonly directoryRemoved: boolean;
}

export interface PackRemoveResult {
  readonly dryRun: boolean;
  readonly removed: readonly PackRemoveItemResult[];
  readonly registryPath: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || proto === Object.prototype;
}

function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.length > 512 || CTRL_CHAR.test(rel)) return false;
  if (rel.startsWith("/") || rel.startsWith("\\") || /^[A-Za-z]:/.test(rel)) return false;
  if (rel.includes("\\")) return false;
  const parts = rel.split("/");
  return parts.every((p) => p !== "" && p !== "." && p !== "..");
}

function sha256Bytes(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function normalizeSlash(p: string): string {
  return p.replace(/\\/g, "/");
}

function atomicWriteBytes(file: string, content: Buffer | string, mode = 0o644): void {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  try {
    writeFileSync(tmp, content, { mode });
    const deadline = Date.now() + 500;
    for (;;) {
      try {
        renameSync(tmp, file);
        return;
      } catch (e) {
        if (!["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "") || Date.now() >= deadline) {
          throw e;
        }
        Atomics.wait(wait, 0, 0, 10);
      }
    }
  } finally {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

export function builtinPacksDir(): string {
  let here: string;
  try {
    here = dirname(fileURLToPath(import.meta.url));
  } catch {
    here = process.cwd();
  }
  const candidates = [
    resolve(here, "..", "..", "packs"),
    resolve(here, "..", "packs"),
    resolve(process.cwd(), "packs"),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return candidates[0]!;
}

export function registryPathOf(home: string): string {
  return join(home, "registry.json");
}

function assertNotSymlink(targetPath: string, label: string): void {
  let st;
  try {
    st = lstatSync(targetPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new RegistryError(1, {
      code: "FS_ERROR",
      file: targetPath,
      message: `Cannot stat ${label}: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  if (st.isSymbolicLink()) {
    throw new RegistryError(1, {
      code: "SYMLINK_REFUSED",
      file: targetPath,
      message: `Refusing symlinked ${label}: ${targetPath}`,
      hint: `Replace the symlink at ${targetPath} with a regular file or directory.`,
    });
  }
}

function validateRegistryIndex(raw: unknown, filePath: string): RegistryIndexV1 {
  if (!isPlainObject(raw)) {
    throw new RegistryError(1, {
      code: "CORRUPT_REGISTRY",
      file: filePath,
      message: "registry.json root must be a JSON object",
      hint: `Inspect or repair ${filePath}; refusing to overwrite it.`,
    });
  }
  if (raw.schema !== "reflex.registry" || raw.version !== 1 || typeof raw.installId !== "string" || !raw.installId) {
    throw new RegistryError(1, {
      code: "CORRUPT_REGISTRY",
      file: filePath,
      message: "registry.json has invalid schema or version (expected reflex.registry v1)",
      hint: `Inspect or repair ${filePath}; refusing to overwrite it.`,
    });
  }
  if (!isPlainObject(raw.packs)) {
    throw new RegistryError(1, {
      code: "CORRUPT_REGISTRY",
      file: filePath,
      message: "registry.json \"packs\" must be a JSON object",
      hint: `Inspect or repair ${filePath}; refusing to overwrite it.`,
    });
  }
  const packs: Record<string, RegistryPackEntry> = Object.create(null) as Record<string, RegistryPackEntry>;
  for (const name of Object.keys(raw.packs)) {
    if (FORBIDDEN_KEYS.has(name) || !PACK_NAME_RE.test(name)) {
      throw new RegistryError(1, {
        code: "CORRUPT_REGISTRY",
        file: filePath,
        message: `registry.json contains invalid pack key "${name}"`,
      });
    }
    const entry = raw.packs[name];
    if (!isPlainObject(entry) || entry.name !== name || typeof entry.version !== "string" || !isPlainObject(entry.files)) {
      throw new RegistryError(1, {
        code: "CORRUPT_REGISTRY",
        file: filePath,
        message: `registry.json entry for "${name}" is malformed`,
      });
    }
    const files: Record<string, RegistryFileProvenance> = Object.create(null) as Record<string, RegistryFileProvenance>;
    for (const rel of Object.keys(entry.files)) {
      if (FORBIDDEN_KEYS.has(rel) || !isSafeRelativePath(rel)) {
        throw new RegistryError(1, {
          code: "CORRUPT_REGISTRY",
          file: filePath,
          message: `registry.json entry "${name}" has unsafe file key "${rel}"`,
        });
      }
      const fp = entry.files[rel];
      if (
        !isPlainObject(fp) ||
        typeof fp.sourceSha256 !== "string" ||
        typeof fp.localSha256 !== "string" ||
        !Array.isArray(fp.writtenSha256s) ||
        fp.writtenSha256s.some((h) => typeof h !== "string") ||
        typeof fp.shadowForced !== "boolean"
      ) {
        throw new RegistryError(1, {
          code: "CORRUPT_REGISTRY",
          file: filePath,
          message: `registry.json file provenance "${name}/${rel}" is malformed`,
        });
      }
      files[rel] = {
        sourceSha256: fp.sourceSha256,
        localSha256: fp.localSha256,
        writtenSha256s: [...(fp.writtenSha256s as string[])],
        shadowForced: fp.shadowForced,
      };
    }
    if (!isPlainObject(entry.source) || typeof entry.source.type !== "string" || typeof entry.source.spec !== "string") {
      throw new RegistryError(1, {
        code: "CORRUPT_REGISTRY",
        file: filePath,
        message: `registry.json source metadata for "${name}" is malformed`,
      });
    }
    packs[name] = {
      name,
      version: entry.version,
      source: {
        type: entry.source.type as RegistryPackSource["type"],
        spec: entry.source.spec,
        ...(typeof entry.source.ref === "string" ? { ref: entry.source.ref } : {}),
        ...(typeof entry.source.commitSha === "string" ? { commitSha: entry.source.commitSha } : {}),
      },
      thirdParty: entry.thirdParty === true,
      shadowForced: entry.shadowForced === true,
      depends: Array.isArray(entry.depends) ? entry.depends.filter((d): d is string => typeof d === "string") : [],
      resolvedDeps: Array.isArray(entry.resolvedDeps) ? entry.resolvedDeps.filter((d): d is string => typeof d === "string") : [],
      sourceDigest: typeof entry.sourceDigest === "string" ? entry.sourceDigest : "",
      localDigest: typeof entry.localDigest === "string" ? entry.localDigest : "",
      installedAt: typeof entry.installedAt === "string" ? entry.installedAt : "",
      updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : "",
      files,
    };
  }
  return {
    schema: "reflex.registry",
    version: 1,
    installId: raw.installId,
    packs,
  };
}

export function loadRegistryStrict(home: string): RegistryIndexV1 {
  const file = registryPathOf(home);
  let st;
  try {
    st = lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        schema: "reflex.registry",
        version: 1,
        installId: randomUUID(),
        packs: Object.create(null) as Record<string, RegistryPackEntry>,
      };
    }
    throw new RegistryError(1, {
      code: "CORRUPT_REGISTRY",
      file,
      message: `Unable to stat registry.json: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new RegistryError(1, {
      code: "SYMLINK_REFUSED",
      file,
      message: `registry.json must be a regular non-symlink file: ${file}`,
      hint: `Remove or replace ${file} with a valid regular JSON file.`,
    });
  }
  const bounded = readBounded(file, MAX_REGISTRY_BYTES);
  if (bounded.err || !bounded.content) {
    throw new RegistryError(1, {
      code: "CORRUPT_REGISTRY",
      file,
      message: `registry.json: ${bounded.err ?? "unreadable file"}`,
    });
  }
  let parsed: unknown;
  try {
    parsed = parseStrictJSON(bounded.content.toString("utf8").replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new RegistryError(1, {
      code: "CORRUPT_REGISTRY",
      file,
      message: `registry.json is corrupt (${e instanceof Error ? e.message : String(e)})`,
      hint: `Inspect or repair ${file}; refusing to overwrite it.`,
    });
  }
  return validateRegistryIndex(parsed, file);
}

function serializeRegistry(index: RegistryIndexV1): string {
  const sortedPacks: Record<string, RegistryPackEntry> = {};
  for (const name of Object.keys(index.packs).sort()) {
    const entry = index.packs[name]!;
    const sortedFiles: Record<string, RegistryFileProvenance> = {};
    for (const rel of Object.keys(entry.files).sort()) {
      sortedFiles[rel] = entry.files[rel]!;
    }
    sortedPacks[name] = { ...entry, files: sortedFiles };
  }
  return `${JSON.stringify({ ...index, packs: sortedPacks }, null, 2)}\n`;
}

function withRegistryLock<T>(home: string, fn: () => T): T {
  assertNotSymlink(home, "Reflex home");
  mkdirSync(home, { recursive: true });
  const lock = join(home, "registry.lock");
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EPERM") throw e;
      if (Date.now() >= deadline) {
        throw new RegistryError(1, {
          code: "LOCK_HELD",
          file: lock,
          message: `registry.lock held at ${lock}; refusing to steal lock automatically`,
          hint: `Confirm no other reflex pack process is running, then remove ${lock} and retry.`,
        });
      }
      Atomics.wait(wait, 0, 0, 10);
    }
  }
  try {
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function isCommitOrDigestHex(val: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(val);
}

function mergeRefAndSha(
  atPart: string | undefined,
  optRef: string | undefined,
  optSha: string | undefined,
): { ref?: string; sha?: string } {
  if (optSha !== undefined && (!HEX_SHA_RE.test(optSha) || CTRL_CHAR.test(optSha))) {
    throw new RegistryError(2, {
      code: "INVALID_FLAG_VALUE",
      message: `Invalid --sha value "${optSha}" (expected 7–64 hex characters)`,
      hint: "Pass a valid git commit SHA (40 hex) or SHA-256 digest (64 hex).",
    });
  }
  if (optRef !== undefined && (!optRef.trim() || /\s/.test(optRef) || CTRL_CHAR.test(optRef))) {
    throw new RegistryError(2, {
      code: "INVALID_FLAG_VALUE",
      message: `Invalid --ref value "${optRef}"`,
    });
  }
  let ref = optRef;
  let sha = optSha?.toLowerCase();
  if (atPart !== undefined) {
    if (!atPart || /\s/.test(atPart) || CTRL_CHAR.test(atPart)) {
      throw new RegistryError(2, {
        code: "INVALID_SOURCE",
        message: `Invalid @ref/sha qualifier "${atPart}"`,
      });
    }
    if (isCommitOrDigestHex(atPart)) {
      const atLower = atPart.toLowerCase();
      if (sha !== undefined && sha !== atLower) {
        throw new RegistryError(2, {
          code: "CONFLICTING_FLAGS",
          message: `Source SHA "@${atPart}" conflicts with --sha "${optSha}"`,
          hint: "Specify the SHA either via @<sha> or --sha <sha>, not conflicting values.",
        });
      }
      sha = atLower;
    } else {
      if (ref !== undefined && ref !== atPart) {
        throw new RegistryError(2, {
          code: "CONFLICTING_FLAGS",
          message: `Source ref "@${atPart}" conflicts with --ref "${optRef}"`,
          hint: "Specify the ref either via @<ref> or --ref <ref>, not conflicting values.",
        });
      }
      ref = atPart;
    }
  }
  return {
    ...(ref !== undefined ? { ref } : {}),
    ...(sha !== undefined ? { sha } : {}),
  };
}

export function parsePackSource(
  rawSource: string,
  opts: { cwd?: string; sha?: string; ref?: string; builtinDir?: string } = {},
): ParsedPackSource {
  const raw = rawSource.trim();
  if (!raw || CTRL_CHAR.test(raw)) {
    throw new RegistryError(2, {
      code: "INVALID_SOURCE",
      message: "Pack source must be a non-empty pack name, github:owner/repo, file:// URL, or local directory",
    });
  }
  const cwd = opts.cwd ?? process.cwd();
  const builtinDir = opts.builtinDir ?? builtinPacksDir();

  // 1. github:owner/repo[@refOrSha]
  if (/^github:/i.test(raw)) {
    const m = GITHUB_SOURCE_RE.exec(raw);
    if (!m) {
      throw new RegistryError(2, {
        code: "INVALID_SOURCE",
        message: `Invalid GitHub pack source "${raw}"`,
        hint: "Expected format: github:<owner>/<repo>[@<refOrSha>]",
      });
    }
    const owner = m[1]!;
    const repo = m[2]!;
    if (owner === "." || owner === ".." || repo === "." || repo === "..") {
      throw new RegistryError(2, {
        code: "INVALID_SOURCE",
        message: `Invalid GitHub owner/repo in "${raw}"`,
      });
    }
    if (m[3] !== undefined && m[3].length === 0) {
      throw new RegistryError(2, {
        code: "INVALID_SOURCE",
        message: `Empty @ref qualifier in "${raw}"`,
      });
    }
    const { ref, sha } = mergeRefAndSha(m[3], opts.ref, opts.sha);
    if (ref !== undefined && sha !== undefined && sha.length !== 64) {
      throw new RegistryError(2, {
        code: "UNSUPPORTED_OPTION",
        message: `Cannot combine --ref "${ref}" with commit --sha "${sha}" for github: sources`,
        hint: "Omit --ref to fetch by commit SHA, or pass a 64-hex tarball SHA-256.",
      });
    }
    return {
      type: "github",
      spec: raw,
      owner,
      repo,
      thirdParty: true,
      ...(ref !== undefined ? { ref } : {}),
      ...(sha !== undefined ? { sha } : {}),
    };
  }

  // 2. file:// or http(s):// git/archive URL
  const schemeMatch = /^(file|https?):\/\//i.exec(raw);
  if (schemeMatch) {
    const schemeEnd = raw.indexOf("://") + 3;
    const firstSlash = raw.indexOf("/", schemeEnd);
    const lastAt = raw.lastIndexOf("@");
    let url = raw;
    let atPart: string | undefined;
    if (lastAt >= 0 && firstSlash >= 0 && lastAt > firstSlash) {
      url = raw.slice(0, lastAt);
      atPart = raw.slice(lastAt + 1);
      if (atPart.length === 0) {
        throw new RegistryError(2, {
          code: "INVALID_SOURCE",
          message: `Empty @ref qualifier in "${raw}"`,
        });
      }
    }
    try {
      const parsedUrl = new URL(url);
      if (parsedUrl.protocol === "file:") {
        fileURLToPath(parsedUrl);
      } else if (!parsedUrl.hostname) {
        throw new Error("missing hostname");
      }
    } catch {
      throw new RegistryError(2, {
        code: "INVALID_SOURCE",
        message: `Malformed pack URL "${raw}"`,
      });
    }
    const { ref, sha } = mergeRefAndSha(atPart, opts.ref, opts.sha);
    return {
      type: "git",
      spec: raw,
      url,
      thirdParty: true,
      ...(ref !== undefined ? { ref } : {}),
      ...(sha !== undefined ? { sha } : {}),
    };
  }

  // Reject other URL schemes cleanly
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw) && !/^[A-Za-z]:[/\\]/.test(raw)) {
    throw new RegistryError(2, {
      code: "INVALID_SOURCE",
      message: `Unsupported pack source scheme in "${raw}"`,
      hint: "Supported sources: <builtin-name>, github:owner/repo[@ref], file:///path/to/repo.git[@sha], https://.../repo.git, or local path.",
    });
  }

  // 3. Explicit local path vs bare builtin pack name
  const looksLikePath =
    raw === "." ||
    raw === ".." ||
    raw.startsWith("./") ||
    raw.startsWith("../") ||
    raw.startsWith("/") ||
    raw.startsWith("\\") ||
    raw.includes("/") ||
    raw.includes("\\") ||
    /^[A-Za-z]:[/\\]/.test(raw);

  if (opts.ref !== undefined) {
    throw new RegistryError(2, {
      code: "UNSUPPORTED_OPTION",
      message: `--ref is only supported for github: and git URL sources (got "${raw}")`,
    });
  }
  if (opts.sha !== undefined) {
    throw new RegistryError(2, {
      code: "UNSUPPORTED_OPTION",
      message: `--sha is only supported for github: and git URL sources (got "${raw}")`,
    });
  }

  if (!looksLikePath && PACK_NAME_RE.test(raw)) {
    if (existsSync(join(builtinDir, raw))) {
      return {
        type: "builtin",
        spec: raw,
        name: raw,
        thirdParty: false,
      };
    }
    const localCandidate = resolve(cwd, raw);
    if (existsSync(localCandidate)) {
      return {
        type: "local",
        spec: raw,
        path: localCandidate,
        thirdParty: true,
      };
    }
    return {
      type: "builtin",
      spec: raw,
      name: raw,
      thirdParty: false,
    };
  }

  return {
    type: "local",
    spec: raw,
    path: resolve(cwd, raw),
    thirdParty: true,
  };
}

function readLocalPackFiles(dir: string): Map<string, Buffer> {
  assertNotSymlink(dir, "pack directory");
  let rootSt;
  try {
    rootSt = lstatSync(dir);
  } catch (e) {
    throw new RegistryError(1, {
      code: "PACK_NOT_FOUND",
      file: dir,
      message: `Pack directory not found: ${dir}`,
    });
  }
  if (!rootSt.isDirectory()) {
    throw new RegistryError(1, {
      code: "INVALID_PACK",
      file: dir,
      message: `Pack source is not a directory: ${dir}`,
    });
  }

  const files = new Map<string, Buffer>();
  let entries = 0;
  let totalBytes = 0;

  const walk = (absDir: string, relPrefix: string): void => {
    let dh;
    try {
      dh = opendirSync(absDir);
    } catch (e) {
      throw new RegistryError(1, {
        code: "FS_ERROR",
        file: absDir,
        message: `Unreadable pack directory ${absDir}: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
    const children: { name: string; isDir: boolean }[] = [];
    try {
      for (;;) {
        const ent = dh.readSync();
        if (!ent) break;
        if (++entries > MAX_PACK_ENTRIES) {
          throw new RegistryError(1, {
            code: "PACK_TOO_LARGE",
            file: dir,
            message: `Pack exceeds maximum entry limit (${MAX_PACK_ENTRIES})`,
          });
        }
        if (ent.name === ".git" && relPrefix === "") continue;
        const full = join(absDir, ent.name);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) {
          throw new RegistryError(1, {
            code: "SYMLINK_REFUSED",
            file: full,
            message: `Refusing symlink inside pack: ${full}`,
          });
        }
        if (!st.isDirectory() && !st.isFile()) {
          throw new RegistryError(1, {
            code: "INVALID_PACK",
            file: full,
            message: `Pack contains non-regular file: ${full}`,
          });
        }
        children.push({ name: ent.name, isDir: st.isDirectory() });
      }
    } finally {
      dh.closeSync();
    }
    children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const child of children) {
      const full = join(absDir, child.name);
      const rel = relPrefix ? `${relPrefix}/${child.name}` : child.name;
      if (child.isDir) {
        walk(full, rel);
      } else {
        const cap =
          rel.endsWith(".md") || rel === "pack.json"
            ? MAX_PACK_MD_BYTES
            : rel.endsWith(".jsonl")
              ? MAX_CORPUS_BYTES
              : MAX_PACK_MD_BYTES;
        const read = readBounded(full, Math.min(cap, MAX_PACK_TOTAL_BYTES - totalBytes));
        totalBytes += read.bytes;
        if (totalBytes > MAX_PACK_TOTAL_BYTES) {
          throw new RegistryError(1, {
            code: "PACK_TOO_LARGE",
            file: full,
            message: `Pack exceeds ${MAX_PACK_TOTAL_BYTES}-byte total size cap`,
          });
        }
        if (read.err || !read.content) {
          throw new RegistryError(1, {
            code: "PACK_READ_ERROR",
            file: full,
            message: read.err ?? `Unreadable file ${full}`,
          });
        }
        files.set(rel, read.content);
      }
    }
  };

  walk(dir, "");
  return files;
}

function parseTarOctal(buf: Buffer, start: number, len: number): number {
  const slice = buf.subarray(start, start + len);
  if (slice.length > 0 && (slice[0]! & 0x80) !== 0) {
    // GNU base-256 unsigned size
    let n = 0;
    for (let i = 1; i < slice.length; i++) n = n * 256 + slice[i]!;
    return n;
  }
  const str = slice.toString("ascii").replace(/\0.*$/, "").trim();
  if (!str) return 0;
  if (!/^[0-7]+$/.test(str)) {
    throw new RegistryError(1, { code: "INVALID_ARCHIVE", message: `Invalid tar octal field "${str}"` });
  }
  return parseInt(str, 8);
}

function parsePaxPath(payload: Buffer): string | undefined {
  let pos = 0;
  while (pos < payload.length) {
    const sp = payload.indexOf(0x20, pos);
    if (sp <= pos) break;
    const lenStr = payload.subarray(pos, sp).toString("ascii");
    if (!/^\d+$/.test(lenStr)) break;
    const recLen = Number(lenStr);
    if (!Number.isSafeInteger(recLen) || recLen <= 0 || pos + recLen > payload.length || sp + 1 > pos + recLen) {
      break;
    }
    const rec = payload.subarray(sp + 1, pos + recLen).toString("utf8");
    if (rec.startsWith("path=")) {
      return rec.slice(5).replace(/\n$/, "");
    }
    pos += recLen;
  }
  return undefined;
}

export function extractTarGz(gzBytes: Buffer): Map<string, Buffer> {
  if (gzBytes.length > MAX_TAR_GZ_BYTES) {
    throw new RegistryError(1, {
      code: "ARCHIVE_TOO_LARGE",
      message: `Compressed archive exceeds ${MAX_TAR_GZ_BYTES}-byte cap`,
    });
  }
  let raw: Buffer;
  try {
    raw = gunzipSync(gzBytes, { maxOutputLength: MAX_TAR_RAW_BYTES });
  } catch (e) {
    throw new RegistryError(1, {
      code: "INVALID_ARCHIVE",
      message: `Failed to gunzip pack archive: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  if (raw.length % 512 !== 0 && raw.length < 512) {
    throw new RegistryError(1, { code: "INVALID_ARCHIVE", message: "Truncated tar archive" });
  }

  const rawFiles: Array<{ path: string; data: Buffer }> = [];
  let offset = 0;
  let totalFileBytes = 0;
  let entries = 0;
  let paxNextPath: string | undefined;

  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) {
      break;
    }

    // Verify ustar header checksum (treat bytes 148..156 as ASCII spaces)
    const expectedSum = parseTarOctal(header, 148, 8);
    let unsignedSum = 0;
    for (let i = 0; i < 512; i++) {
      unsignedSum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    }
    if (unsignedSum !== expectedSum) {
      throw new RegistryError(1, { code: "INVALID_ARCHIVE", message: "Invalid tar header checksum" });
    }

    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const fullName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const typeFlag = String.fromCharCode(header[156] === 0 ? 48 : header[156]!);
    const size = parseTarOctal(header, 124, 12);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > raw.length) {
      throw new RegistryError(1, { code: "INVALID_ARCHIVE", message: `Corrupt tar entry size for "${fullName}"` });
    }

    const payload = raw.subarray(offset, offset + size);
    const padded = Math.ceil(size / 512) * 512;
    offset += padded;

    if (typeFlag === "g") {
      // PAX global extended header (e.g. GitHub commit comment); ignore safely
      continue;
    }
    if (typeFlag === "x") {
      paxNextPath = parsePaxPath(payload);
      continue;
    }

    const entryName = (paxNextPath ?? fullName).replace(/^\.\//, "");
    paxNextPath = undefined;

    if (++entries > MAX_PACK_ENTRIES) {
      throw new RegistryError(1, { code: "ARCHIVE_TOO_LARGE", message: `Archive exceeds ${MAX_PACK_ENTRIES} entries` });
    }
    if (typeFlag === "1" || typeFlag === "2") {
      throw new RegistryError(1, {
        code: "SYMLINK_REFUSED",
        file: entryName,
        message: `Refusing link entry "${entryName}" in pack archive`,
      });
    }
    if (typeFlag === "5") {
      continue; // directory entry
    }
    if (typeFlag !== "0") {
      throw new RegistryError(1, {
        code: "INVALID_ARCHIVE",
        file: entryName,
        message: `Unsupported tar entry type "${typeFlag}" for "${entryName}"`,
      });
    }

    if (!entryName || entryName.startsWith("/") || entryName.includes("\\") || CTRL_CHAR.test(entryName)) {
      throw new RegistryError(1, {
        code: "PATH_TRAVERSAL",
        file: entryName,
        message: `Unsafe archive entry path "${entryName}"`,
      });
    }
    const segs = entryName.split("/");
    if (segs.some((s) => s === "" || s === "." || s === "..")) {
      throw new RegistryError(1, {
        code: "PATH_TRAVERSAL",
        file: entryName,
        message: `Unsafe archive path segment in "${entryName}"`,
      });
    }
    const cap =
      entryName.endsWith(".md") || entryName.endsWith("/pack.json") || entryName === "pack.json"
        ? MAX_PACK_MD_BYTES
        : entryName.endsWith(".jsonl")
          ? MAX_CORPUS_BYTES
          : MAX_PACK_MD_BYTES;
    if (size > cap) {
      throw new RegistryError(1, {
        code: "PACK_TOO_LARGE",
        file: entryName,
        message: `Archive entry "${entryName}" exceeds ${cap}-byte limit`,
      });
    }
    totalFileBytes += size;
    if (totalFileBytes > MAX_PACK_TOTAL_BYTES) {
      throw new RegistryError(1, {
        code: "PACK_TOO_LARGE",
        message: `Archive contents exceed ${MAX_PACK_TOTAL_BYTES}-byte limit`,
      });
    }
    rawFiles.push({ path: entryName, data: Buffer.from(payload) });
  }

  // Strip common single top-level directory (GitHub codeload tarball format)
  const out = new Map<string, Buffer>();
  const topDirs = new Set(rawFiles.map((f) => f.path.split("/")[0]!));
  const shouldStripTop =
    rawFiles.length > 0 &&
    topDirs.size === 1 &&
    rawFiles.every((f) => f.path.includes("/"));

  for (const f of rawFiles) {
    const rel = shouldStripTop ? f.path.slice(f.path.indexOf("/") + 1) : f.path;
    if (!isSafeRelativePath(rel)) {
      throw new RegistryError(1, { code: "PATH_TRAVERSAL", file: f.path, message: `Unsafe path "${f.path}"` });
    }
    out.set(rel, f.data);
  }
  return out;
}

function runGit(args: readonly string[], cwd?: string): string {
  try {
    return execFileSync("git", args, {
      ...(cwd ? { cwd } : {}),
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      windowsHide: true,
    }).trim();
  } catch (e) {
    const err = e as { stderr?: Buffer | string; message?: string };
    const detail = typeof err.stderr === "string" ? err.stderr.trim() : err.message ?? String(e);
    throw new RegistryError(1, {
      code: "FETCH_FAILED",
      message: `git ${args[0] ?? ""} failed: ${detail}`,
    });
  }
}

export function createDefaultPackFetcher(builtinDir?: string): PackFetcher {
  const resolvedBuiltinDir = builtinDir ?? builtinPacksDir();
  return {
    async fetch(source, opts) {
      if (source.type === "builtin") {
        const dir = join(resolvedBuiltinDir, source.name);
        const files = readLocalPackFiles(dir);
        return {
          name: source.name,
          source: { type: "builtin", spec: source.spec },
          thirdParty: false,
          files,
        };
      }

      if (source.type === "local") {
        const files = readLocalPackFiles(source.path);
        return {
          name: basename(source.path),
          source: { type: "local", spec: source.spec },
          thirdParty: true,
          files,
        };
      }

      if (source.type === "git") {
        const tmpRoot = mkdtempSync(join(tmpdir(), "reflex-pack-git-"));
        const cloneDir = join(tmpRoot, "repo");
        try {
          runGit(["clone", "--no-checkout", source.url, cloneDir]);
          const target = source.ref ?? source.sha ?? "HEAD";
          runGit(["-C", cloneDir, "checkout", "--detach", target]);
          const commitSha = runGit(["-C", cloneDir, "rev-parse", "HEAD"]).toLowerCase();
          if (source.sha) {
            const want = source.sha.toLowerCase();
            const ok = want.length >= 40 ? commitSha === want : commitSha.startsWith(want);
            if (!ok) {
              throw new RegistryError(1, {
                code: "SHA_MISMATCH",
                message: `Commit SHA mismatch for ${source.spec}: expected ${want}, got ${commitSha}`,
              });
            }
          }
          const files = readLocalPackFiles(cloneDir);
          const inferred = basename(source.url.replace(/\/+$/, "")).replace(/\.git$/i, "");
          return {
            ...(PACK_NAME_RE.test(inferred) ? { name: inferred } : {}),
            source: {
              type: "git",
              spec: source.spec,
              ...(source.ref !== undefined ? { ref: source.ref } : {}),
              commitSha,
            },
            thirdParty: true,
            files,
          };
        } finally {
          rmSync(tmpRoot, { recursive: true, force: true });
        }
      }

      // source.type === "github"
      const refOrSha = source.ref ?? (source.sha && source.sha.length !== 64 ? source.sha : undefined) ?? "HEAD";
      const tarballUrl = `https://codeload.github.com/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/tar.gz/${encodeURIComponent(refOrSha)}`;
      let res: Response;
      try {
        res = await fetch(tarballUrl, { redirect: "follow" });
      } catch (e) {
        throw new RegistryError(1, {
          code: "FETCH_FAILED",
          message: `Failed to fetch ${source.spec} (${tarballUrl}): ${e instanceof Error ? e.message : String(e)}`,
        });
      }
      if (!res.ok) {
        throw new RegistryError(1, {
          code: "FETCH_FAILED",
          message: `GitHub fetch failed for ${source.spec}: HTTP ${res.status}`,
        });
      }
      const gzBuf = Buffer.from(await res.arrayBuffer());
      if (source.sha && source.sha.length === 64) {
        const actualTarSha = sha256Bytes(gzBuf);
        if (actualTarSha !== source.sha.toLowerCase()) {
          throw new RegistryError(1, {
            code: "SHA_MISMATCH",
            message: `Tarball SHA-256 mismatch for ${source.spec}: expected ${source.sha.toLowerCase()}, got ${actualTarSha}`,
          });
        }
      }
      const files = extractTarGz(gzBuf);
      return {
        name: source.repo,
        source: {
          type: "github",
          spec: source.spec,
          ...(source.ref !== undefined ? { ref: source.ref } : {}),
          ...(source.sha !== undefined && source.sha.length !== 64 ? { commitSha: source.sha.toLowerCase() } : {}),
        },
        thirdParty: true,
        files,
      };
    },
  };
}

/**
 * Rewrites frontmatter `state:` (including whitespace-padded `state : active`) to `state: shadow`,
 * or inserts `state: shadow` when omitted, preserving BOM and CRLF line endings.
 */
export function enforceShadowState(content: string): { content: string; shadowForced: boolean } {
  const hasBom = content.startsWith("\uFEFF");
  const body = hasBom ? content.slice(1) : content;
  const ls = body.split("\n");
  if (ls[0]?.trim() !== "---") {
    return { content, shadowForced: false };
  }
  let end = -1;
  for (let i = 1; i < ls.length; i++) {
    if (ls[i]!.trim() === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) {
    return { content, shadowForced: false };
  }
  const eolOf = (line: string): string => (line.endsWith("\r") ? "\r" : "");
  for (let i = 1; i < end; i++) {
    const line = ls[i]!;
    if (/^\s*state\s*:/.test(line)) {
      const colon = line.indexOf(":");
      const currentVal = line.slice(colon + 1).trim();
      const forced = currentVal !== "shadow";
      ls[i] = `state: shadow${eolOf(line)}`;
      return { content: `${hasBom ? "\uFEFF" : ""}${ls.join("\n")}`, shadowForced: forced };
    }
  }
  // Omitted state: defaults to "active", so forcing to "shadow" always sets shadowForced = true
  for (let i = 1; i < end; i++) {
    if (/^\s*(?:do|start)\s*:/.test(ls[i]!)) {
      ls.splice(i + 1, 0, `state: shadow${eolOf(ls[i]!)}`);
      return { content: `${hasBom ? "\uFEFF" : ""}${ls.join("\n")}`, shadowForced: true };
    }
  }
  ls.splice(end, 0, `state: shadow${eolOf(ls[end] ?? "")}`);
  return { content: `${hasBom ? "\uFEFF" : ""}${ls.join("\n")}`, shadowForced: true };
}

function computePackDigest(files: ReadonlyMap<string, Buffer>): string {
  const lines = [...files.keys()]
    .sort()
    .map((rel) => `${rel} ${sha256Bytes(files.get(rel)!)}\n`)
    .join("");
  return sha256(lines);
}

interface ParsedCorpusCheck {
  readonly count: number;
}

function verifyPackCorpus(
  packName: string,
  corpusRel: string,
  files: ReadonlyMap<string, Buffer>,
  reflexes: Reflex[],
): ParsedCorpusCheck {
  const normalizedRel = posix.normalize(normalizeSlash(corpusRel)).replace(/^\.\//, "");
  const buf = files.get(normalizedRel);
  if (!buf) {
    throw new RegistryError(1, {
      code: "MISSING_CORPUS",
      file: normalizedRel,
      message: `Pack "${packName}" declares corpus "${corpusRel}", which is missing`,
    });
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf).replace(/^\uFEFF/, "");
  } catch {
    throw new RegistryError(1, {
      code: "INVALID_CORPUS",
      file: normalizedRel,
      message: `Corpus "${corpusRel}" in pack "${packName}" is not valid UTF-8`,
    });
  }
  const lines = text.split("\n");
  const config = { ...DEFAULT_CONFIG, injectBudget: 100_000 };
  let count = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]!;
    if (/^[ \t\r]*$/.test(rawLine)) continue;
    const lineNo = idx + 1;
    let row: unknown;
    try {
      row = parseStrictJSON(rawLine);
    } catch (e) {
      throw new RegistryError(1, {
        code: "INVALID_CORPUS",
        file: normalizedRel,
        line: lineNo,
        message: `Corpus parse error in "${corpusRel}:${lineNo}": ${e instanceof Error ? e.message : String(e)}`,
      });
    }
    if (!isPlainObject(row) || typeof row.event !== "string" || !VALID_EVENTS.has(row.event as ReflexEvent)) {
      throw new RegistryError(1, {
        code: "INVALID_CORPUS",
        file: normalizedRel,
        line: lineNo,
        message: `Corpus row ${lineNo} in "${corpusRel}" must specify a valid "event" (prompt|tool|result|stop)`,
      });
    }
    const event = row.event as ReflexEvent;
    const fields: Record<string, string | undefined> = {};
    if (isPlainObject(row.fields)) {
      for (const [k, v] of Object.entries(row.fields)) {
        if (typeof v === "string") fields[k] = v;
      }
    }
    for (const key of ["text", "command", "path", "tool", "content"] as const) {
      if (typeof row[key] === "string") fields[key] = row[key];
    }
    if (row.error === true || row.error === "1") fields.error = "1";
    const args = isPlainObject(row.args) ? (row.args as Record<string, unknown>) : undefined;
    const signal: Signal = { event, fields, ...(args !== undefined ? { args } : {}) };
    const resolution = {
      ...(typeof row.kind === "string" ? { kind: row.kind } : {}),
      ...(typeof row.model === "string" ? { model: row.model } : {}),
      ...(typeof row.env === "string" ? { env: row.env } : {}),
    };

    const verdict = evaluate(reflexes, signal, config, resolution);
    count++;

    if (typeof row.expectedAction === "string") {
      const actualAction = verdict.block
        ? "block"
        : verdict.ask
          ? "ask"
          : verdict.inject.length > 0
            ? "inject"
            : "allow";
      if (actualAction !== row.expectedAction) {
        const caseId = typeof row.id === "string" ? ` (${row.id})` : "";
        throw new RegistryError(1, {
          code: "CORPUS_FAILED",
          file: normalizedRel,
          line: lineNo,
          message: `Corpus check failed at ${corpusRel}:${lineNo}${caseId}: expected "${row.expectedAction}", got "${actualAction}"`,
        });
      }
    } else if (typeof row.verdict === "string") {
      const actualVerdict = verdict.block
        ? "block"
        : verdict.ask
          ? "ask"
          : verdict.inject.length > 0
            ? "inject"
            : "none";
      if (actualVerdict !== row.verdict) {
        throw new RegistryError(1, {
          code: "CORPUS_FAILED",
          file: normalizedRel,
          line: lineNo,
          message: `Corpus check failed at ${corpusRel}:${lineNo}: expected verdict "${row.verdict}", got "${actualVerdict}"`,
        });
      }
      if (Array.isArray(row.fired)) {
        const gotFired = verdict.fired.map((f) => f.reflex.id).sort();
        const wantFired = row.fired.filter((x): x is string => typeof x === "string").sort();
        if (JSON.stringify(gotFired) !== JSON.stringify(wantFired)) {
          throw new RegistryError(1, {
            code: "CORPUS_FAILED",
            file: normalizedRel,
            line: lineNo,
            message: `Corpus check failed at ${corpusRel}:${lineNo}: expected fired [${wantFired.join(", ")}], got [${gotFired.join(", ")}]`,
          });
        }
      }
    } else {
      throw new RegistryError(1, {
        code: "INVALID_CORPUS",
        file: normalizedRel,
        line: lineNo,
        message: `Corpus row ${lineNo} in "${corpusRel}" must define "expectedAction" or "verdict"`,
      });
    }
  }

  if (count === 0) {
    throw new RegistryError(1, {
      code: "INVALID_CORPUS",
      file: normalizedRel,
      message: `Declared corpus "${corpusRel}" in pack "${packName}" has zero test rows`,
    });
  }
  return { count };
}

function parseDepTarget(spec: string): { depName: string; rawRange?: string; isSourceRef: boolean } | undefined {
  const at = spec.indexOf("@");
  if (at < 0) return { depName: spec, isSourceRef: false };
  const depName = spec.slice(0, at);
  const rawRange = spec.slice(at + 1);
  const isSourceRef = /^(?:https?:\/\/|file:|github:)/i.test(rawRange);
  return { depName, rawRange, isSourceRef };
}

interface AmbientPackData {
  readonly manifests: Map<string, { manifest: PackManifest; path: string }>;
  readonly presentPacks: Set<string>;
  readonly flows: Flow[];
  readonly invalidPacks: Set<string>;
}

function scanInstalledAmbientPacks(home: string, excludeNames: ReadonlySet<string>): AmbientPackData {
  const packsRoot = join(home, "packs");
  const manifests = new Map<string, { manifest: PackManifest; path: string }>();
  const presentPacks = new Set<string>();
  const flows: Flow[] = [];
  const invalidPacks = new Set<string>();

  if (!existsSync(packsRoot)) {
    return { manifests, presentPacks, flows, invalidPacks };
  }
  assertNotSymlink(packsRoot, "packs directory");
  const packsRootSt = lstatSync(packsRoot);
  if (!packsRootSt.isDirectory()) {
    throw new RegistryError(1, {
      code: "INVALID_PACK_DIR",
      file: packsRoot,
      message: `Expected packs directory at ${packsRoot}`,
    });
  }

  for (const name of readdirSync(packsRoot).sort()) {
    if (excludeNames.has(name)) continue;
    const dir = join(packsRoot, name);
    let st;
    try {
      st = lstatSync(dir);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    presentPacks.add(name);
    const manifestPath = join(dir, "pack.json");
    if (existsSync(manifestPath)) {
      try {
        const mSt = lstatSync(manifestPath);
        if (mSt.isFile()) {
          const read = readBounded(manifestPath, MAX_PACK_MD_BYTES);
          if (read.content) {
            const parsed = parsePackManifest(read.content.toString("utf8"), manifestPath, name);
            if ("message" in parsed) invalidPacks.add(name);
            else manifests.set(name, { manifest: parsed, path: manifestPath });
          }
        }
      } catch {
        invalidPacks.add(name);
      }
    }
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith(".md")) continue;
      const full = join(dir, file);
      try {
        const fSt = lstatSync(full);
        if (!fSt.isFile()) continue;
        const read = readBounded(full, MAX_PACK_MD_BYTES);
        if (!read.content) continue;
        const text = read.content.toString("utf8");
        if (isFlowFile(text)) {
          const parsed = inspectFlow(text, full, "pack", true);
          if (!("message" in parsed)) flows.push(parsed.flow);
        }
      } catch {
        // ambient invalid flow handled by load/verify
      }
    }
  }
  return { manifests, presentPacks, flows, invalidPacks };
}

interface StagedPack {
  readonly name: string;
  readonly version: string;
  readonly source: RegistryPackSource;
  readonly thirdParty: boolean;
  readonly manifest?: PackManifest;
  readonly sourceFiles: Map<string, Buffer>;
  readonly finalFiles: Map<string, Buffer>;
  readonly shadowForcedFiles: Set<string>;
  readonly shadowForced: boolean;
  readonly depends: readonly string[];
  readonly resolvedDeps: readonly string[];
  readonly reflexesPreQuarantine: Reflex[];
  readonly flows: Flow[];
  readonly corpusCount: number;
  readonly sourceDigest: string;
  readonly localDigest: string;
}

function validateAndBuildStagedPack(
  name: string,
  fetched: FetchedPack,
  manifest: PackManifest | undefined,
  resolvedDeps: readonly string[],
): StagedPack {
  if (fetched.files.size === 0) {
    throw new RegistryError(1, {
      code: "INVALID_PACK",
      message: `Pack "${name}" contains no files`,
    });
  }

  const rootMdFiles = [...fetched.files.keys()].filter((p) => !p.includes("/") && p.endsWith(".md")).sort();
  if (rootMdFiles.length === 0 && !manifest) {
    throw new RegistryError(1, {
      code: "INVALID_PACK",
      message: `Pack "${name}" has neither pack.json nor .md rule/flow files`,
    });
  }

  const reflexesPreQuarantine: Reflex[] = [];
  const flows: Flow[] = [];
  const finalFiles = new Map<string, Buffer>(fetched.files);
  const shadowForcedFiles = new Set<string>();
  let anyShadowForced = false;

  for (const rel of rootMdFiles) {
    const rawBuf = fetched.files.get(rel)!;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBuf);
    } catch {
      throw new RegistryError(1, {
        code: "INVALID_ENCODING",
        file: `${name}/${rel}`,
        message: `File "${name}/${rel}" is not valid UTF-8`,
      });
    }
    const virtualPath = join("packs", name, rel);
    let parsedFlow: Flow | undefined;
    if (isFlowFile(text)) {
      const res = inspectFlow(text, virtualPath, "pack", true);
      if ("message" in res) {
        throw new RegistryError(1, {
          code: "FLOW_PARSE_ERROR",
          file: `${name}/${rel}`,
          message: res.message,
        });
      }
      parsedFlow = res.flow;
    } else {
      const res = parseReflex(text, virtualPath, "pack");
      if ("message" in res) {
        throw new RegistryError(1, {
          code: "RULE_PARSE_ERROR",
          file: `${name}/${rel}`,
          message: res.message,
        });
      }
      reflexesPreQuarantine.push(res);
    }

    if (fetched.thirdParty) {
      const quarantined = enforceShadowState(text);
      if (quarantined.shadowForced) {
        anyShadowForced = true;
        shadowForcedFiles.add(rel);
      }
      if (isFlowFile(quarantined.content)) {
        const reParsed = inspectFlow(quarantined.content, virtualPath, "pack", true);
        if ("message" in reParsed || reParsed.flow.state !== "shadow") {
          throw new RegistryError(1, {
            code: "QUARANTINE_FAILED",
            file: `${name}/${rel}`,
            message: `Failed to enforce state: shadow on third-party flow "${name}/${rel}"`,
          });
        }
        parsedFlow = reParsed.flow;
      } else {
        const reParsed = parseReflex(quarantined.content, virtualPath, "pack");
        if ("message" in reParsed || reParsed.state !== "shadow") {
          throw new RegistryError(1, {
            code: "QUARANTINE_FAILED",
            file: `${name}/${rel}`,
            message: `Failed to enforce state: shadow on third-party rule "${name}/${rel}"`,
          });
        }
      }
      finalFiles.set(rel, Buffer.from(quarantined.content, "utf8"));
    }

    if (parsedFlow) flows.push(parsedFlow);
  }

  let corpusCount = 0;
  if (manifest?.corpus) {
    const check = verifyPackCorpus(name, manifest.corpus, fetched.files, reflexesPreQuarantine);
    corpusCount = check.count;
  }

  return {
    name,
    version: manifest?.version ?? "0.0.0",
    source: fetched.source,
    thirdParty: fetched.thirdParty,
    ...(manifest !== undefined ? { manifest } : {}),
    sourceFiles: new Map(fetched.files),
    finalFiles,
    shadowForcedFiles,
    shadowForced: anyShadowForced,
    depends: manifest?.depends ?? [],
    resolvedDeps,
    reflexesPreQuarantine,
    flows,
    corpusCount,
    sourceDigest: computePackDigest(fetched.files),
    localDigest: computePackDigest(finalFiles),
  };
}

export async function addPack(opts: AddPackOptions): Promise<AddPackResult> {
  const cwd = opts.cwd ?? process.cwd();
  const builtinDir = opts.builtinDir ?? builtinPacksDir();
  const reflexVersion = opts.reflexVersion ?? REFLEX_VERSION;
  const fetcher = opts.fetcher ?? createDefaultPackFetcher(builtinDir);
  const dryRun = opts.dryRun === true;

  const parsedRoot = parsePackSource(opts.source, {
    cwd,
    sha: opts.sha,
    ref: opts.ref,
    builtinDir,
  });

  // Fail closed upfront if registry.json is symlinked or corrupt
  const priorRegistry = loadRegistryStrict(opts.home);
  assertNotSymlink(opts.home, "Reflex home");
  assertNotSymlink(join(opts.home, "packs"), "packs directory");

  const staged = new Map<string, StagedPack>();
  const visiting = new Set<string>();
  const installOrder: string[] = [];
  const ambient = scanInstalledAmbientPacks(opts.home, new Set());

  const stageRecursive = async (
    parsedSource: ParsedPackSource,
    expectedName?: string,
    parentTrail: string[] = [],
  ): Promise<string> => {
    const fetched = await fetcher.fetch(parsedSource, { cwd });
    const manifestBuf = fetched.files.get("pack.json");
    let manifest: PackManifest | undefined;
    let packName: string;

    if (manifestBuf) {
      let manifestText: string;
      try {
        manifestText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(manifestBuf);
      } catch {
        throw new RegistryError(1, {
          code: "INVALID_MANIFEST",
          file: "pack.json",
          message: "pack.json is not valid UTF-8",
        });
      }
      const parsedManifest = parsePackManifest(manifestText, "pack.json", expectedName);
      if ("message" in parsedManifest) {
        throw new RegistryError(1, {
          code: "INVALID_MANIFEST",
          file: "pack.json",
          message: parsedManifest.message,
        });
      }
      manifest = parsedManifest;
      packName = manifest.name;
    } else {
      packName = expectedName ?? fetched.name ?? "";
      if (!PACK_NAME_RE.test(packName)) {
        throw new RegistryError(1, {
          code: "INVALID_PACK",
          message: `Cannot infer valid pack name for "${parsedSource.spec}"; add pack.json with "name" and "version"`,
        });
      }
    }

    if (visiting.has(packName)) {
      const idx = parentTrail.indexOf(packName);
      const cycle = [...(idx >= 0 ? parentTrail.slice(idx) : parentTrail), packName];
      throw new RegistryError(1, {
        code: "DEPENDENCY_CYCLE",
        file: "pack.json",
        message: `pack dependency cycle: ${cycle.join(" -> ")}`,
      });
    }

    if (staged.has(packName)) {
      return packName;
    }

    visiting.add(packName);
    const resolvedDeps: string[] = [];
    try {
      if (manifest) {
        const minVer = parseSemver(manifest.reflexMin);
        const curVer = parseSemver(reflexVersion) ?? parseSemver(REFLEX_VERSION)!;
        if (!minVer || compareSemver(curVer, minVer) < 0) {
          throw new RegistryError(1, {
            code: "INCOMPATIBLE_REFLEX_VERSION",
            file: `${packName}/pack.json`,
            message: `pack ${packName} requires reflex >= ${manifest.reflexMin} (current ${reflexVersion})`,
          });
        }

        for (const depSpec of manifest.depends) {
          const dep = parseDepTarget(depSpec);
          if (!dep) {
            throw new RegistryError(1, {
              code: "INVALID_DEPENDENCY",
              file: `${packName}/pack.json`,
              message: `pack ${packName} has invalid dependency "${depSpec}"`,
            });
          }
          if (dep.depName === packName) {
            throw new RegistryError(1, {
              code: "DEPENDENCY_CYCLE",
              file: `${packName}/pack.json`,
              message: `pack ${packName} cannot depend on itself`,
            });
          }
          if (visiting.has(dep.depName)) {
            const idx = parentTrail.indexOf(dep.depName);
            const cycle = [...(idx >= 0 ? parentTrail.slice(idx) : [...parentTrail, packName]), dep.depName];
            throw new RegistryError(1, {
              code: "DEPENDENCY_CYCLE",
              file: `${packName}/pack.json`,
              message: `pack dependency cycle: ${cycle.join(" -> ")}`,
            });
          }

          if (dep.isSourceRef && dep.rawRange) {
            const depSource = parsePackSource(dep.rawRange, { cwd, builtinDir });
            await stageRecursive(depSource, dep.depName, [...parentTrail, packName]);
            if (!resolvedDeps.includes(dep.depName)) resolvedDeps.push(dep.depName);
            continue;
          }

          if (staged.has(dep.depName)) {
            if (!resolvedDeps.includes(dep.depName)) resolvedDeps.push(dep.depName);
            continue;
          }

          // Reuse already-installed pack on disk if present; otherwise resolve from built-in packs
          if (ambient.presentPacks.has(dep.depName)) {
            if (!resolvedDeps.includes(dep.depName)) resolvedDeps.push(dep.depName);
            continue;
          }

          if (existsSync(join(builtinDir, dep.depName))) {
            const depSource = parsePackSource(dep.depName, { cwd, builtinDir });
            await stageRecursive(depSource, dep.depName, [...parentTrail, packName]);
            if (!resolvedDeps.includes(dep.depName)) resolvedDeps.push(dep.depName);
            continue;
          }

          throw new RegistryError(1, {
            code: "MISSING_DEPENDENCY",
            file: `${packName}/pack.json`,
            message: `pack ${packName} requires missing pack ${dep.depName}`,
            hint: `Install "${dep.depName}" first or specify a source tag (e.g. "${dep.depName}@github:owner/repo").`,
          });
        }
      }

      const built = validateAndBuildStagedPack(packName, fetched, manifest, resolvedDeps);
      staged.set(packName, built);
      installOrder.push(packName);
      return packName;
    } finally {
      visiting.delete(packName);
    }
  };

  const rootPack = await stageRecursive(parsedRoot);

  // Cross-pack dependency validation over { installed (excluding overwritten) ∪ staged }
  const combinedManifests = new Map<string, { manifest: PackManifest; path: string }>();
  const combinedPresent = new Set<string>();
  const combinedInvalid = new Set<string>();
  for (const name of ambient.presentPacks) {
    if (staged.has(name)) continue;
    combinedPresent.add(name);
    const m = ambient.manifests.get(name);
    if (m) combinedManifests.set(name, m);
    if (ambient.invalidPacks.has(name)) combinedInvalid.add(name);
  }
  for (const [name, sp] of staged) {
    combinedPresent.add(name);
    if (sp.manifest) combinedManifests.set(name, { manifest: sp.manifest, path: `${name}/pack.json` });
  }
  const depCheck = validatePackDependencies(combinedManifests, combinedPresent, reflexVersion, combinedInvalid);
  const relevantDepErrors = depCheck.errors.filter((e) => {
    const firstSeg = e.path.split(/[\\/]/)[0];
    return staged.has(firstSeg ?? "") || depCheck.invalidPacks.has(firstSeg ?? "");
  });
  if (relevantDepErrors.some((e) => staged.has(e.path.split(/[\\/]/)[0] ?? ""))) {
    throw new RegistryError(
      1,
      relevantDepErrors.map((e) => ({
        code: "DEPENDENCY_ERROR",
        file: e.path,
        message: e.message,
      })),
    );
  }

  // Flow check & cross-pack inventory check (E1-E7)
  const stagedFlows: Flow[] = [];
  for (const sp of staged.values()) {
    stagedFlows.push(...sp.flows);
  }
  for (const flow of stagedFlows) {
    if (flow.steps.some((s) => s.run) || flow.params?.length) continue;
    const report = checkFlow(flow);
    if (report.errors.length > 0) {
      throw new RegistryError(
        1,
        report.errors.map((e) => ({
          code: `FLOW_${e.code}`,
          file: flow.path,
          message: `flow ${flow.id}: ${e.code} ${e.message}`,
        })),
      );
    }
  }

  // Duplicate flow IDs across staged + ambient packs
  const allPackFlows: Flow[] = [
    ...ambient.flows.filter((f) => {
      const rel = normalizeSlash(relative(join(opts.home, "packs"), f.path));
      const ownerPack = rel.split("/")[0] ?? "";
      return !staged.has(ownerPack);
    }),
    ...stagedFlows,
  ];
  const flowIdOwner = new Map<string, Flow>();
  for (const f of allPackFlows) {
    const existing = flowIdOwner.get(f.id);
    if (existing) {
      throw new RegistryError(1, {
        code: "DUPLICATE_FLOW_ID",
        file: f.path,
        message: `flow: duplicate id "${f.id}" (conflicts with ${existing.path})`,
      });
    }
    flowIdOwner.set(f.id, f);
  }

  const stagedRoots = stagedFlows.filter((f) => f.steps.some((s) => s.run)).map((f) => `pack/${f.id}`);
  if (stagedRoots.length > 0) {
    const reports = checkFlowInventory(allPackFlows, stagedRoots);
    for (const rootKey of stagedRoots) {
      const rep = reports.get(rootKey);
      if (rep && rep.errors.length > 0) {
        const flow = stagedFlows.find((f) => `pack/${f.id}` === rootKey);
        throw new RegistryError(
          1,
          rep.errors.map((e) => ({
            code: `FLOW_${e.code}`,
            ...(flow ? { file: flow.path } : {}),
            message: `${rootKey}: ${e.code} ${e.message}`,
          })),
        );
      }
    }
  }

  // Plan file writes (checking symlinks and non-clobbering provenance BEFORE mutating disk)
  const packsDir = join(opts.home, "packs");
  const planByPack = new Map<
    string,
    {
      writeOps: Array<{ rel: string; dest: string; content: Buffer; sourceSha: string; localSha: string; shadowForced: boolean }>;
      preservedFiles: string[];
      filesProvenance: Record<string, RegistryFileProvenance>;
    }
  >();

  for (const name of installOrder) {
    const sp = staged.get(name)!;
    const packDir = join(packsDir, name);
    assertNotSymlink(packDir, `pack directory "${name}"`);
    const priorEntry = priorRegistry.packs[name];
    const writeOps: Array<{ rel: string; dest: string; content: Buffer; sourceSha: string; localSha: string; shadowForced: boolean }> = [];
    const preservedFiles: string[] = [];
    const filesProvenance: Record<string, RegistryFileProvenance> = {};

    for (const rel of [...sp.finalFiles.keys()].sort()) {
      const content = sp.finalFiles.get(rel)!;
      const sourceBuf = sp.sourceFiles.get(rel)!;
      const sourceSha = sha256Bytes(sourceBuf);
      const newLocalSha = sha256Bytes(content);
      const shadowForced = sp.shadowForcedFiles.has(rel);
      const dest = join(packDir, ...rel.split("/"));

      // Verify no intermediate parent directory inside packDir is a symlink
      const segs = rel.split("/");
      let cur = packDir;
      for (let i = 0; i < segs.length - 1; i++) {
        cur = join(cur, segs[i]!);
        assertNotSymlink(cur, `pack subdirectory "${name}/${segs.slice(0, i + 1).join("/")}"`);
      }

      if (existsSync(dest)) {
        assertNotSymlink(dest, `pack file "${name}/${rel}"`);
        const destSt = lstatSync(dest);
        if (!destSt.isFile()) {
          throw new RegistryError(1, {
            code: "INVALID_TARGET",
            file: dest,
            message: `Destination is not a regular file: ${dest}`,
          });
        }
        const diskSha = sha256Bytes(readFileSync(dest));
        const priorProv = priorEntry?.files[rel];
        const canOverwrite = priorProv !== undefined && priorProv.writtenSha256s.includes(diskSha);
        if (!canOverwrite) {
          preservedFiles.push(rel);
          filesProvenance[rel] = priorProv ?? {
            sourceSha256: sourceSha,
            localSha256: newLocalSha,
            writtenSha256s: [],
            shadowForced,
          };
          continue;
        }
        const priorWritten = priorProv.writtenSha256s;
        const writtenSha256s = priorWritten.includes(newLocalSha) ? [...priorWritten] : [...priorWritten, newLocalSha];
        writeOps.push({ rel, dest, content, sourceSha, localSha: newLocalSha, shadowForced });
        filesProvenance[rel] = {
          sourceSha256: sourceSha,
          localSha256: newLocalSha,
          writtenSha256s,
          shadowForced,
        };
      } else {
        const priorWritten = priorEntry?.files[rel]?.writtenSha256s ?? [];
        const writtenSha256s = priorWritten.includes(newLocalSha) ? [...priorWritten] : [...priorWritten, newLocalSha];
        writeOps.push({ rel, dest, content, sourceSha, localSha: newLocalSha, shadowForced });
        filesProvenance[rel] = {
          sourceSha256: sourceSha,
          localSha256: newLocalSha,
          writtenSha256s,
          shadowForced,
        };
      }
    }

    planByPack.set(name, { writeOps, preservedFiles, filesProvenance });
  }

  // Transactional commit (skipped entirely under --dry-run)
  if (!dryRun) {
    withRegistryLock(opts.home, () => {
      const currentRegistry = loadRegistryStrict(opts.home);
      mkdirSync(packsDir, { recursive: true });
      const now = new Date().toISOString();

      for (const name of installOrder) {
        const sp = staged.get(name)!;
        const plan = planByPack.get(name)!;
        const packDir = join(packsDir, name);
        mkdirSync(packDir, { recursive: true });
        for (const op of plan.writeOps) {
          mkdirSync(dirname(op.dest), { recursive: true });
          atomicWriteBytes(op.dest, op.content, 0o644);
        }
        const prior = currentRegistry.packs[name];
        currentRegistry.packs[name] = {
          name: sp.name,
          version: sp.version,
          source: sp.source,
          thirdParty: sp.thirdParty,
          shadowForced: sp.shadowForced,
          depends: [...sp.depends],
          resolvedDeps: [...sp.resolvedDeps],
          sourceDigest: sp.sourceDigest,
          localDigest: sp.localDigest,
          installedAt: prior?.installedAt || now,
          updatedAt: now,
          files: plan.filesProvenance,
        };
      }

      atomicHomeWrite(registryPathOf(opts.home), serializeRegistry(currentRegistry));
    });
  }

  const installed: AddPackItemResult[] = installOrder.map((name) => {
    const sp = staged.get(name)!;
    const plan = planByPack.get(name)!;
    return {
      name: sp.name,
      version: sp.version,
      source: sp.source,
      thirdParty: sp.thirdParty,
      shadowForced: sp.shadowForced,
      writtenFiles: plan.writeOps.map((w) => w.rel),
      preservedFiles: plan.preservedFiles,
      corpusCases: sp.corpusCount,
      flowsVerified: sp.flows.length,
      rulesVerified: sp.reflexesPreQuarantine.length,
      dependencies: sp.resolvedDeps,
    };
  });

  return {
    dryRun,
    rootPack,
    installed,
    registryPath: registryPathOf(opts.home),
  };
}

export function listPacks(home: string): { packs: readonly PackListItem[]; registryPath: string } {
  const registry = loadRegistryStrict(home);
  const packsRoot = join(home, "packs");
  const seen = new Set<string>();
  const items: PackListItem[] = [];

  if (existsSync(packsRoot)) {
    assertNotSymlink(packsRoot, "packs directory");
  }

  for (const name of Object.keys(registry.packs).sort()) {
    seen.add(name);
    const entry = registry.packs[name]!;
    const packDir = join(packsRoot, name);
    let status: PackListItem["status"] = "ok";
    if (!existsSync(packDir)) {
      status = "missing";
    } else {
      for (const [rel, prov] of Object.entries(entry.files)) {
        const fPath = join(packDir, ...rel.split("/"));
        try {
          const st = lstatSync(fPath);
          if (st.isSymbolicLink() || !st.isFile()) {
            status = "tampered";
            break;
          }
          if (sha256Bytes(readFileSync(fPath)) !== prov.localSha256) {
            status = "tampered";
            break;
          }
        } catch {
          status = "missing";
          break;
        }
      }
    }
    items.push({
      name,
      version: entry.version,
      source: entry.source,
      thirdParty: entry.thirdParty,
      shadowForced: entry.shadowForced,
      localDigest: entry.localDigest,
      depends: entry.depends,
      fileCount: Object.keys(entry.files).length,
      status,
    });
  }

  if (existsSync(packsRoot) && lstatSync(packsRoot).isDirectory()) {
    for (const dirName of readdirSync(packsRoot).sort()) {
      if (seen.has(dirName)) continue;
      const full = join(packsRoot, dirName);
      try {
        const st = lstatSync(full);
        if (!st.isDirectory()) continue;
      } catch {
        continue;
      }
      const files = readdirSync(full).filter((f) => f !== "." && f !== "..");
      items.push({
        name: dirName,
        fileCount: files.length,
        status: "unmanaged",
      });
    }
  }

  items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { packs: items, registryPath: registryPathOf(home) };
}

export function verifyPacks(
  home: string,
  names: readonly string[] = [],
  opts: { reflexVersion?: string } = {},
): PackVerifyResult {
  const registry = loadRegistryStrict(home);
  const packsRoot = join(home, "packs");
  const reflexVersion = opts.reflexVersion ?? REFLEX_VERSION;
  if (existsSync(packsRoot)) assertNotSymlink(packsRoot, "packs directory");

  const targets = names.length > 0 ? [...new Set(names)] : Object.keys(registry.packs).sort();
  const verified: PackVerifyItemResult[] = [];
  const allIssues: RegistryIssue[] = [];

  // Pre-collect manifests and flows from all installed packs for cross-pack dep & flow checks
  const allManifests = new Map<string, { manifest: PackManifest; path: string }>();
  const allPresentPacks = new Set<string>();
  const allPackFlows: Flow[] = [];
  const manifestIssuesByPack = new Map<string, RegistryIssue[]>();

  if (existsSync(packsRoot) && lstatSync(packsRoot).isDirectory()) {
    for (const dirName of readdirSync(packsRoot).sort()) {
      const dir = join(packsRoot, dirName);
      try {
        const st = lstatSync(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
      } catch {
        continue;
      }
      allPresentPacks.add(dirName);
      const mPath = join(dir, "pack.json");
      if (existsSync(mPath)) {
        try {
          const mSt = lstatSync(mPath);
          if (!mSt.isFile() || mSt.isSymbolicLink()) {
            manifestIssuesByPack.set(dirName, [
              { code: "SYMLINK_REFUSED", file: mPath, message: `pack.json is not a regular file: ${mPath}` },
            ]);
          } else {
            const read = readBounded(mPath, MAX_PACK_MD_BYTES);
            if (read.err || !read.content) {
              manifestIssuesByPack.set(dirName, [
                { code: "INVALID_MANIFEST", file: mPath, message: read.err ?? "unreadable pack.json" },
              ]);
            } else {
              const parsed = parsePackManifest(read.content.toString("utf8"), mPath, dirName);
              if ("message" in parsed) {
                manifestIssuesByPack.set(dirName, [
                  { code: "INVALID_MANIFEST", file: mPath, message: parsed.message },
                ]);
              } else {
                allManifests.set(dirName, { manifest: parsed, path: mPath });
              }
            }
          }
        } catch (e) {
          manifestIssuesByPack.set(dirName, [
            { code: "INVALID_MANIFEST", file: mPath, message: e instanceof Error ? e.message : String(e) },
          ]);
        }
      }
      for (const file of readdirSync(dir).sort()) {
        if (!file.endsWith(".md")) continue;
        const full = join(dir, file);
        try {
          const fSt = lstatSync(full);
          if (!fSt.isFile() || fSt.isSymbolicLink()) continue;
          const read = readBounded(full, MAX_PACK_MD_BYTES);
          if (!read.content) continue;
          const text = read.content.toString("utf8");
          if (isFlowFile(text)) {
            const parsed = inspectFlow(text, full, "pack", true);
            if (!("message" in parsed)) allPackFlows.push(parsed.flow);
          }
        } catch {
          // caught per-pack below
        }
      }
    }
  }

  const invalidSet = new Set<string>(manifestIssuesByPack.keys());
  const depValidation = validatePackDependencies(allManifests, allPresentPacks, reflexVersion, invalidSet);
  const flowRoots = allPackFlows.filter((f) => f.steps.some((s) => s.run)).map((f) => `pack/${f.id}`);
  const flowReports = flowRoots.length > 0 ? checkFlowInventory(allPackFlows, flowRoots) : new Map();

  for (const name of targets) {
    const issues: RegistryIssue[] = [];
    const entry = registry.packs[name];
    if (!entry) {
      const issue: RegistryIssue = {
        code: "PACK_NOT_FOUND",
        message: `Pack "${name}" is not registered in ${registryPathOf(home)}`,
        hint: 'Run "reflex pack list" to see installed packs.',
      };
      issues.push(issue);
      allIssues.push(issue);
      verified.push({
        name,
        status: "failed",
        filesChecked: 0,
        rulesChecked: 0,
        flowsChecked: 0,
        corpusChecked: 0,
        issues,
      });
      continue;
    }

    const packDir = join(packsRoot, name);
    let packDirOk = false;
    try {
      const st = lstatSync(packDir);
      if (st.isSymbolicLink()) {
        issues.push({ code: "SYMLINK_REFUSED", file: packDir, message: `Pack directory is a symlink: ${packDir}` });
      } else if (!st.isDirectory()) {
        issues.push({ code: "MISSING_PACK", file: packDir, message: `Pack path is not a directory: ${packDir}` });
      } else {
        packDirOk = true;
      }
    } catch {
      issues.push({ code: "MISSING_PACK", file: packDir, message: `Installed pack directory is missing: ${packDir}` });
    }

    let filesChecked = 0;
    let rulesChecked = 0;
    let flowsChecked = 0;
    let corpusChecked = 0;
    const diskFiles = new Map<string, Buffer>();
    const diskReflexesForCorpus: Reflex[] = [];

    if (packDirOk) {
      for (const [rel, prov] of Object.entries(entry.files)) {
        const fPath = join(packDir, ...rel.split("/"));
        let fSt;
        try {
          fSt = lstatSync(fPath);
        } catch {
          issues.push({
            code: "MISSING_FILE",
            file: fPath,
            message: `Missing installed pack file: ${name}/${rel}`,
          });
          continue;
        }
        if (fSt.isSymbolicLink() || !fSt.isFile()) {
          issues.push({
            code: "SYMLINK_REFUSED",
            file: fPath,
            message: `Installed pack file is a symlink or non-regular file: ${name}/${rel}`,
          });
          continue;
        }
        const cap = rel.endsWith(".jsonl") ? MAX_CORPUS_BYTES : MAX_PACK_MD_BYTES;
        const read = readBounded(fPath, cap);
        if (read.err || !read.content) {
          issues.push({ code: "PACK_READ_ERROR", file: fPath, message: read.err ?? `Unreadable file ${fPath}` });
          continue;
        }
        filesChecked++;
        diskFiles.set(rel, read.content);
        const actualSha = sha256Bytes(read.content);
        if (actualSha !== prov.localSha256) {
          issues.push({
            code: "HASH_MISMATCH",
            file: fPath,
            message: `File modified or tampered (${name}/${rel}): expected ${prov.localSha256}, got ${actualSha}`,
          });
        }
      }

      const mIssues = manifestIssuesByPack.get(name);
      if (mIssues) issues.push(...mIssues);

      for (const e of depValidation.errors) {
        const firstSeg = e.path.split(/[\\/]/)[0];
        if (firstSeg === name || e.path === join(packDir, "pack.json")) {
          issues.push({ code: "DEPENDENCY_ERROR", file: e.path, message: e.message });
        }
      }

      for (const file of readdirSync(packDir).sort()) {
        if (!file.endsWith(".md")) continue;
        const full = join(packDir, file);
        const buf = diskFiles.get(file) ?? (() => {
          try {
            const s = lstatSync(full);
            if (!s.isFile() || s.isSymbolicLink()) return undefined;
            return readBounded(full, MAX_PACK_MD_BYTES).content;
          } catch {
            return undefined;
          }
        })();
        if (!buf) continue;
        const text = buf.toString("utf8");
        if (isFlowFile(text)) {
          flowsChecked++;
          const parsed = inspectFlow(text, full, "pack", true);
          if ("message" in parsed) {
            issues.push({ code: "FLOW_PARSE_ERROR", file: full, message: parsed.message });
          } else {
            if (entry.thirdParty && parsed.flow.state !== "shadow") {
              issues.push({
                code: "QUARANTINE_VIOLATION",
                file: full,
                message: `Third-party flow "${name}/${file}" is not in state: shadow`,
              });
            }
            if (parsed.flow.steps.some((s) => s.run)) {
              const rep = flowReports.get(`pack/${parsed.flow.id}`);
              if (rep) {
                for (const err of rep.errors) {
                  issues.push({ code: `FLOW_${err.code}`, file: full, message: `${err.code} ${err.message}` });
                }
              }
            } else if (!parsed.flow.params?.length) {
              const rep = checkFlow(parsed.flow);
              for (const err of rep.errors) {
                issues.push({ code: `FLOW_${err.code}`, file: full, message: `${err.code} ${err.message}` });
              }
            }
          }
        } else {
          rulesChecked++;
          const parsed = parseReflex(text, full, "pack");
          if ("message" in parsed) {
            issues.push({ code: "RULE_PARSE_ERROR", file: full, message: parsed.message });
          } else {
            if (entry.thirdParty && parsed.state !== "shadow") {
              issues.push({
                code: "QUARANTINE_VIOLATION",
                file: full,
                message: `Third-party rule "${name}/${file}" is not in state: shadow`,
              });
            }
            const prov = entry.files[file];
            if (prov?.shadowForced) {
              diskReflexesForCorpus.push({ ...parsed, state: "active" });
            } else {
              diskReflexesForCorpus.push(parsed);
            }
          }
        }
      }

      const manifestEntry = allManifests.get(name)?.manifest;
      if (manifestEntry?.corpus) {
        try {
          const res = verifyPackCorpus(name, manifestEntry.corpus, diskFiles, diskReflexesForCorpus);
          corpusChecked = res.count;
        } catch (e) {
          if (e instanceof RegistryError) {
            issues.push(...e.issues);
          } else {
            issues.push({ code: "CORPUS_FAILED", message: e instanceof Error ? e.message : String(e) });
          }
        }
      }
    }

    allIssues.push(...issues);
    verified.push({
      name,
      version: entry.version,
      status: issues.length === 0 ? "ok" : "failed",
      filesChecked,
      rulesChecked,
      flowsChecked,
      corpusChecked,
      issues,
    });
  }

  return {
    ok: allIssues.length === 0,
    verified,
    issues: allIssues,
  };
}

function canPrunePackDir(rootDir: string, curDir: string, removedSet: ReadonlySet<string>): boolean {
  let entries: string[];
  try {
    entries = readdirSync(curDir);
  } catch {
    return false;
  }
  for (const name of entries) {
    const child = join(curDir, name);
    let st;
    try {
      st = lstatSync(child);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) return false;
    if (st.isDirectory()) {
      if (!canPrunePackDir(rootDir, child, removedSet)) return false;
    } else if (st.isFile()) {
      const rel = normalizeSlash(relative(rootDir, child));
      if (!removedSet.has(rel)) return false;
    } else {
      return false;
    }
  }
  return true;
}

function pruneEmptyDirs(rootDir: string, curDir: string): boolean {
  let entries: string[];
  try {
    entries = readdirSync(curDir);
  } catch {
    return false;
  }
  for (const name of entries) {
    const child = join(curDir, name);
    try {
      const st = lstatSync(child);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        pruneEmptyDirs(rootDir, child);
      }
    } catch {
      // ignore
    }
  }
  try {
    if (readdirSync(curDir).length === 0) {
      rmdirSync(curDir);
      return curDir === rootDir;
    }
  } catch {
    // ignore
  }
  return false;
}

export function removePacks(
  home: string,
  names: readonly string[],
  opts: { dryRun?: boolean } = {},
): PackRemoveResult {
  const dryRun = opts.dryRun === true;
  const targets = [...new Set(names)];
  if (targets.length === 0) {
    throw new RegistryError(2, {
      code: "MISSING_ARGUMENT",
      message: "Missing pack name(s) to remove",
      hint: "Usage: reflex pack remove <name...> [--dry-run] [--yes] [--json]",
    });
  }

  const execute = (registry: RegistryIndexV1): PackRemoveResult => {
    const packsRoot = join(home, "packs");
    if (existsSync(packsRoot)) assertNotSymlink(packsRoot, "packs directory");

    const results: PackRemoveItemResult[] = [];
    for (const name of targets) {
      if (!PACK_NAME_RE.test(name)) {
        throw new RegistryError(2, {
          code: "INVALID_ARGUMENT",
          message: `Invalid pack name "${name}"`,
        });
      }
      const entry = registry.packs[name];
      if (!entry) {
        const unmanagedDir = join(packsRoot, name);
        if (existsSync(unmanagedDir)) {
          throw new RegistryError(1, {
            code: "UNMANAGED_PACK",
            file: unmanagedDir,
            message: `Pack "${name}" is not managed by registry.json; refusing to delete untracked files`,
          });
        }
        throw new RegistryError(1, {
          code: "PACK_NOT_FOUND",
          message: `Pack "${name}" is not installed`,
          hint: 'Run "reflex pack list" to view installed packs.',
        });
      }

      const packDir = join(packsRoot, name);
      if (existsSync(packDir)) assertNotSymlink(packDir, `pack directory "${name}"`);

      const removedFiles: string[] = [];
      const preservedFiles: string[] = [];
      const missingFiles: string[] = [];

      for (const rel of Object.keys(entry.files).sort()) {
        const prov = entry.files[rel]!;
        const fullPath = join(packDir, ...rel.split("/"));
        let st;
        try {
          st = lstatSync(fullPath);
        } catch {
          missingFiles.push(rel);
          continue;
        }
        if (st.isSymbolicLink() || !st.isFile()) {
          preservedFiles.push(rel);
          continue;
        }
        const diskSha = sha256Bytes(readFileSync(fullPath));
        if (prov.writtenSha256s.includes(diskSha)) {
          removedFiles.push(rel);
          if (!dryRun) {
            rmSync(fullPath, { force: true });
          }
        } else {
          preservedFiles.push(rel);
        }
      }

      let directoryRemoved = false;
      if (!dryRun) {
        if (existsSync(packDir)) {
          directoryRemoved = pruneEmptyDirs(packDir, packDir);
        }
        delete registry.packs[name];
      } else {
        directoryRemoved = existsSync(packDir) && canPrunePackDir(packDir, packDir, new Set(removedFiles));
      }

      results.push({
        name,
        removedFiles,
        preservedFiles,
        missingFiles,
        directoryRemoved,
      });
    }

    if (!dryRun) {
      atomicHomeWrite(registryPathOf(home), serializeRegistry(registry));
    }

    return {
      dryRun,
      removed: results,
      registryPath: registryPathOf(home),
    };
  };

  if (dryRun) {
    const registry = loadRegistryStrict(home);
    return execute(registry);
  }
  return withRegistryLock(home, () => execute(loadRegistryStrict(home)));
}
