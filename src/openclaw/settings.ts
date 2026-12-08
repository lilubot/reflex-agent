// Safe, idempotent OpenClaw extension installer & uninstaller (openclaw.plugin.json, package.json, ESM runtime).
// Zero runtime dependencies: Node builtins and ../hooks/config-fs.ts only.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertSafeDir,
  assertSafeFile,
  ConfigFsError,
  DEFAULT_TEXT_FORMAT,
  detectTextFormat,
  filesDiffer,
  formatUnifiedDiff,
  serializeJsonWithFormat,
  writeRawBackup,
  atomicWriteBytes,
  type ConfigFsErrorCode,
  type TextFormat,
} from "../hooks/config-fs.ts";
import { resolveOsHome } from "../hooks/constants.ts";

export type OpenClawSettingsErrorCode =
  | ConfigFsErrorCode
  | "MISSING_DIST_BUNDLE";

export interface OpenClawInstallOptions {
  /** Exact extension directory (overrides openclawDir / OPENCLAW_STATE_DIR / OPENCLAW_HOME). */
  extDir?: string;
  /** Override ~/.openclaw state directory (defaults to OPENCLAW_STATE_DIR, <OPENCLAW_HOME>/.openclaw, or <osHome>/.openclaw). */
  openclawDir?: string;
  /** Environment override for OPENCLAW_STATE_DIR / OPENCLAW_HOME / HOME / USERPROFILE. */
  env?: NodeJS.ProcessEnv;
  /** Built dist directory containing reflex-openclaw.js, chunk-*.js, hosts.json. */
  distDir?: string;
  /** Preview changes without creating directories or writing files. */
  dryRun?: boolean;
  /** Clock seam for deterministic backup filenames in tests. */
  now?: () => Date | number;
  id?: string;
  name?: string;
  version?: string;
  description?: string;
  packageName?: string;
}

export type OpenClawInstallResult =
  | {
      ok: true;
      action: "install" | "uninstall";
      path: string;
      pluginPath: string;
      packagePath: string;
      scriptPath: string;
      changed: boolean;
      dryRun: boolean;
      chunks: string[];
      staleChunks: string[];
      backupPaths?: string[];
      diff: string;
    }
  | {
      ok: false;
      action: "install" | "uninstall";
      path: string;
      pluginPath: string;
      packagePath: string;
      scriptPath: string;
      changed: false;
      dryRun: boolean;
      code: OpenClawSettingsErrorCode;
      error: string;
      diff: string;
    };

/**
 * Resolve OpenClaw state directory (`~/.openclaw`), matching OpenClaw's `resolveStateDir`:
 * `OPENCLAW_STATE_DIR` (direct) -> `<OPENCLAW_HOME>/.openclaw` -> `<resolveOsHome(env)>/.openclaw`.
 */
export function openclawHome(env: NodeJS.ProcessEnv = process.env): string {
  const stateDir = env.OPENCLAW_STATE_DIR?.trim();
  if (stateDir) return resolve(stateDir);
  const ocHome = env.OPENCLAW_HOME?.trim();
  if (ocHome) return join(resolve(ocHome), ".openclaw");
  return join(resolveOsHome(env), ".openclaw");
}

/** Resolve OpenClaw Reflex extension directory (`<openclawHome>/extensions/reflex`). */
export function openclawExtDir(home = openclawHome()): string {
  return join(resolve(home), "extensions", "reflex");
}

function defaultDistDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  if (existsSync(join(here, "reflex-openclaw.js")) || existsSync(join(here, "hosts.json"))) {
    return here;
  }
  const fromSrc = resolve(here, "..", "..", "dist");
  if (existsSync(fromSrc)) return fromSrc;
  return here;
}

/** Build the `openclaw.plugin.json` manifest object with strict configSchema. */
export function openclawPluginManifest(opts?: {
  id?: string;
  name?: string;
  version?: string;
  description?: string;
}): Record<string, unknown> {
  return {
    id: opts?.id ?? "reflex",
    name: opts?.name ?? "Reflex",
    version: opts?.version ?? "0.3.0",
    description:
      opts?.description ??
      "Reflex — evidence-backed behavioral guardrails and deterministic workflows for coding agents.",
    configSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        home: { type: "string", description: "Optional REFLEX_HOME override." },
        kind: { type: "string", description: "Optional Reflex agent role/kind override." },
      },
    },
  };
}

/** Build the `package.json` manifest object for the standalone OpenClaw ESM extension. */
export function openclawPackageJson(opts?: {
  packageName?: string;
  version?: string;
}): Record<string, unknown> {
  return {
    name: opts?.packageName ?? "reflex-openclaw",
    version: opts?.version ?? "0.3.0",
    private: true,
    type: "module",
    main: "./reflex-openclaw.js",
    openclaw: {
      extensions: ["./reflex-openclaw.js"],
    },
  };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const ARTIFACTS_FILE = ".reflex-artifacts.json";
const ARTIFACTS_SCHEMA = "reflex.openclaw.artifacts.v1";
const CHUNK_NAME_RE = /^chunk-[^/\\]+\.js$/;

function readChunkImportsFromFile(filePath: string): string[] {
  const text = readFileSync(filePath, "utf8");
  const found: string[] = [];
  for (const m of text.matchAll(/["']\.\/(chunk-[^"'/\\]+\.js)["']/g)) {
    const name = m[1];
    if (name && CHUNK_NAME_RE.test(name)) found.push(name);
  }
  return found;
}

/**
 * Determine which `chunk-*.js` files in `targetDir` were installed by Reflex.
 * Uses the recorded `.reflex-artifacts.json` inventory when present; for legacy installs
 * created before inventory tracking, walks static `./chunk-*.js` imports from `reflex-openclaw.js`
 * so unrelated user files (e.g. `chunk-helper.js`) are never touched.
 */
function readOwnedChunks(targetDir: string, scriptPath: string, inventoryPath: string): string[] {
  assertSafeFile(inventoryPath);
  if (existsSync(inventoryPath)) {
    let raw: string;
    try {
      raw = readFileSync(inventoryPath, "utf8");
    } catch (e) {
      throw new ConfigFsError(
        "READ_ERROR",
        inventoryPath,
        `Failed to read ${inventoryPath}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new ConfigFsError(
        "MALFORMED_JSON",
        inventoryPath,
        `Malformed JSON in ${inventoryPath}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.chunks)) {
      throw new ConfigFsError(
        "INVALID_ROOT",
        inventoryPath,
        `Invalid artifact inventory in ${inventoryPath}: expected { chunks: string[] }`,
      );
    }
    const owned = new Set<string>();
    for (const item of parsed.chunks) {
      if (typeof item === "string" && CHUNK_NAME_RE.test(item) && existsSync(join(targetDir, item))) {
        owned.add(item);
      }
    }
    return [...owned].sort();
  }

  if (!existsSync(scriptPath)) return [];
  const owned = new Set<string>();
  const queue: string[] = [];
  try {
    for (const name of readChunkImportsFromFile(scriptPath)) queue.push(name);
  } catch {
    return [];
  }
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (owned.has(name)) continue;
    const chunkPath = join(targetDir, name);
    if (!existsSync(chunkPath)) continue;
    assertSafeFile(chunkPath);
    owned.add(name);
    try {
      for (const nested of readChunkImportsFromFile(chunkPath)) {
        if (!owned.has(nested)) queue.push(nested);
      }
    } catch {
      // ignore unreadable nested chunk during legacy discovery
    }
  }
  return [...owned].sort();
}

function serializeInventory(chunks: readonly string[]): Buffer {
  return Buffer.from(`${JSON.stringify({ schema: ARTIFACTS_SCHEMA, chunks: [...chunks].sort() }, null, 2)}\n`, "utf8");
}

function readExistingJson(
  filePath: string,
  expected: Record<string, unknown>,
): {
  exists: boolean;
  beforeBytes?: Buffer;
  beforeText: string;
  afterText: string;
  fileMode: number;
  changed: boolean;
  diff: string;
} {
  if (!existsSync(filePath)) {
    const afterText = serializeJsonWithFormat(expected, DEFAULT_TEXT_FORMAT);
    return {
      exists: false,
      beforeText: "",
      afterText,
      fileMode: 0o644,
      changed: true,
      diff: formatUnifiedDiff("", afterText, filePath),
    };
  }

  let beforeBytes: Buffer;
  let fileMode = 0o644;
  try {
    beforeBytes = readFileSync(filePath);
    fileMode = statSync(filePath).mode & 0o777;
  } catch (e) {
    throw new ConfigFsError(
      "READ_ERROR",
      filePath,
      `Failed to read ${filePath}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  const beforeText = beforeBytes.toString("utf8");
  const { body, fmt }: { body: string; fmt: TextFormat } = detectTextFormat(beforeText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (e) {
    throw new ConfigFsError(
      "MALFORMED_JSON",
      filePath,
      `Malformed JSON in ${filePath}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new ConfigFsError("INVALID_ROOT", filePath, `Invalid root in ${filePath}: expected a JSON object`);
  }

  const afterText = serializeJsonWithFormat(expected, fmt);
  const changed = beforeText !== afterText;
  const diffBefore = fmt.hasBom && beforeText.startsWith("\uFEFF") ? beforeText.slice(1) : beforeText;
  const diffAfter = fmt.hasBom && afterText.startsWith("\uFEFF") ? afterText.slice(1) : afterText;
  return {
    exists: true,
    beforeBytes,
    beforeText,
    afterText,
    fileMode,
    changed,
    diff: changed ? formatUnifiedDiff(diffBefore, diffAfter, filePath) : "",
  };
}

function resolveExtTarget(opts?: OpenClawInstallOptions): {
  parentStateDir?: string;
  stateDir?: string;
  dir: string;
  pluginPath: string;
  packagePath: string;
  scriptPath: string;
  hostsPath: string;
  inventoryPath: string;
  dist: string;
  dryRun: boolean;
} {
  const env = opts?.env ?? process.env;
  const stateDir = opts?.extDir
    ? undefined
    : opts?.openclawDir
      ? resolve(opts.openclawDir)
      : openclawHome(env);
  const parentStateDir =
    !opts?.extDir && !opts?.openclawDir && !env.OPENCLAW_STATE_DIR?.trim() && env.OPENCLAW_HOME?.trim()
      ? resolve(env.OPENCLAW_HOME.trim())
      : undefined;
  const dir = opts?.extDir ? resolve(opts.extDir) : openclawExtDir(stateDir!);
  return {
    ...(parentStateDir !== undefined ? { parentStateDir } : {}),
    ...(stateDir !== undefined ? { stateDir } : {}),
    dir,
    pluginPath: join(dir, "openclaw.plugin.json"),
    packagePath: join(dir, "package.json"),
    scriptPath: join(dir, "reflex-openclaw.js"),
    hostsPath: join(dir, "hosts.json"),
    inventoryPath: join(dir, ARTIFACTS_FILE),
    dist: opts?.distDir ? resolve(opts.distDir) : defaultDistDir(),
    dryRun: opts?.dryRun === true,
  };
}

function failResult(
  action: "install" | "uninstall",
  target: ReturnType<typeof resolveExtTarget>,
  code: OpenClawSettingsErrorCode,
  error: string,
  failingPath?: string,
): OpenClawInstallResult {
  return {
    ok: false,
    action,
    path: failingPath ?? target.dir,
    pluginPath: target.pluginPath,
    packagePath: target.packagePath,
    scriptPath: target.scriptPath,
    changed: false,
    dryRun: target.dryRun,
    code,
    error,
    diff: "",
  };
}

/**
 * Install the self-contained OpenClaw Reflex extension (`openclaw.plugin.json`, `package.json`,
 * `reflex-openclaw.js`, `chunk-*.js`, `hosts.json`) with symlink checks, stale-chunk pruning, and `dryRun`.
 */
export function installOpenClawPlugin(opts?: OpenClawInstallOptions): OpenClawInstallResult {
  const target = resolveExtTarget(opts);

  try {
    if (target.parentStateDir) assertSafeDir(target.parentStateDir);
    if (target.stateDir) assertSafeDir(target.stateDir);
    assertSafeDir(dirname(target.dir));
    assertSafeDir(target.dir);
    assertSafeFile(target.pluginPath);
    assertSafeFile(target.packagePath);
    assertSafeFile(target.scriptPath);
    assertSafeFile(target.hostsPath);
    assertSafeFile(target.inventoryPath);

    const srcBundle = join(target.dist, "reflex-openclaw.js");
    if (!existsSync(srcBundle)) {
      return failResult(
        "install",
        target,
        "MISSING_DIST_BUNDLE",
        `Built OpenClaw bundle not found: ${srcBundle}`,
        srcBundle,
      );
    }
    assertSafeFile(srcBundle);

    const chunks = readdirSync(target.dist)
      .filter((f) => CHUNK_NAME_RE.test(f))
      .sort();
    const ownedChunks = existsSync(target.dir)
      ? readOwnedChunks(target.dir, target.scriptPath, target.inventoryPath)
      : [];
    const staleChunks = ownedChunks.filter((f) => !chunks.includes(f)).sort();

    for (const chunk of chunks) {
      assertSafeFile(join(target.dist, chunk));
      assertSafeFile(join(target.dir, chunk));
    }
    for (const stale of staleChunks) {
      assertSafeFile(join(target.dir, stale));
    }

    const srcHosts = join(target.dist, "hosts.json");
    const hasHosts = existsSync(srcHosts);
    if (hasHosts) assertSafeFile(srcHosts);

    const manifestPlan = readExistingJson(target.pluginPath, openclawPluginManifest(opts));
    const packagePlan = readExistingJson(target.packagePath, openclawPackageJson(opts));

    const bundleChanged = filesDiffer(srcBundle, target.scriptPath);
    const changedChunks = chunks.filter((c) => filesDiffer(join(target.dist, c), join(target.dir, c)));
    const chunksChanged = staleChunks.length > 0 || changedChunks.length > 0;
    const hostsChanged = hasHosts && filesDiffer(srcHosts, target.hostsPath);
    const changed = manifestPlan.changed || packagePlan.changed || bundleChanged || chunksChanged || hostsChanged;

    const diffParts = [manifestPlan.diff, packagePlan.diff].filter(Boolean);
    if (bundleChanged) {
      diffParts.push(`--- ${existsSync(target.scriptPath) ? target.scriptPath : "/dev/null"}\n+++ ${target.scriptPath}\n`);
    }
    for (const chunk of changedChunks) {
      const destChunk = join(target.dir, chunk);
      diffParts.push(`--- ${existsSync(destChunk) ? destChunk : "/dev/null"}\n+++ ${destChunk}\n`);
    }
    if (hostsChanged) {
      diffParts.push(`--- ${existsSync(target.hostsPath) ? target.hostsPath : "/dev/null"}\n+++ ${target.hostsPath}\n`);
    }
    for (const stale of staleChunks) {
      diffParts.push(`--- ${join(target.dir, stale)}\n+++ /dev/null\n`);
    }
    const diff = diffParts.join("");

    if (target.dryRun || !changed) {
      return {
        ok: true,
        action: "install",
        path: target.dir,
        pluginPath: target.pluginPath,
        packagePath: target.packagePath,
        scriptPath: target.scriptPath,
        changed,
        dryRun: target.dryRun,
        chunks,
        staleChunks,
        diff,
      };
    }

    // Read all new artifacts and pre-existing bytes before mutating disk so failures leave the old generation intact.
    const stagedChunks = changedChunks.map((chunk) => {
      const dest = join(target.dir, chunk);
      const existed = existsSync(dest);
      return {
        dest,
        bytes: readFileSync(join(target.dist, chunk)),
        beforeBytes: existed ? readFileSync(dest) : undefined,
        mode: existed ? statSync(dest).mode & 0o777 : 0o644,
      };
    });
    const stagedHosts = hostsChanged
      ? {
          bytes: readFileSync(srcHosts),
          beforeBytes: existsSync(target.hostsPath) ? readFileSync(target.hostsPath) : undefined,
          mode: existsSync(target.hostsPath) ? statSync(target.hostsPath).mode & 0o777 : 0o644,
        }
      : undefined;
    const stagedBundle = bundleChanged
      ? {
          bytes: readFileSync(srcBundle),
          beforeBytes: existsSync(target.scriptPath) ? readFileSync(target.scriptPath) : undefined,
          mode: existsSync(target.scriptPath) ? statSync(target.scriptPath).mode & 0o777 : 0o644,
        }
      : undefined;

    mkdirSync(target.dir, { recursive: true });
    const backupPaths: string[] = [];
    const rollbackEntries: Array<{
      path: string;
      beforeBytes?: Buffer;
      mode: number;
      backupPath?: string;
    }> = [];

    try {
      // 1. Stage dependencies first so the old generation remains loadable while staging.
      for (const item of stagedChunks) {
        atomicWriteBytes(item.dest, item.bytes, item.mode);
        rollbackEntries.push({ path: item.dest, beforeBytes: item.beforeBytes, mode: item.mode });
      }
      if (stagedHosts) {
        atomicWriteBytes(target.hostsPath, stagedHosts.bytes, stagedHosts.mode);
        rollbackEntries.push({
          path: target.hostsPath,
          beforeBytes: stagedHosts.beforeBytes,
          mode: stagedHosts.mode,
        });
      }

      // 2. Switch the installed entry bundle and manifests once dependencies are on disk.
      if (stagedBundle) {
        atomicWriteBytes(target.scriptPath, stagedBundle.bytes, stagedBundle.mode);
        rollbackEntries.push({
          path: target.scriptPath,
          beforeBytes: stagedBundle.beforeBytes,
          mode: stagedBundle.mode,
        });
      }

      if (manifestPlan.changed) {
        let backupPath: string | undefined;
        if (manifestPlan.beforeBytes !== undefined) {
          backupPath = writeRawBackup(target.pluginPath, manifestPlan.beforeBytes, manifestPlan.fileMode, opts?.now);
          backupPaths.push(backupPath);
        }
        try {
          atomicWriteBytes(target.pluginPath, Buffer.from(manifestPlan.afterText, "utf8"), manifestPlan.fileMode);
        } catch (err) {
          if (backupPath) {
            try {
              rmSync(backupPath, { force: true });
            } catch {
              // best-effort cleanup of unused backup
            }
          }
          throw err;
        }
        rollbackEntries.push({
          path: target.pluginPath,
          beforeBytes: manifestPlan.beforeBytes,
          mode: manifestPlan.fileMode,
          ...(backupPath !== undefined ? { backupPath } : {}),
        });
      }

      if (packagePlan.changed) {
        let backupPath: string | undefined;
        if (packagePlan.beforeBytes !== undefined) {
          backupPath = writeRawBackup(target.packagePath, packagePlan.beforeBytes, packagePlan.fileMode, opts?.now);
          backupPaths.push(backupPath);
        }
        try {
          atomicWriteBytes(target.packagePath, Buffer.from(packagePlan.afterText, "utf8"), packagePlan.fileMode);
        } catch (err) {
          if (backupPath) {
            try {
              rmSync(backupPath, { force: true });
            } catch {
              // best-effort cleanup of unused backup
            }
          }
          throw err;
        }
        rollbackEntries.push({
          path: target.packagePath,
          beforeBytes: packagePlan.beforeBytes,
          mode: packagePlan.fileMode,
          ...(backupPath !== undefined ? { backupPath } : {}),
        });
      }
    } catch (writeErr) {
      // Roll back staged/switched writes in reverse order; old owned chunks were never deleted.
      for (let i = rollbackEntries.length - 1; i >= 0; i--) {
        const entry = rollbackEntries[i]!;
        if (entry.beforeBytes !== undefined) {
          try {
            atomicWriteBytes(entry.path, entry.beforeBytes, entry.mode);
            if (entry.backupPath) rmSync(entry.backupPath, { force: true });
          } catch {
            // Keep entry.backupPath if restoration fails.
          }
        } else {
          try {
            rmSync(entry.path, { force: true });
          } catch {
            // best-effort rollback
          }
        }
      }
      throw writeErr;
    }

    // 3. Only after the new generation is live, prune retired chunks owned by the old generation
    //    and update the installed artifact inventory.
    const remainingOwned = new Set<string>(chunks);
    for (const stale of staleChunks) {
      try {
        rmSync(join(target.dir, stale), { force: true });
      } catch {
        remainingOwned.add(stale);
      }
    }
    atomicWriteBytes(target.inventoryPath, serializeInventory([...remainingOwned]), 0o644);

    return {
      ok: true,
      action: "install",
      path: target.dir,
      pluginPath: target.pluginPath,
      packagePath: target.packagePath,
      scriptPath: target.scriptPath,
      changed: true,
      dryRun: false,
      chunks,
      staleChunks,
      ...(backupPaths.length > 0 ? { backupPaths } : {}),
      diff,
    };
  } catch (e) {
    if (e instanceof ConfigFsError) {
      return failResult("install", target, e.code, e.message, e.path);
    }
    return failResult(
      "install",
      target,
      "WRITE_ERROR",
      `Failed to install OpenClaw plugin in ${target.dir}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/**
 * Safely uninstall Reflex OpenClaw artifacts (`openclaw.plugin.json`, `package.json`,
 * `reflex-openclaw.js`, Reflex-installed `chunk-*.js`, `hosts.json`) without symlink traversal, preserving unrelated files.
 */
export function uninstallOpenClawPlugin(opts?: OpenClawInstallOptions): OpenClawInstallResult {
  const target = resolveExtTarget(opts);

  try {
    if (target.parentStateDir) assertSafeDir(target.parentStateDir);
    if (target.stateDir) assertSafeDir(target.stateDir);
    assertSafeDir(dirname(target.dir));
    assertSafeDir(target.dir);

    if (!existsSync(target.dir)) {
      return {
        ok: true,
        action: "uninstall",
        path: target.dir,
        pluginPath: target.pluginPath,
        packagePath: target.packagePath,
        scriptPath: target.scriptPath,
        changed: false,
        dryRun: target.dryRun,
        chunks: [],
        staleChunks: [],
        diff: "",
      };
    }

    const ownedChunks = readOwnedChunks(target.dir, target.scriptPath, target.inventoryPath);

    const candidates = [
      target.pluginPath,
      target.packagePath,
      target.scriptPath,
      target.hostsPath,
      ...ownedChunks.map((c) => join(target.dir, c)),
      target.inventoryPath,
    ];

    for (const filePath of candidates) {
      assertSafeFile(filePath);
    }

    const present = candidates.filter((p) => existsSync(p));
    const changed = present.length > 0;
    const diff = present.map((p) => `--- ${p}\n+++ /dev/null\n`).join("");

    if (!target.dryRun && changed) {
      for (const filePath of present) {
        rmSync(filePath, { force: true });
      }
      try {
        if (readdirSync(target.dir).length === 0) {
          rmdirSync(target.dir);
        }
      } catch {
        // leave non-empty dir or ignore cleanup error
      }
    }

    return {
      ok: true,
      action: "uninstall",
      path: target.dir,
      pluginPath: target.pluginPath,
      packagePath: target.packagePath,
      scriptPath: target.scriptPath,
      changed,
      dryRun: target.dryRun,
      chunks: [],
      staleChunks: ownedChunks,
      diff,
    };
  } catch (e) {
    if (e instanceof ConfigFsError) {
      return failResult("uninstall", target, e.code, e.message, e.path);
    }
    return failResult(
      "uninstall",
      target,
      "WRITE_ERROR",
      `Failed to uninstall OpenClaw plugin in ${target.dir}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
