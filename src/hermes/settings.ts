// Safe, idempotent Hermes Agent plugin generator & installer (`plugin.yaml` + `__init__.py`).
// Zero runtime dependencies: Node builtins, ../hooks/config-fs.ts, and ../hooks/constants.ts only.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  assertSafeDir,
  assertSafeFile,
  atomicWriteBytes,
  ConfigFsError,
  formatUnifiedDiff,
  writeRawBackup,
  type ConfigFsErrorCode,
} from "../hooks/config-fs.ts";
import { installedCodexScript, reflexHome, resolveOsHome } from "../hooks/constants.ts";
import { MAX_PROVIDER_TIMEOUT_MS } from "../hooks/providers.ts";

const NODE_STARTUP_ALLOWANCE_SECONDS = 5;
export const HERMES_BRIDGE_TIMEOUT_SECONDS =
  Math.ceil(MAX_PROVIDER_TIMEOUT_MS / 1000) + NODE_STARTUP_ALLOWANCE_SECONDS;

const HERMES_EVENTS = [
  "on_session_start",
  "pre_llm_call",
  "pre_tool_call",
  "post_tool_call",
  "post_llm_call",
  "on_session_end",
] as const;

export type HermesSettingsErrorCode = ConfigFsErrorCode | "PLUGIN_ERROR";

export interface HermesInstallOptions {
  /** Exact plugin directory containing `plugin.yaml` and `__init__.py` (overrides `hermesDir`). */
  pluginDir?: string;
  /** Base `.hermes` directory (defaults to `hermesHome(env)`); installs under `<hermesDir>/plugins/reflex`. */
  hermesDir?: string;
  /** Environment override for resolving `HERMES_HOME`, `HOME` / `USERPROFILE`, and `REFLEX_HOME`. */
  env?: NodeJS.ProcessEnv;
  /** Path to `reflex-hook.js` bundle (defaults to `<REFLEX_HOME>/runtime/reflex-hook.js`). */
  script?: string;
  /** Alias for `script`. */
  scriptPath?: string;
  /** Preview planned files and unified diffs without creating directories or writing files. */
  dryRun?: boolean;
  /** Clock seam for deterministic backup filenames in tests. */
  now?: () => Date | number;
  /** Optional manifest overrides for `plugin.yaml`. */
  name?: string;
  version?: string;
  description?: string;
  license?: string;
}

export interface HermesInstallResult {
  ok: boolean;
  pluginDir: string;
  yamlPath: string;
  pyPath: string;
  path: string;
  changed: boolean;
  dryRun: boolean;
  yamlDiff: string;
  pyDiff: string;
  diff: string;
  yamlBackupPath?: string;
  pyBackupPath?: string;
  backupPath?: string;
  code?: HermesSettingsErrorCode;
  error?: string;
}

/** Resolve Hermes configuration directory, honoring `HERMES_HOME` and `HOME` / `USERPROFILE`. */
export function hermesHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.HERMES_HOME?.trim();
  return override ? resolve(override) : join(resolveOsHome(env), ".hermes");
}

/** Resolve `<baseDir>/plugins/reflex` (where `baseDir` defaults to `hermesHome()`). */
export function hermesPluginDir(baseDir = hermesHome()): string {
  return join(resolve(baseDir), "plugins", "reflex");
}

/** Default installed hook runner bundle path under Reflex home: `<home>/runtime/reflex-hook.js`. */
export function installedHermesScript(home = reflexHome()): string {
  return installedCodexScript(home);
}

function yamlQuoted(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\r", "\\r").replaceAll("\n", "\\n")}"`;
}

/** Render hand-written Hermes Manifest v2 `plugin.yaml` (zero YAML dependencies). */
export function hermesPluginYaml(opts?: {
  name?: string;
  version?: string;
  description?: string;
  license?: string;
}): string {
  const name = opts?.name ?? "reflex";
  const version = opts?.version ?? "0.3.0";
  const description =
    opts?.description ??
    "Reflex — evidence-backed behavioral guardrails and deterministic workflows for coding agents.";
  const license = opts?.license ?? "MIT";
  return [
    `name: ${yamlQuoted(name)}`,
    `version: ${yamlQuoted(version)}`,
    "manifest_version: 2",
    `kind: ${yamlQuoted("standalone")}`,
    `description: ${yamlQuoted(description)}`,
    `license: ${yamlQuoted(license)}`,
    "provides_hooks:",
    ...HERMES_EVENTS.map((ev) => `  - ${ev}`),
    "",
  ].join("\n");
}

/** Render thin Python 3 stdlib-only Hermes plugin bridge (`__init__.py`). */
export function hermesPluginPython(scriptPath = installedHermesScript()): string {
  const bakedScript = JSON.stringify(scriptPath);
  return [
    '"""Thin Hermes plugin bridge forwarding Reflex hook events to reflex-hook.js."""',
    "",
    "import json",
    "import os",
    "import shutil",
    "import subprocess",
    "",
    `_DEFAULT_SCRIPT = ${bakedScript}`,
    `_TIMEOUT_SECONDS = ${HERMES_BRIDGE_TIMEOUT_SECONDS}`,
    "",
    "",
    "def _payload(args, kwargs):",
    "    payload = dict(args[0]) if args and isinstance(args[0], dict) else {}",
    "    payload.update(kwargs)",
    '    if not payload.get("cwd"):',
    '        payload["cwd"] = os.getcwd()',
    "    return payload",
    "",
    "",
    "def _invoke(event, payload):",
    '    node = os.environ.get("REFLEX_NODE") or shutil.which("node")',
    '    script = os.environ.get("REFLEX_HOOK_SCRIPT") or _DEFAULT_SCRIPT',
    "    if not node or not script or not os.path.isfile(script):",
    "        return None",
    "    try:",
    "        body = json.dumps(payload, default=str)",
    "        proc = subprocess.run(",
    '            [node, script, "--host", "hermes", "hook", event],',
    "            input=body,",
    "            capture_output=True,",
    "            text=True,",
    '            encoding="utf-8",',
    "            timeout=_TIMEOUT_SECONDS,",
    "            check=False,",
    "        )",
    "    except Exception:",
    "        return None",
    "    if proc.returncode != 0 or not proc.stdout:",
    "        return None",
    "    raw = proc.stdout.strip()",
    "    if not raw:",
    "        return None",
    "    try:",
    "        data = json.loads(raw)",
    "    except Exception:",
    "        return None",
    "    return data if isinstance(data, dict) else None",
    "",
    "",
    "def register(ctx):",
    "    def on_session_start(*args, **kwargs):",
    '        _invoke("on_session_start", _payload(args, kwargs))',
    "        return None",
    "",
    "    def pre_llm_call(*args, **kwargs):",
    '        data = _invoke("pre_llm_call", _payload(args, kwargs))',
    "        if isinstance(data, dict):",
    '            text = data.get("context")',
    "            if isinstance(text, str) and text:",
    '                return {"context": text}',
    "        return None",
    "",
    "    def pre_tool_call(*args, **kwargs):",
    '        data = _invoke("pre_tool_call", _payload(args, kwargs))',
    '        if isinstance(data, dict) and data.get("action") == "block":',
    '            msg = data.get("message")',
    '            return {"action": "block", "message": msg if isinstance(msg, str) else "Blocked by reflex."}',
    "        return None",
    "",
    "    def post_tool_call(*args, **kwargs):",
    '        _invoke("post_tool_call", _payload(args, kwargs))',
    "        return None",
    "",
    "    def post_llm_call(*args, **kwargs):",
    '        _invoke("post_llm_call", _payload(args, kwargs))',
    "        return None",
    "",
    "    def on_session_end(*args, **kwargs):",
    '        _invoke("on_session_end", _payload(args, kwargs))',
    "        return None",
    "",
    '    ctx.register_hook("on_session_start", on_session_start)',
    '    ctx.register_hook("pre_llm_call", pre_llm_call)',
    '    ctx.register_hook("pre_tool_call", pre_tool_call)',
    '    ctx.register_hook("post_tool_call", post_tool_call)',
    '    ctx.register_hook("post_llm_call", post_llm_call)',
    '    ctx.register_hook("on_session_end", on_session_end)',
    "",
  ].join("\n");
}

function resolveTarget(opts?: HermesInstallOptions): {
  pluginDir: string;
  baseHermesDir?: string;
  scriptPath: string;
  dryRun: boolean;
} {
  const env = opts?.env ?? process.env;
  const home = reflexHome(env);
  const baseHermesDir = opts?.pluginDir
    ? undefined
    : opts?.hermesDir
      ? resolve(opts.hermesDir)
      : hermesHome(env);
  const pluginDir = opts?.pluginDir
    ? resolve(opts.pluginDir)
    : hermesPluginDir(baseHermesDir!);
  const scriptPath = resolve(opts?.script ?? opts?.scriptPath ?? installedHermesScript(home));
  const dryRun = opts?.dryRun === true;
  return { pluginDir, baseHermesDir, scriptPath, dryRun };
}

function failResult(
  pluginDir: string,
  yamlPath: string,
  pyPath: string,
  dryRun: boolean,
  code: HermesSettingsErrorCode,
  error: string,
): HermesInstallResult {
  return {
    ok: false,
    pluginDir,
    yamlPath,
    pyPath,
    path: yamlPath,
    changed: false,
    dryRun,
    yamlDiff: "",
    pyDiff: "",
    diff: "",
    code,
    error,
  };
}

function inspectExistingFile(filePath: string): {
  exists: boolean;
  bytes?: Buffer;
  text: string;
  mode: number;
} {
  assertSafeFile(filePath);
  if (!existsSync(filePath)) {
    return { exists: false, text: "", mode: 0o644 };
  }
  const bytes = readFileSync(filePath);
  const mode = statSync(filePath).mode & 0o777;
  return { exists: true, bytes, text: bytes.toString("utf8"), mode };
}

function validateSafeTargetChain(pluginDir: string, baseHermesDir?: string): void {
  if (baseHermesDir) {
    assertSafeDir(baseHermesDir);
    assertSafeDir(join(baseHermesDir, "plugins"));
  }
  assertSafeDir(pluginDir);
}

/**
 * Safely install or update Hermes Agent Reflex plugin files (`plugin.yaml` and `__init__.py`).
 * Supports global (`~/.hermes/plugins/reflex/`), local (`.hermes/plugins/reflex/`), and standalone `--plugin --dir <out>`.
 * Refuses symlinks, supports `dryRun` diffs, writes raw backups on overwrite, and rolls back on partial failure.
 */
export function installHermesPlugin(opts?: HermesInstallOptions): HermesInstallResult {
  const { pluginDir, baseHermesDir, scriptPath, dryRun } = resolveTarget(opts);
  const yamlPath = join(pluginDir, "plugin.yaml");
  const pyPath = join(pluginDir, "__init__.py");

  let pluginDirExisted = false;
  let yamlBefore: ReturnType<typeof inspectExistingFile>;
  let pyBefore: ReturnType<typeof inspectExistingFile>;
  try {
    validateSafeTargetChain(pluginDir, baseHermesDir);
    try {
      pluginDirExisted = lstatSync(pluginDir).isDirectory();
    } catch {
      pluginDirExisted = false;
    }
    yamlBefore = inspectExistingFile(yamlPath);
    pyBefore = inspectExistingFile(pyPath);
  } catch (e) {
    if (e instanceof ConfigFsError) {
      return failResult(pluginDir, yamlPath, pyPath, dryRun, e.code, e.message);
    }
    return failResult(
      pluginDir,
      yamlPath,
      pyPath,
      dryRun,
      "READ_ERROR",
      `Failed to inspect Hermes plugin target ${pluginDir}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  const yamlAfter = hermesPluginYaml(opts);
  const pyAfter = hermesPluginPython(scriptPath);
  const yamlChanged = yamlBefore.text !== yamlAfter;
  const pyChanged = pyBefore.text !== pyAfter;
  const changed = yamlChanged || pyChanged;
  const yamlDiff = yamlChanged ? formatUnifiedDiff(yamlBefore.text, yamlAfter, yamlPath) : "";
  const pyDiff = pyChanged ? formatUnifiedDiff(pyBefore.text, pyAfter, pyPath) : "";
  const diff = [yamlDiff, pyDiff].filter(Boolean).join("\n");

  if (!changed || dryRun) {
    return {
      ok: true,
      pluginDir,
      yamlPath,
      pyPath,
      path: yamlPath,
      changed,
      dryRun,
      yamlDiff,
      pyDiff,
      diff,
    };
  }

  let yamlBackupPath: string | undefined;
  let pyBackupPath: string | undefined;
  let wroteYaml = false;
  try {
    mkdirSync(pluginDir, { recursive: true });
    if (yamlChanged) {
      if (yamlBefore.bytes !== undefined) {
        yamlBackupPath = writeRawBackup(yamlPath, yamlBefore.bytes, yamlBefore.mode, opts?.now);
      }
      atomicWriteBytes(yamlPath, Buffer.from(yamlAfter, "utf8"), yamlBefore.mode);
      wroteYaml = true;
    }
    if (pyChanged) {
      if (pyBefore.bytes !== undefined) {
        pyBackupPath = writeRawBackup(pyPath, pyBefore.bytes, pyBefore.mode, opts?.now);
      }
      atomicWriteBytes(pyPath, Buffer.from(pyAfter, "utf8"), pyBefore.mode);
    }
    const backupPath = yamlBackupPath ?? pyBackupPath;
    return {
      ok: true,
      pluginDir,
      yamlPath,
      pyPath,
      path: yamlPath,
      changed: true,
      dryRun: false,
      yamlDiff,
      pyDiff,
      diff,
      ...(yamlBackupPath ? { yamlBackupPath } : {}),
      ...(pyBackupPath ? { pyBackupPath } : {}),
      ...(backupPath ? { backupPath } : {}),
    };
  } catch (e) {
    if (wroteYaml) {
      try {
        if (yamlBefore.bytes !== undefined) {
          atomicWriteBytes(yamlPath, yamlBefore.bytes, yamlBefore.mode);
        } else {
          rmSync(yamlPath, { force: true });
        }
        if (yamlBackupPath) rmSync(yamlBackupPath, { force: true });
      } catch {
        // best-effort rollback
      }
    }
    if (pyBackupPath) {
      try {
        rmSync(pyBackupPath, { force: true });
      } catch {
        // best-effort cleanup
      }
    }
    if (!pluginDirExisted) {
      try {
        rmdirSync(pluginDir);
      } catch {
        // best-effort cleanup
      }
    }
    return failResult(
      pluginDir,
      yamlPath,
      pyPath,
      false,
      "WRITE_ERROR",
      `Failed to write Hermes plugin files in ${pluginDir}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

function isReflexHermesYaml(text: string, expectedName = "reflex"): boolean {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^name\s*:\s*(.+?)\s*(?:#.*)?$/);
    if (!match) continue;
    let rawVal = match[1]!.trim();
    if (
      (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2)
    ) {
      rawVal = rawVal.slice(1, -1);
    }
    return rawVal === expectedName;
  }
  return false;
}

function isReflexHermesPython(text: string): boolean {
  return (
    text.includes('"--host", "hermes", "hook"') ||
    text.includes("REFLEX_HOOK_SCRIPT") ||
    text.includes("forwarding Reflex hook events to reflex-hook.js")
  );
}

/**
 * Safely remove Reflex Hermes plugin files (`plugin.yaml` and `__init__.py`) and empty plugin directory.
 * Preserves unrelated files and plugins, refuses symlinks, and supports `dryRun` diff previews.
 */
export function uninstallHermesPlugin(opts?: HermesInstallOptions): HermesInstallResult {
  const { pluginDir, baseHermesDir, dryRun } = resolveTarget(opts);
  const yamlPath = join(pluginDir, "plugin.yaml");
  const pyPath = join(pluginDir, "__init__.py");

  let yamlBefore: ReturnType<typeof inspectExistingFile>;
  let pyBefore: ReturnType<typeof inspectExistingFile>;
  try {
    validateSafeTargetChain(pluginDir, baseHermesDir);
    yamlBefore = inspectExistingFile(yamlPath);
    pyBefore = inspectExistingFile(pyPath);
  } catch (e) {
    if (e instanceof ConfigFsError) {
      return failResult(pluginDir, yamlPath, pyPath, dryRun, e.code, e.message);
    }
    return failResult(
      pluginDir,
      yamlPath,
      pyPath,
      dryRun,
      "READ_ERROR",
      `Failed to inspect Hermes plugin target ${pluginDir}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  const expectedName = opts?.name ?? "reflex";
  const removeYaml = yamlBefore.exists && isReflexHermesYaml(yamlBefore.text, expectedName);
  const removePy = pyBefore.exists && isReflexHermesPython(pyBefore.text);
  const changed = removeYaml || removePy;
  const yamlDiff = removeYaml ? formatUnifiedDiff(yamlBefore.text, "", yamlPath) : "";
  const pyDiff = removePy ? formatUnifiedDiff(pyBefore.text, "", pyPath) : "";
  const diff = [yamlDiff, pyDiff].filter(Boolean).join("\n");

  if (!changed || dryRun) {
    return {
      ok: true,
      pluginDir,
      yamlPath,
      pyPath,
      path: yamlPath,
      changed,
      dryRun,
      yamlDiff,
      pyDiff,
      diff,
    };
  }

  try {
    if (removeYaml) rmSync(yamlPath, { force: true });
    if (removePy) rmSync(pyPath, { force: true });
    try {
      rmdirSync(pluginDir);
    } catch {
      // Leave directory intact if unrelated user files remain.
    }
    return {
      ok: true,
      pluginDir,
      yamlPath,
      pyPath,
      path: yamlPath,
      changed: true,
      dryRun: false,
      yamlDiff,
      pyDiff,
      diff,
    };
  } catch (e) {
    return failResult(
      pluginDir,
      yamlPath,
      pyPath,
      false,
      "WRITE_ERROR",
      `Failed to remove Hermes plugin files in ${pluginDir}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
