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
  dir: string;
  pluginPath: string;
  packagePath: string;
  scriptPath: string;
  hostsPath: string;
  dist: string;
  dryRun: boolean;
} {
  const dir = opts?.extDir
    ? resolve(opts.extDir)
    : openclawExtDir(opts?.openclawDir ? resolve(opts.openclawDir) : openclawHome(opts?.env));
  return {
    dir,
    pluginPath: join(dir, "openclaw.plugin.json"),
    packagePath: join(dir, "package.json"),
    scriptPath: join(dir, "reflex-openclaw.js"),
    hostsPath: join(dir, "hosts.json"),
    dist: opts?.distDir ? resolve(opts.distDir) : defaultDistDir(),
    dryRun: opts?.dryRun === true,
  };
}

function failResult(
  action: "install" | "uninstall",
  target: ReturnType<typeof resolveExtTarget>,
  code: OpenClawSettingsErrorCode,
  error: string,
): OpenClawInstallResult {
  return {
    ok: false,
    action,
    path: target.dir,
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
    if (opts?.openclawDir) assertSafeDir(resolve(opts.openclawDir));
    assertSafeDir(dirname(target.dir));
    assertSafeDir(target.dir);
    assertSafeFile(target.pluginPath);
    assertSafeFile(target.packagePath);
    assertSafeFile(target.scriptPath);
    assertSafeFile(target.hostsPath);

    const srcBundle = join(target.dist, "reflex-openclaw.js");
    if (!existsSync(srcBundle)) {
      return failResult(
        "install",
        target,
        "MISSING_DIST_BUNDLE",
        `Built OpenClaw bundle not found: ${srcBundle}`,
      );
    }
    assertSafeFile(srcBundle);

    const chunks = readdirSync(target.dist)
      .filter((f) => /^chunk-.*\.js$/.test(f))
      .sort();
    const staleChunks = existsSync(target.dir)
      ? readdirSync(target.dir)
          .filter((f) => /^chunk-.*\.js$/.test(f) && !chunks.includes(f))
          .sort()
      : [];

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
    const chunksChanged =
      staleChunks.length > 0 || chunks.some((c) => filesDiffer(join(target.dist, c), join(target.dir, c)));
    const hostsChanged = hasHosts && filesDiffer(srcHosts, target.hostsPath);
    const changed = manifestPlan.changed || packagePlan.changed || bundleChanged || chunksChanged || hostsChanged;

    const diffParts = [manifestPlan.diff, packagePlan.diff].filter(Boolean);
    if (bundleChanged) {
      diffParts.push(`--- ${existsSync(target.scriptPath) ? target.scriptPath : "/dev/null"}\n+++ ${target.scriptPath}\n`);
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

    mkdirSync(target.dir, { recursive: true });
    const backupPaths: string[] = [];

    if (manifestPlan.changed) {
      if (manifestPlan.beforeBytes !== undefined) {
        backupPaths.push(writeRawBackup(target.pluginPath, manifestPlan.beforeBytes, manifestPlan.fileMode, opts?.now));
      }
      atomicWriteBytes(target.pluginPath, Buffer.from(manifestPlan.afterText, "utf8"), manifestPlan.fileMode);
    }

    if (packagePlan.changed) {
      if (packagePlan.beforeBytes !== undefined) {
        backupPaths.push(writeRawBackup(target.packagePath, packagePlan.beforeBytes, packagePlan.fileMode, opts?.now));
      }
      atomicWriteBytes(target.packagePath, Buffer.from(packagePlan.afterText, "utf8"), packagePlan.fileMode);
    }

    for (const stale of staleChunks) {
      rmSync(join(target.dir, stale), { force: true });
    }

    if (bundleChanged) {
      atomicWriteBytes(target.scriptPath, readFileSync(srcBundle), 0o644);
    }

    for (const chunk of chunks) {
      const srcChunk = join(target.dist, chunk);
      const destChunk = join(target.dir, chunk);
      if (filesDiffer(srcChunk, destChunk)) {
        atomicWriteBytes(destChunk, readFileSync(srcChunk), 0o644);
      }
    }

    if (hostsChanged) {
      atomicWriteBytes(target.hostsPath, readFileSync(srcHosts), 0o644);
    }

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
      return failResult("install", target, e.code, e.message);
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
 * `reflex-openclaw.js`, `chunk-*.js`, `hosts.json`) without symlink traversal, preserving unrelated files.
 */
export function uninstallOpenClawPlugin(opts?: OpenClawInstallOptions): OpenClawInstallResult {
  const target = resolveExtTarget(opts);

  try {
    if (opts?.openclawDir) assertSafeDir(resolve(opts.openclawDir));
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

    const existingChunks = readdirSync(target.dir)
      .filter((f) => /^chunk-.*\.js$/.test(f))
      .sort();

    const candidates = [
      target.pluginPath,
      target.packagePath,
      target.scriptPath,
      target.hostsPath,
      ...existingChunks.map((c) => join(target.dir, c)),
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
      staleChunks: existingChunks,
      diff,
    };
  } catch (e) {
    if (e instanceof ConfigFsError) {
      return failResult("uninstall", target, e.code, e.message);
    }
    return failResult(
      "uninstall",
      target,
      "WRITE_ERROR",
      `Failed to uninstall OpenClaw plugin in ${target.dir}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
