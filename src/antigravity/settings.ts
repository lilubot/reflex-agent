// Safe, idempotent Antigravity plugin installer/uninstaller (plugin.json, hooks.json, optional skills/reflex/SKILL.md).
// Zero runtime dependencies: Node builtins, ../hooks/constants.ts, and ../hooks/config-fs.ts only.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  atomicWriteBytes,
  assertSafeDir,
  assertSafeFile,
  ConfigFsError,
  DEFAULT_TEXT_FORMAT,
  detectTextFormat,
  formatUnifiedDiff,
  serializeJsonWithFormat,
  writeRawBackup,
  type ConfigFsErrorCode,
  type TextFormat,
} from "../hooks/config-fs.ts";
import { installedCodexScript, reflexHome, resolveOsHome } from "../hooks/constants.ts";
import { ANTIGRAVITY_HOOK_EVENTS, type AntigravityHookEvent } from "./adapter.ts";

export { ANTIGRAVITY_HOOK_EVENTS, type AntigravityHookEvent };

export type AntigravitySettingsErrorCode = ConfigFsErrorCode | "INVALID_HOOKS" | "PLUGIN_ERROR";

export interface AntigravityHookCommand {
  type: "command";
  command: string;
  timeout: number;
}

export interface AntigravityHookGroup {
  matcher: string;
  hooks: AntigravityHookCommand[];
}

export interface AntigravityInstallOptions {
  /** Explicit plugin directory (overrides configDir, local, and dir/root). */
  pluginDir?: string;
  /** Standalone `--plugin --dir <out>` root directory (writes directly to `<out>/`). */
  dir?: string;
  /** Alias for `dir`. */
  root?: string;
  /** Antigravity config directory (`~/.gemini/config` or `<repo>/.agents`), writes to `<configDir>/plugins/reflex/`. */
  configDir?: string;
  /** When true, targets `<dir ?? root ?? cwd>/.agents/plugins/reflex/`. */
  local?: boolean;
  /** Path to reflex-hook.js bundle (defaults to installedAntigravityScript()). */
  script?: string;
  /** Alias for `script`. */
  scriptPath?: string;
  /** Optional override for repo `skills/reflex/SKILL.md` path (`null` to omit). */
  skillSourcePath?: string | null;
  /** Preview diff without creating directories, backups, or writing files. */
  dryRun?: boolean;
  /** Environment override for resolving ANTIGRAVITY_CONFIG_DIR / HOME / USERPROFILE. */
  env?: NodeJS.ProcessEnv;
  /** Clock seam for deterministic backup filenames in tests. */
  now?: () => Date | number;
  /** Platform seam for cross-platform command formatting tests. */
  platform?: NodeJS.Platform;
}

export interface AntigravityPluginResult {
  ok: boolean;
  pluginDir: string;
  pluginPath: string;
  hooksPath: string;
  path: string;
  skillPath?: string;
  changed: boolean;
  dryRun: boolean;
  eventsAffected: string[];
  pluginBackupPath?: string;
  hooksBackupPath?: string;
  pluginDiff: string;
  hooksDiff: string;
  diff: string;
  code?: AntigravitySettingsErrorCode;
  error?: string;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Resolve Antigravity config directory, honoring ANTIGRAVITY_CONFIG_DIR, GEMINI_CONFIG,
 * GEMINI_CONFIG_DIR, and HOME/USERPROFILE (via resolveOsHome).
 */
export function antigravityHome(env: NodeJS.ProcessEnv = process.env): string {
  const override =
    env.ANTIGRAVITY_CONFIG_DIR?.trim() ||
    env.GEMINI_CONFIG?.trim() ||
    env.GEMINI_CONFIG_DIR?.trim();
  return override ? resolve(override) : join(resolveOsHome(env), ".gemini", "config");
}

/** Resolve `<configDir>/plugins/reflex` (works for both `~/.gemini/config` and `<repo>/.agents`). */
export function antigravityPluginDir(configDir = antigravityHome()): string {
  return join(resolve(configDir), "plugins", "reflex");
}

/** Resolve project-local `<projectRoot>/.agents/plugins/reflex`. */
export function antigravityLocalPluginDir(projectRoot: string): string {
  return join(resolve(projectRoot), ".agents", "plugins", "reflex");
}

/** Resolve `<pluginDir>/plugin.json`. */
export function antigravityPluginManifestPath(pluginDir: string): string {
  return join(resolve(pluginDir), "plugin.json");
}

/** Resolve `<pluginDir>/hooks.json`. */
export function antigravityHooksPath(pluginDir: string): string {
  return join(resolve(pluginDir), "hooks.json");
}

/** Default installed bundle path under Reflex home: `<home>/runtime/reflex-hook.js`. */
export function installedAntigravityScript(home = reflexHome()): string {
  return installedCodexScript(home);
}

/** Format a Reflex Antigravity hook command string for POSIX sh or Windows cmd.exe. */
export function formatAntigravityHookCommand(
  script: string,
  event: AntigravityHookEvent,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    return `node "${script.replaceAll('"', '\\"')}" --host antigravity hook ${event}`;
  }
  return `node '${script.replaceAll("'", "'\\''")}' --host antigravity hook ${event}`;
}

/** Build the Antigravity `plugin.json` manifest object (SPEC §4.3). */
export function antigravityPluginManifest(opts?: {
  name?: string;
  displayName?: string;
  version?: string;
  description?: string;
  license?: string;
  keywords?: readonly string[];
}): Record<string, unknown> {
  return {
    $schema: "https://antigravity.google/schemas/v1/plugin.json",
    name: opts?.name ?? "reflex",
    displayName: opts?.displayName ?? "Reflex",
    version: opts?.version ?? "0.3.0",
    description:
      opts?.description ??
      "Reflex — evidence-backed behavioral guardrails and deterministic workflows for coding agents.",
    license: opts?.license ?? "MIT",
    keywords: opts?.keywords ? [...opts.keywords] : ["reflex", "guardrails", "workflows", "hooks"],
  };
}

/**
 * Build the `"reflex"` hooks map per Antigravity loader:
 * - flat command arrays for `SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`
 * - `matcher: "*"` groups for `PreToolUse`, `PostToolUse`
 */
export function antigravityHooksBlock(
  script: string,
  platform: NodeJS.Platform = process.platform,
): Record<AntigravityHookEvent, AntigravityHookCommand[] | AntigravityHookGroup[]> {
  const cmd = (event: AntigravityHookEvent): AntigravityHookCommand => ({
    type: "command",
    command: formatAntigravityHookCommand(script, event, platform),
    timeout: 10,
  });

  return {
    SessionStart: [cmd("SessionStart")],
    PreInvocation: [cmd("PreInvocation")],
    PreToolUse: [{ matcher: "*", hooks: [cmd("PreToolUse")] }],
    PostToolUse: [{ matcher: "*", hooks: [cmd("PostToolUse")] }],
    PostInvocation: [cmd("PostInvocation")],
    Stop: [cmd("Stop")],
  };
}

/** Render a standalone Antigravity `hooks.json` string (`{ "reflex": { ... } }`). */
export function antigravityHooksJson(
  script = installedAntigravityScript(),
  platform: NodeJS.Platform = process.platform,
): string {
  return `${JSON.stringify({ reflex: antigravityHooksBlock(script, platform) }, null, 2)}\n`;
}

function safeAncestryDirs(dirPath: string): string[] {
  const abs = resolve(dirPath);
  const sysTmp = resolve(tmpdir());
  const tmpPrefix = sysTmp.endsWith(sep) ? sysTmp : `${sysTmp}${sep}`;
  const stopAt = abs.startsWith(tmpPrefix) ? sysTmp : undefined;
  const dirs: string[] = [];
  let cur = abs;
  for (;;) {
    dirs.push(cur);
    const parent = dirname(cur);
    if (parent === cur || (stopAt !== undefined && parent === stopAt)) break;
    cur = parent;
  }
  dirs.reverse();
  return dirs;
}

function resolveTargetDirs(opts?: AntigravityInstallOptions): {
  pluginDir: string;
  checkDirs: string[];
} {
  if (opts?.pluginDir) {
    const pluginDir = resolve(opts.pluginDir);
    return { pluginDir, checkDirs: safeAncestryDirs(pluginDir) };
  }
  if (opts?.local) {
    const base = resolve(opts.dir ?? opts.root ?? process.cwd());
    const agentsDir = join(base, ".agents");
    const pluginsDir = join(agentsDir, "plugins");
    const pluginDir = join(pluginsDir, "reflex");
    return { pluginDir, checkDirs: [agentsDir, pluginsDir, pluginDir] };
  }
  const explicitDir = opts?.dir ?? opts?.root;
  if (explicitDir) {
    const pluginDir = resolve(explicitDir);
    return { pluginDir, checkDirs: safeAncestryDirs(pluginDir) };
  }
  const configDir = opts?.configDir ? resolve(opts.configDir) : antigravityHome(opts?.env);
  const pluginsDir = join(configDir, "plugins");
  const pluginDir = join(pluginsDir, "reflex");
  return { pluginDir, checkDirs: [configDir, pluginsDir, pluginDir] };
}

function resolveSkillSource(override?: string | null): string | undefined {
  if (override === null) return undefined;
  if (typeof override === "string") {
    const p = resolve(override);
    return existsSync(p) ? p : undefined;
  }
  let here: string;
  try {
    here = dirname(realpathSync(fileURLToPath(import.meta.url)));
  } catch {
    here = dirname(fileURLToPath(import.meta.url));
  }
  for (const candidate of [
    resolve(here, "..", "..", "skills", "reflex", "SKILL.md"),
    resolve(here, "..", "skills", "reflex", "SKILL.md"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

class AntigravityParseError extends Error {
  constructor(
    readonly code: AntigravitySettingsErrorCode,
    message: string,
  ) {
    super(message);
  }
}

function parseJsonObjectWithFormat(
  raw: string,
  filePath: string,
): { doc: Record<string, unknown>; fmt: TextFormat } {
  const { body, fmt } = detectTextFormat(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (e) {
    throw new AntigravityParseError(
      "MALFORMED_JSON",
      `Malformed JSON in ${filePath}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new AntigravityParseError("INVALID_ROOT", `Invalid root in ${filePath}: expected a JSON object`);
  }
  return { doc: parsed, fmt };
}

function parseHooksDocWithFormat(
  raw: string,
  filePath: string,
): { doc: Record<string, unknown>; fmt: TextFormat } {
  const { doc, fmt } = parseJsonObjectWithFormat(raw, filePath);
  if ("reflex" in doc && doc.reflex !== undefined && !isPlainObject(doc.reflex)) {
    throw new AntigravityParseError("INVALID_HOOKS", `Invalid "reflex" entry in ${filePath}: expected an object`);
  }
  return { doc, fmt };
}

function stripBomForDiff(text: string, fmt: TextFormat): string {
  return fmt.hasBom && text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function failResult(
  pluginDir: string,
  pluginPath: string,
  hooksPath: string,
  dryRun: boolean,
  code: AntigravitySettingsErrorCode,
  error: string,
  failingPath?: string,
): AntigravityPluginResult {
  return {
    ok: false,
    pluginDir,
    pluginPath,
    hooksPath,
    path: failingPath ?? hooksPath,
    changed: false,
    dryRun,
    eventsAffected: [],
    pluginDiff: "",
    hooksDiff: "",
    diff: "",
    code,
    error,
  };
}

/**
 * Safely install or update Reflex's Antigravity plugin bundle (`plugin.json`, `hooks.json`,
 * and optional `skills/reflex/SKILL.md`).
 * Fails closed on symlinks or malformed JSON before mutating any file, supports `dryRun`,
 * and writes raw backups when overwriting existing manifests/hooks.
 */
export function installAntigravityPlugin(opts?: AntigravityInstallOptions): AntigravityPluginResult {
  const { pluginDir, checkDirs } = resolveTargetDirs(opts);
  const pluginPath = antigravityPluginManifestPath(pluginDir);
  const hooksPath = antigravityHooksPath(pluginDir);
  const skillsDir = join(pluginDir, "skills");
  const skillsReflexDir = join(skillsDir, "reflex");
  const skillDestPath = join(skillsReflexDir, "SKILL.md");
  const env = opts?.env ?? process.env;
  const rHome = reflexHome(env);
  const scriptPath = resolve(opts?.script ?? opts?.scriptPath ?? installedAntigravityScript(rHome));
  const dryRun = opts?.dryRun === true;
  const platform = opts?.platform ?? process.platform;

  try {
    for (const d of checkDirs) assertSafeDir(d);
    assertSafeDir(skillsDir);
    assertSafeDir(skillsReflexDir);
    assertSafeFile(pluginPath);
    assertSafeFile(hooksPath);
    assertSafeFile(skillDestPath);
  } catch (e) {
    if (e instanceof ConfigFsError) {
      return failResult(pluginDir, pluginPath, hooksPath, dryRun, e.code, e.message, e.path);
    }
    return failResult(
      pluginDir,
      pluginPath,
      hooksPath,
      dryRun,
      "READ_ERROR",
      e instanceof Error ? e.message : String(e),
    );
  }

  let pluginBeforeBytes: Buffer | undefined;
  let pluginBeforeText = "";
  let pluginMode = 0o600;
  let pluginFmt: TextFormat = DEFAULT_TEXT_FORMAT;
  let pluginDoc: Record<string, unknown> = {};

  if (existsSync(pluginPath)) {
    try {
      pluginBeforeBytes = readFileSync(pluginPath);
      pluginMode = statSync(pluginPath).mode & 0o777;
    } catch (e) {
      return failResult(
        pluginDir,
        pluginPath,
        hooksPath,
        dryRun,
        "READ_ERROR",
        `Failed to read ${pluginPath}: ${e instanceof Error ? e.message : String(e)}`,
        pluginPath,
      );
    }
    pluginBeforeText = pluginBeforeBytes.toString("utf8");
    try {
      const parsed = parseJsonObjectWithFormat(pluginBeforeText, pluginPath);
      pluginDoc = parsed.doc;
      pluginFmt = parsed.fmt;
    } catch (e) {
      const code = e instanceof AntigravityParseError ? e.code : "MALFORMED_JSON";
      return failResult(
        pluginDir,
        pluginPath,
        hooksPath,
        dryRun,
        code,
        e instanceof Error ? e.message : String(e),
        pluginPath,
      );
    }
    if (pluginDoc.name !== "reflex") {
      const owner =
        typeof pluginDoc.name === "string" && pluginDoc.name.trim().length > 0
          ? `"${pluginDoc.name}"`
          : "another plugin";
      return failResult(
        pluginDir,
        pluginPath,
        hooksPath,
        dryRun,
        "PLUGIN_ERROR",
        `Refusing to overwrite non-Reflex Antigravity plugin manifest at ${pluginPath} (owned by ${owner})`,
        pluginPath,
      );
    }
  }

  let hooksBeforeBytes: Buffer | undefined;
  let hooksBeforeText = "";
  let hooksMode = 0o600;
  let hooksFmt: TextFormat = DEFAULT_TEXT_FORMAT;
  let hooksDoc: Record<string, unknown> = {};

  if (existsSync(hooksPath)) {
    try {
      hooksBeforeBytes = readFileSync(hooksPath);
      hooksMode = statSync(hooksPath).mode & 0o777;
    } catch (e) {
      return failResult(
        pluginDir,
        pluginPath,
        hooksPath,
        dryRun,
        "READ_ERROR",
        `Failed to read ${hooksPath}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    hooksBeforeText = hooksBeforeBytes.toString("utf8");
    try {
      const parsed = parseHooksDocWithFormat(hooksBeforeText, hooksPath);
      hooksDoc = parsed.doc;
      hooksFmt = parsed.fmt;
    } catch (e) {
      const code = e instanceof AntigravityParseError ? e.code : "MALFORMED_JSON";
      return failResult(pluginDir, pluginPath, hooksPath, dryRun, code, e instanceof Error ? e.message : String(e));
    }
  }

  const skillSource = resolveSkillSource(opts?.skillSourcePath);
  let skillBytes: Buffer | undefined;
  let skillBeforeText = "";
  let skillChanged = false;
  if (skillSource) {
    try {
      skillBytes = readFileSync(skillSource);
      if (existsSync(skillDestPath)) {
        const existingSkill = readFileSync(skillDestPath);
        skillBeforeText = existingSkill.toString("utf8");
        skillChanged = !existingSkill.equals(skillBytes);
      } else {
        skillChanged = true;
      }
    } catch (e) {
      return failResult(
        pluginDir,
        pluginPath,
        hooksPath,
        dryRun,
        "READ_ERROR",
        `Failed to read skill file ${skillSource}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  const nextPluginDoc: Record<string, unknown> = {
    ...pluginDoc,
    ...antigravityPluginManifest(),
  };
  const pluginAfterText = serializeJsonWithFormat(nextPluginDoc, pluginFmt);
  const pluginChanged = pluginBeforeText !== pluginAfterText;
  const pluginDiff = pluginChanged
    ? formatUnifiedDiff(
        stripBomForDiff(pluginBeforeText, pluginFmt),
        stripBomForDiff(pluginAfterText, pluginFmt),
        pluginPath,
      )
    : "";

  const nextHooksDoc: Record<string, unknown> = {
    ...hooksDoc,
    reflex: antigravityHooksBlock(scriptPath, platform),
  };
  const hooksAfterText = serializeJsonWithFormat(nextHooksDoc, hooksFmt);
  const hooksChanged = hooksBeforeText !== hooksAfterText;
  const hooksDiff = hooksChanged
    ? formatUnifiedDiff(
        stripBomForDiff(hooksBeforeText, hooksFmt),
        stripBomForDiff(hooksAfterText, hooksFmt),
        hooksPath,
      )
    : "";

  const skillDiff =
    skillChanged && skillBytes
      ? formatUnifiedDiff(skillBeforeText, skillBytes.toString("utf8"), skillDestPath)
      : "";

  const changed = pluginChanged || hooksChanged || skillChanged;
  const eventsAffected = hooksChanged ? [...ANTIGRAVITY_HOOK_EVENTS] : [];
  const combinedDiff = [pluginDiff, hooksDiff, skillDiff].filter(Boolean).join("\n");

  if (dryRun || !changed) {
    return {
      ok: true,
      pluginDir,
      pluginPath,
      hooksPath,
      path: hooksPath,
      ...(skillSource ? { skillPath: skillDestPath } : {}),
      changed,
      dryRun,
      eventsAffected,
      pluginDiff,
      hooksDiff,
      diff: combinedDiff,
    };
  }

  let pluginBackupPath: string | undefined;
  let hooksBackupPath: string | undefined;
  let pluginCommitted = false;
  let hooksCommitted = false;
  try {
    mkdirSync(pluginDir, { recursive: true });
    if (pluginChanged) {
      pluginBackupPath =
        pluginBeforeBytes !== undefined
          ? writeRawBackup(pluginPath, pluginBeforeBytes, pluginMode, opts?.now)
          : undefined;
      atomicWriteBytes(pluginPath, Buffer.from(pluginAfterText, "utf8"), pluginMode);
      pluginCommitted = true;
    }
    if (hooksChanged) {
      hooksBackupPath =
        hooksBeforeBytes !== undefined
          ? writeRawBackup(hooksPath, hooksBeforeBytes, hooksMode, opts?.now)
          : undefined;
      atomicWriteBytes(hooksPath, Buffer.from(hooksAfterText, "utf8"), hooksMode);
      hooksCommitted = true;
    }
    if (skillChanged && skillBytes) {
      mkdirSync(skillsReflexDir, { recursive: true });
      atomicWriteBytes(skillDestPath, skillBytes, 0o644);
    }
    return {
      ok: true,
      pluginDir,
      pluginPath,
      hooksPath,
      path: hooksPath,
      ...(skillSource ? { skillPath: skillDestPath } : {}),
      changed: true,
      dryRun: false,
      eventsAffected,
      ...(pluginBackupPath !== undefined ? { pluginBackupPath } : {}),
      ...(hooksBackupPath !== undefined ? { hooksBackupPath } : {}),
      pluginDiff,
      hooksDiff,
      diff: combinedDiff,
    };
  } catch (e) {
    if (hooksCommitted) {
      if (hooksBeforeBytes !== undefined) {
        try {
          atomicWriteBytes(hooksPath, hooksBeforeBytes, hooksMode);
          if (hooksBackupPath) rmSync(hooksBackupPath, { force: true });
        } catch {
          // Restore failed — keep hooksBackupPath so the original hooks.json remains recoverable.
        }
      } else {
        try {
          rmSync(hooksPath, { force: true });
        } catch {
          // best-effort rollback
        }
      }
    } else if (hooksBackupPath) {
      try {
        rmSync(hooksBackupPath, { force: true });
      } catch {
        // best-effort cleanup of unused backup
      }
    }
    if (pluginCommitted) {
      if (pluginBeforeBytes !== undefined) {
        try {
          atomicWriteBytes(pluginPath, pluginBeforeBytes, pluginMode);
          if (pluginBackupPath) rmSync(pluginBackupPath, { force: true });
        } catch {
          // Restore failed — keep pluginBackupPath so the original plugin.json remains recoverable.
        }
      } else {
        try {
          rmSync(pluginPath, { force: true });
        } catch {
          // best-effort rollback
        }
      }
    } else if (pluginBackupPath) {
      try {
        rmSync(pluginBackupPath, { force: true });
      } catch {
        // best-effort cleanup of unused backup
      }
    }
    return failResult(
      pluginDir,
      pluginPath,
      hooksPath,
      false,
      "WRITE_ERROR",
      `Failed to write Antigravity plugin files in ${pluginDir}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

function removeDirIfEmpty(dirPath: string): void {
  try {
    if (!existsSync(dirPath)) return;
    if (readdirSync(dirPath).length === 0) {
      rmdirSync(dirPath);
    }
  } catch {
    // non-empty or concurrently modified
  }
}

/**
 * Safely remove Reflex's Antigravity plugin artifacts (`plugin.json`, `hooks.json` `"reflex"` entry,
 * `skills/reflex/SKILL.md`, and empty Reflex plugin directories) without following symlinks
 * and preserving unrelated plugins or non-Reflex keys.
 */
export function uninstallAntigravityPlugin(opts?: AntigravityInstallOptions): AntigravityPluginResult {
  const { pluginDir, checkDirs } = resolveTargetDirs(opts);
  const pluginPath = antigravityPluginManifestPath(pluginDir);
  const hooksPath = antigravityHooksPath(pluginDir);
  const skillsDir = join(pluginDir, "skills");
  const skillsReflexDir = join(skillsDir, "reflex");
  const skillDestPath = join(skillsReflexDir, "SKILL.md");
  const dryRun = opts?.dryRun === true;

  try {
    for (const d of checkDirs) assertSafeDir(d);
    assertSafeDir(skillsDir);
    assertSafeDir(skillsReflexDir);
    assertSafeFile(pluginPath);
    assertSafeFile(hooksPath);
    assertSafeFile(skillDestPath);
  } catch (e) {
    if (e instanceof ConfigFsError) {
      return failResult(pluginDir, pluginPath, hooksPath, dryRun, e.code, e.message, e.path);
    }
    return failResult(
      pluginDir,
      pluginPath,
      hooksPath,
      dryRun,
      "READ_ERROR",
      e instanceof Error ? e.message : String(e),
    );
  }

  let removePlugin = false;
  let pluginBeforeText = "";
  if (existsSync(pluginPath)) {
    try {
      pluginBeforeText = readFileSync(pluginPath, "utf8");
    } catch (e) {
      return failResult(
        pluginDir,
        pluginPath,
        hooksPath,
        dryRun,
        "READ_ERROR",
        `Failed to read ${pluginPath}: ${e instanceof Error ? e.message : String(e)}`,
        pluginPath,
      );
    }
    try {
      const parsed = parseJsonObjectWithFormat(pluginBeforeText, pluginPath);
      if (parsed.doc.name === "reflex") {
        removePlugin = true;
      }
    } catch (e) {
      const code = e instanceof AntigravityParseError ? e.code : "MALFORMED_JSON";
      return failResult(
        pluginDir,
        pluginPath,
        hooksPath,
        dryRun,
        code,
        e instanceof Error ? e.message : String(e),
        pluginPath,
      );
    }
  }

  let hooksAction: "none" | "remove" | "update" = "none";
  let hooksBeforeBytes: Buffer | undefined;
  let hooksBeforeText = "";
  let hooksAfterText = "";
  let hooksMode = 0o600;
  let hooksFmt: TextFormat = DEFAULT_TEXT_FORMAT;
  if (existsSync(hooksPath)) {
    try {
      hooksBeforeBytes = readFileSync(hooksPath);
      hooksMode = statSync(hooksPath).mode & 0o777;
    } catch (e) {
      return failResult(
        pluginDir,
        pluginPath,
        hooksPath,
        dryRun,
        "READ_ERROR",
        `Failed to read ${hooksPath}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    hooksBeforeText = hooksBeforeBytes.toString("utf8");
    try {
      const parsed = parseHooksDocWithFormat(hooksBeforeText, hooksPath);
      hooksFmt = parsed.fmt;
      if ("reflex" in parsed.doc) {
        const remaining = { ...parsed.doc };
        delete remaining.reflex;
        if (Object.keys(remaining).length === 0) {
          hooksAction = "remove";
        } else {
          hooksAction = "update";
          hooksAfterText = serializeJsonWithFormat(remaining, hooksFmt);
        }
      }
    } catch (e) {
      const code = e instanceof AntigravityParseError ? e.code : "MALFORMED_JSON";
      return failResult(pluginDir, pluginPath, hooksPath, dryRun, code, e instanceof Error ? e.message : String(e));
    }
  }

  const removeSkill = existsSync(skillDestPath);
  let skillBeforeText = "";
  if (removeSkill) {
    try {
      skillBeforeText = readFileSync(skillDestPath, "utf8");
    } catch (e) {
      return failResult(
        pluginDir,
        pluginPath,
        hooksPath,
        dryRun,
        "READ_ERROR",
        `Failed to read ${skillDestPath}: ${e instanceof Error ? e.message : String(e)}`,
        skillDestPath,
      );
    }
  }
  const pluginDiff = removePlugin ? formatUnifiedDiff(pluginBeforeText, "", pluginPath) : "";
  const hooksDiff =
    hooksAction === "remove"
      ? formatUnifiedDiff(stripBomForDiff(hooksBeforeText, hooksFmt), "", hooksPath)
      : hooksAction === "update"
        ? formatUnifiedDiff(
            stripBomForDiff(hooksBeforeText, hooksFmt),
            stripBomForDiff(hooksAfterText, hooksFmt),
            hooksPath,
          )
        : "";
  const skillDiff = removeSkill ? formatUnifiedDiff(skillBeforeText, "", skillDestPath) : "";

  const changed = removePlugin || hooksAction !== "none" || removeSkill;
  const eventsAffected = hooksAction !== "none" ? [...ANTIGRAVITY_HOOK_EVENTS] : [];
  const combinedDiff = [pluginDiff, hooksDiff, skillDiff].filter(Boolean).join("\n");

  if (dryRun || !changed) {
    return {
      ok: true,
      pluginDir,
      pluginPath,
      hooksPath,
      path: hooksPath,
      changed,
      dryRun,
      eventsAffected,
      pluginDiff,
      hooksDiff,
      diff: combinedDiff,
    };
  }

  let hooksBackupPath: string | undefined;
  try {
    if (removePlugin) rmSync(pluginPath, { force: true });
    if (hooksAction === "remove") {
      rmSync(hooksPath, { force: true });
    } else if (hooksAction === "update" && hooksBeforeBytes !== undefined) {
      hooksBackupPath = writeRawBackup(hooksPath, hooksBeforeBytes, hooksMode, opts?.now);
      atomicWriteBytes(hooksPath, Buffer.from(hooksAfterText, "utf8"), hooksMode);
    }
    if (removeSkill) rmSync(skillDestPath, { force: true });

    removeDirIfEmpty(skillsReflexDir);
    removeDirIfEmpty(skillsDir);
    removeDirIfEmpty(pluginDir);

    return {
      ok: true,
      pluginDir,
      pluginPath,
      hooksPath,
      path: hooksPath,
      changed: true,
      dryRun: false,
      eventsAffected,
      ...(hooksBackupPath !== undefined ? { hooksBackupPath } : {}),
      pluginDiff,
      hooksDiff,
      diff: combinedDiff,
    };
  } catch (e) {
    return failResult(
      pluginDir,
      pluginPath,
      hooksPath,
      false,
      "WRITE_ERROR",
      `Failed to uninstall Antigravity plugin from ${pluginDir}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
