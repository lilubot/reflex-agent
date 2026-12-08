// Central host descriptor registry shared across CLI init, project detection, status/pause/resume, and trace.
// Zero runtime dependencies: Node builtins and in-repo modules only.
import { copyFileSync, existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { ANTIGRAVITY_TOOL_INPUT_OPTIONS } from "../antigravity/adapter.ts";
import { installAntigravityPlugin, uninstallAntigravityPlugin } from "../antigravity/settings.ts";
import { installClaudeSettings, uninstallClaudeSettings } from "../claude-code/settings.ts";
import { installCodexHooks, installCodexPlugin, uninstallCodexHooks } from "../codex/settings.ts";
import { HERMES_TOOL_INPUT_OPTIONS } from "../hermes/adapter.ts";
import { installHermesPlugin, uninstallHermesPlugin } from "../hermes/settings.ts";
import { OPENCLAW_TOOL_INPUT_OPTIONS } from "../openclaw/adapter.ts";
import { installOpenClawPlugin, openclawHome, uninstallOpenClawPlugin } from "../openclaw/settings.ts";
import { assertSafeDir, assertSafeFile, filesDiffer } from "../hooks/config-fs.ts";
import { resolveOsHome } from "../hooks/constants.ts";
import { CODEX_TOOL_INPUT_OPTIONS, type ToolInputOptions } from "../hooks/tools.ts";
import type { KnownHostName } from "../types.ts";

export { resolveOsHome };

export interface HostInitResult {
  host: KnownHostName;
  action: "install" | "uninstall";
  changed: boolean;
  dryRun: boolean;
  path: string;
  scriptPath?: string;
  backupPath?: string;
  pluginPath?: string;
  eventsAffected?: string[];
  diff?: string;
}

export interface HostInstallContext {
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly dist: string;
  readonly targetDir: string;
  readonly detectedDir: string;
  readonly local: boolean;
  readonly plugin: boolean;
  readonly dryRun: boolean;
  readonly preflightRuntimeBundle: (bundleName: string) => void;
  readonly copyRuntimeBundle: (bundleName: string) => string;
}

export class HostOperationError extends Error {
  readonly exitCode: 1 | 2;
  readonly code: string;
  readonly file?: string;
  readonly hint?: string;

  constructor(
    exitCode: 1 | 2,
    detail: { code: string; file?: string; message: string; hint?: string },
  ) {
    super(detail.message);
    this.name = "HostOperationError";
    this.exitCode = exitCode;
    this.code = detail.code;
    this.file = detail.file;
    this.hint = detail.hint;
  }
}

export interface HostDescriptor {
  readonly id: KnownHostName;
  readonly displayName: string;
  readonly kind: "hook" | "extension" | "plugin";
  readonly supportsLocal: boolean;
  readonly supportsPlugin: boolean;
  readonly hasGlobalPause: boolean;
  readonly stateDir?: string;
  readonly journalPrefix?: string;
  readonly pausedKey?: string;
  readonly localHint?: string;
  readonly globalHint?: string;
  readonly toolInputOptions?: ToolInputOptions;
  readonly detect: (env: NodeJS.ProcessEnv, cwd: string, local: boolean) => {
    dir: string;
    detected: boolean;
    local?: boolean;
  };
  readonly install: (ctx: HostInstallContext) => HostInitResult;
  readonly uninstall: (ctx: HostInstallContext) => HostInitResult;
}

export const HOST_ORDER: readonly KnownHostName[] = [
  "claude-code",
  "codex",
  "pi",
  "omp",
  "antigravity",
  "hermes",
  "openclaw",
];

const SHARED_RUNTIME_BUNDLES = [
  "reflex-cc.js",
  "reflex-hook.js",
  "reflex-cli.js",
  "reflex-report.js",
  "reflex-openclaw.js",
] as const;

function installedSiblingRuntimeBundles(ctx: HostInstallContext, primaryBundle: string): string[] {
  const runtimeDir = join(ctx.home, "runtime");
  const siblings: string[] = [];
  for (const other of SHARED_RUNTIME_BUNDLES) {
    if (other === primaryBundle) continue;
    try {
      lstatSync(join(runtimeDir, other));
      siblings.push(other);
    } catch {
      // not installed
    }
  }
  return siblings;
}

function preflightRuntimeBundles(ctx: HostInstallContext, primaryBundle: string): void {
  ctx.preflightRuntimeBundle(primaryBundle);
  for (const other of installedSiblingRuntimeBundles(ctx, primaryBundle)) {
    ctx.preflightRuntimeBundle(other);
  }
}

function copyRuntimeBundles(ctx: HostInstallContext, primaryBundle: string): string {
  const siblings = installedSiblingRuntimeBundles(ctx, primaryBundle);
  const result = ctx.copyRuntimeBundle(primaryBundle);
  for (const other of siblings) {
    ctx.copyRuntimeBundle(other);
  }
  return result;
}

function initExtensionHost(
  host: "pi" | "omp",
  ctx: HostInstallContext,
  uninstall: boolean,
): HostInitResult {
  const agentDir = ctx.detectedDir;
  const extDir = join(agentDir, "extensions");
  const destScript = join(extDir, "reflex.js");
  const destHosts = join(extDir, "reflex-hosts.json");

  assertSafeDir(agentDir);
  assertSafeDir(extDir);
  assertSafeFile(destScript);
  assertSafeFile(destHosts);

  if (uninstall) {
    const hasScript = existsSync(destScript);
    const hasHosts = existsSync(destHosts);
    const changed = hasScript || hasHosts;
    if (!ctx.dryRun && changed) {
      rmSync(destScript, { force: true });
      rmSync(destHosts, { force: true });
    }
    return {
      host,
      action: "uninstall",
      changed,
      dryRun: ctx.dryRun,
      path: destScript,
      diff: changed ? `--- ${destScript}\n+++ /dev/null\n` : "",
    };
  }

  const bundleName = host === "pi" ? "reflex-pi.js" : "reflex.js";
  const srcScript = join(ctx.dist, bundleName);
  if (!existsSync(srcScript)) {
    throw new HostOperationError(1, {
      code: "MISSING_DIST_BUNDLE",
      file: srcScript,
      message: `Built extension bundle not found: ${srcScript}`,
      hint: 'Run "pnpm build" before running reflex init.',
    });
  }
  const srcHosts = join(ctx.dist, "hosts.json");
  const existedBefore = existsSync(destScript);
  const scriptChanged = filesDiffer(srcScript, destScript);
  const hostsChanged = existsSync(srcHosts) && filesDiffer(srcHosts, destHosts);
  const changed = scriptChanged || hostsChanged;

  if (!ctx.dryRun && changed) {
    mkdirSync(extDir, { recursive: true });
    copyFileSync(srcScript, destScript);
    if (existsSync(srcHosts)) {
      copyFileSync(srcHosts, destHosts);
    }
  }

  return {
    host,
    action: "install",
    changed,
    dryRun: ctx.dryRun,
    path: destScript,
    scriptPath: destScript,
    diff: changed ? `--- ${existedBefore ? destScript : "/dev/null"}\n+++ ${destScript}\n` : "",
  };
}

export const HOST_REGISTRY: Record<KnownHostName, HostDescriptor> = {
  "claude-code": {
    id: "claude-code",
    displayName: "Claude Code",
    kind: "hook",
    supportsLocal: true,
    supportsPlugin: false,
    hasGlobalPause: true,
    stateDir: "claude-code",
    journalPrefix: "dev.reflex.cc",
    pausedKey: "claudeCode",
    localHint: ".claude",
    globalHint: "~/.claude",
    detect(env, cwd, local) {
      const osHome = resolveOsHome(env);
      const absCwd = resolve(cwd);
      const override = env.CLAUDE_CONFIG_DIR?.trim();
      const userDir = override ? resolve(override) : join(osHome, ".claude");
      const localDir = join(absCwd, ".claude");
      const useLocal = local || (!override && !existsSync(userDir) && existsSync(join(localDir, "settings.json")));
      const dir = useLocal ? localDir : userDir;
      const detected = useLocal ? existsSync(localDir) : existsSync(userDir);
      return { dir, detected, ...(useLocal ? { local: true } : {}) };
    },
    install(ctx) {
      const scriptPath = join(ctx.home, "runtime", "reflex-cc.js");
      assertSafeDir(ctx.detectedDir);
      assertSafeFile(join(ctx.detectedDir, "settings.json"));
      const preflight = installClaudeSettings({ configDir: ctx.detectedDir, scriptPath, dryRun: true });
      if (!preflight.ok) {
        throw new HostOperationError(1, {
          code: preflight.code ?? "SETTINGS_ERROR",
          file: preflight.path,
          message: preflight.error ?? `Refused to modify ${preflight.path}`,
          hint: preflight.code === "SYMLINK_REFUSED"
            ? `Replace the symlink at ${preflight.path} with a regular file and re-run reflex init.`
            : "Fix the malformed JSON in settings.json and re-run reflex init.",
        });
      }
      preflightRuntimeBundles(ctx, "reflex-cc.js");
      if (ctx.dryRun) {
        return {
          host: "claude-code",
          action: "install",
          changed: preflight.changed,
          dryRun: true,
          path: preflight.path,
          scriptPath,
          eventsAffected: preflight.eventsAffected,
          diff: preflight.diff,
        };
      }
      copyRuntimeBundles(ctx, "reflex-cc.js");
      const res = installClaudeSettings({ configDir: ctx.detectedDir, scriptPath, dryRun: false });
      if (!res.ok) {
        throw new HostOperationError(1, {
          code: res.code ?? "SETTINGS_ERROR",
          file: res.path,
          message: res.error ?? `Failed to update ${res.path}`,
        });
      }
      return {
        host: "claude-code",
        action: "install",
        changed: res.changed,
        dryRun: false,
        path: res.path,
        scriptPath,
        ...(res.backupPath ? { backupPath: res.backupPath } : {}),
        eventsAffected: res.eventsAffected,
        diff: res.diff,
      };
    },
    uninstall(ctx) {
      const scriptPath = join(ctx.home, "runtime", "reflex-cc.js");
      assertSafeDir(ctx.detectedDir);
      assertSafeFile(join(ctx.detectedDir, "settings.json"));
      const res = uninstallClaudeSettings({ configDir: ctx.detectedDir, scriptPath, dryRun: ctx.dryRun });
      if (!res.ok) {
        throw new HostOperationError(1, {
          code: res.code ?? "SETTINGS_ERROR",
          file: res.path,
          message: res.error ?? `Failed to uninstall Claude Code hooks from ${res.path}`,
        });
      }
      return {
        host: "claude-code",
        action: "uninstall",
        changed: res.changed,
        dryRun: ctx.dryRun,
        path: res.path,
        ...(res.backupPath ? { backupPath: res.backupPath } : {}),
        eventsAffected: res.eventsAffected,
        diff: res.diff,
      };
    },
  },

  codex: {
    id: "codex",
    displayName: "Codex CLI",
    kind: "hook",
    supportsLocal: true,
    supportsPlugin: true,
    hasGlobalPause: true,
    stateDir: "codex",
    journalPrefix: "dev.reflex.codex",
    pausedKey: "codex",
    localHint: ".codex",
    globalHint: "~/.codex",
    toolInputOptions: CODEX_TOOL_INPUT_OPTIONS,
    detect(env, cwd, local) {
      const osHome = resolveOsHome(env);
      const absCwd = resolve(cwd);
      const override = env.CODEX_HOME?.trim();
      const userDir = override ? resolve(override) : join(osHome, ".codex");
      const localDir = join(absCwd, ".codex");
      const useLocal = local || (!override && !existsSync(userDir) && existsSync(join(localDir, "hooks.json")));
      const dir = useLocal ? localDir : userDir;
      const detected = useLocal ? existsSync(localDir) : existsSync(userDir);
      return { dir, detected, ...(useLocal ? { local: true } : {}) };
    },
    install(ctx) {
      const scriptPath = join(ctx.home, "runtime", "reflex-hook.js");
      if (ctx.plugin) {
        assertSafeDir(join(ctx.targetDir, ".codex-plugin"));
        assertSafeFile(join(ctx.targetDir, ".codex-plugin", "plugin.json"));
        assertSafeFile(join(ctx.targetDir, "hooks.json"));
        const preflight = installCodexPlugin({ root: ctx.targetDir, scriptPath, dryRun: true });
        if (!preflight.ok) {
          throw new HostOperationError(1, {
            code: preflight.code ?? (preflight.hooksResult.ok ? "PLUGIN_ERROR" : (preflight.hooksResult.code ?? "HOOKS_ERROR")),
            file: preflight.hooksResult.ok ? preflight.pluginPath : preflight.hooksPath,
            message: preflight.error ?? "Failed to install Codex plugin",
          });
        }
        preflightRuntimeBundles(ctx, "reflex-hook.js");
        if (ctx.dryRun) {
          return {
            host: "codex",
            action: "install",
            changed: preflight.changed,
            dryRun: true,
            path: preflight.hooksPath,
            pluginPath: preflight.pluginPath,
            scriptPath,
            eventsAffected: preflight.hooksResult.eventsAffected,
            diff: [preflight.pluginDiff, preflight.hooksResult.diff].filter(Boolean).join("\n"),
          };
        }
        copyRuntimeBundles(ctx, "reflex-hook.js");
        const res = installCodexPlugin({ root: ctx.targetDir, scriptPath, dryRun: false });
        if (!res.ok) {
          throw new HostOperationError(1, {
            code: res.code ?? (res.hooksResult.ok ? "PLUGIN_ERROR" : (res.hooksResult.code ?? "HOOKS_ERROR")),
            file: res.hooksResult.ok ? res.pluginPath : res.hooksPath,
            message: res.error ?? "Failed to install Codex plugin",
          });
        }
        return {
          host: "codex",
          action: "install",
          changed: res.changed,
          dryRun: false,
          path: res.hooksPath,
          pluginPath: res.pluginPath,
          scriptPath,
          ...(res.hooksResult.ok && res.hooksResult.backupPath ? { backupPath: res.hooksResult.backupPath } : {}),
          eventsAffected: res.hooksResult.eventsAffected,
          diff: [res.pluginDiff, res.hooksResult.diff].filter(Boolean).join("\n"),
        };
      }

      assertSafeDir(ctx.detectedDir);
      assertSafeFile(join(ctx.detectedDir, "hooks.json"));
      const preflight = installCodexHooks({ codexDir: ctx.detectedDir, scriptPath, dryRun: true });
      if (!preflight.ok) {
        throw new HostOperationError(1, {
          code: preflight.code ?? "HOOKS_ERROR",
          file: preflight.path,
          message: preflight.error ?? `Refused to modify ${preflight.path}`,
          hint: preflight.code === "SYMLINK_REFUSED"
            ? `Replace the symlink at ${preflight.path} with a regular file and re-run reflex init.`
            : "Fix the malformed JSON in hooks.json and re-run reflex init.",
        });
      }
      preflightRuntimeBundles(ctx, "reflex-hook.js");
      if (ctx.dryRun) {
        return {
          host: "codex",
          action: "install",
          changed: preflight.changed,
          dryRun: true,
          path: preflight.path,
          scriptPath,
          eventsAffected: preflight.eventsAffected,
          diff: preflight.diff,
        };
      }
      copyRuntimeBundles(ctx, "reflex-hook.js");
      const res = installCodexHooks({ codexDir: ctx.detectedDir, scriptPath, dryRun: false });
      if (!res.ok) {
        throw new HostOperationError(1, {
          code: res.code ?? "HOOKS_ERROR",
          file: res.path,
          message: res.error ?? `Failed to update ${res.path}`,
        });
      }
      return {
        host: "codex",
        action: "install",
        changed: res.changed,
        dryRun: false,
        path: res.path,
        scriptPath,
        ...(res.backupPath ? { backupPath: res.backupPath } : {}),
        eventsAffected: res.eventsAffected,
        diff: res.diff,
      };
    },
    uninstall(ctx) {
      const scriptPath = join(ctx.home, "runtime", "reflex-hook.js");
      assertSafeDir(ctx.detectedDir);
      assertSafeFile(join(ctx.detectedDir, "hooks.json"));
      const res = uninstallCodexHooks({ codexDir: ctx.detectedDir, scriptPath, dryRun: ctx.dryRun });
      if (!res.ok) {
        throw new HostOperationError(1, {
          code: res.code ?? "HOOKS_ERROR",
          file: res.path,
          message: res.error ?? `Failed to uninstall Codex hooks from ${res.path}`,
        });
      }
      return {
        host: "codex",
        action: "uninstall",
        changed: res.changed,
        dryRun: ctx.dryRun,
        path: res.path,
        ...(res.backupPath ? { backupPath: res.backupPath } : {}),
        eventsAffected: res.eventsAffected,
        diff: res.diff,
      };
    },
  },

  pi: {
    id: "pi",
    displayName: "Pi",
    kind: "extension",
    supportsLocal: false,
    supportsPlugin: false,
    hasGlobalPause: false,
    globalHint: "~/.pi/agent",
    detect(env, _cwd, local) {
      const osHome = resolveOsHome(env);
      const override = env.PI_CODING_AGENT_DIR?.trim();
      const dir = override ? resolve(override) : join(osHome, ".pi", "agent");
      const detected = !local && (existsSync(dir) || (!override && existsSync(join(osHome, ".pi"))));
      return { dir, detected };
    },
    install: (ctx) => initExtensionHost("pi", ctx, false),
    uninstall: (ctx) => initExtensionHost("pi", ctx, true),
  },

  omp: {
    id: "omp",
    displayName: "OMP",
    kind: "extension",
    supportsLocal: false,
    supportsPlugin: false,
    hasGlobalPause: false,
    globalHint: "~/.omp/agent",
    detect(env, _cwd, local) {
      const osHome = resolveOsHome(env);
      const override = env.OMP_AGENT_DIR?.trim();
      const dir = override ? resolve(override) : join(osHome, ".omp", "agent");
      const detected = !local && (existsSync(dir) || (!override && existsSync(join(osHome, ".omp"))));
      return { dir, detected };
    },
    install: (ctx) => initExtensionHost("omp", ctx, false),
    uninstall: (ctx) => initExtensionHost("omp", ctx, true),
  },

  antigravity: {
    id: "antigravity",
    displayName: "Antigravity",
    kind: "plugin",
    supportsLocal: true,
    supportsPlugin: true,
    hasGlobalPause: true,
    stateDir: "antigravity",
    journalPrefix: "dev.reflex.antigravity",
    pausedKey: "antigravity",
    localHint: ".agents/plugins/reflex",
    globalHint: "~/.gemini/config/plugins/reflex",
    toolInputOptions: ANTIGRAVITY_TOOL_INPUT_OPTIONS,
    detect(env, cwd, local) {
      const osHome = resolveOsHome(env);
      const absCwd = resolve(cwd);
      const override =
        env.ANTIGRAVITY_CONFIG_DIR?.trim() ||
        env.GEMINI_CONFIG?.trim() ||
        env.GEMINI_CONFIG_DIR?.trim();
      const userDir = override ? resolve(override) : join(osHome, ".gemini", "config");
      const localDir = join(absCwd, ".agents");
      const useLocal =
        local ||
        (!override &&
          !existsSync(userDir) &&
          existsSync(join(localDir, "plugins", "reflex", "plugin.json")));
      const dir = useLocal ? localDir : userDir;
      const detected = useLocal ? existsSync(localDir) : existsSync(userDir);
      return { dir, detected, ...(useLocal ? { local: true } : {}) };
    },
    install(ctx) {
      const scriptPath = join(ctx.home, "runtime", "reflex-hook.js");
      const installOpts = ctx.plugin
        ? { dir: ctx.targetDir, scriptPath, env: ctx.env }
        : ctx.local
          ? { local: true, dir: ctx.targetDir, scriptPath, env: ctx.env }
          : { configDir: ctx.detectedDir, scriptPath, env: ctx.env };

      const preflight = installAntigravityPlugin({ ...installOpts, dryRun: true });
      if (!preflight.ok) {
        throw new HostOperationError(1, {
          code: preflight.code ?? "PLUGIN_ERROR",
          file: preflight.path,
          message: preflight.error ?? `Refused to modify ${preflight.path}`,
          hint: preflight.code === "SYMLINK_REFUSED"
            ? `Replace the symlink at ${preflight.path} and re-run reflex init.`
            : undefined,
        });
      }
      preflightRuntimeBundles(ctx, "reflex-hook.js");
      if (ctx.dryRun) {
        return {
          host: "antigravity",
          action: "install",
          changed: preflight.changed,
          dryRun: true,
          path: preflight.hooksPath,
          pluginPath: preflight.pluginPath,
          scriptPath,
          eventsAffected: preflight.eventsAffected,
          diff: preflight.diff,
        };
      }
      copyRuntimeBundles(ctx, "reflex-hook.js");
      const res = installAntigravityPlugin({ ...installOpts, dryRun: false });
      if (!res.ok) {
        throw new HostOperationError(1, {
          code: res.code ?? "PLUGIN_ERROR",
          file: res.path,
          message: res.error ?? `Failed to install Antigravity plugin at ${res.pluginDir}`,
        });
      }
      return {
        host: "antigravity",
        action: "install",
        changed: res.changed,
        dryRun: false,
        path: res.hooksPath,
        pluginPath: res.pluginPath,
        scriptPath,
        ...(res.hooksBackupPath ? { backupPath: res.hooksBackupPath } : {}),
        eventsAffected: res.eventsAffected,
        diff: res.diff,
      };
    },
    uninstall(ctx) {
      const scriptPath = join(ctx.home, "runtime", "reflex-hook.js");
      const uninstallOpts = ctx.local
        ? { local: true, dir: ctx.targetDir, scriptPath, env: ctx.env, dryRun: ctx.dryRun }
        : { configDir: ctx.detectedDir, scriptPath, env: ctx.env, dryRun: ctx.dryRun };
      const res = uninstallAntigravityPlugin(uninstallOpts);
      if (!res.ok) {
        throw new HostOperationError(1, {
          code: res.code ?? "PLUGIN_ERROR",
          file: res.path,
          message: res.error ?? `Failed to uninstall Antigravity plugin from ${res.pluginDir}`,
        });
      }
      return {
        host: "antigravity",
        action: "uninstall",
        changed: res.changed,
        dryRun: ctx.dryRun,
        path: res.hooksPath,
        pluginPath: res.pluginPath,
        ...(res.hooksBackupPath ? { backupPath: res.hooksBackupPath } : {}),
        eventsAffected: res.eventsAffected,
        diff: res.diff,
      };
    },
  },

  hermes: {
    id: "hermes",
    displayName: "Hermes Agent",
    kind: "plugin",
    supportsLocal: true,
    supportsPlugin: true,
    hasGlobalPause: true,
    stateDir: "hermes",
    journalPrefix: "dev.reflex.hermes",
    pausedKey: "hermes",
    localHint: ".hermes/plugins/reflex",
    globalHint: "~/.hermes/plugins/reflex",
    toolInputOptions: HERMES_TOOL_INPUT_OPTIONS,
    detect(env, cwd, local) {
      const osHome = resolveOsHome(env);
      const absCwd = resolve(cwd);
      const override = env.HERMES_HOME?.trim();
      const userDir = override ? resolve(override) : join(osHome, ".hermes");
      const localDir = join(absCwd, ".hermes");
      const useLocal =
        local ||
        (!override &&
          !existsSync(userDir) &&
          existsSync(join(localDir, "plugins", "reflex", "plugin.yaml")));
      const dir = useLocal ? localDir : userDir;
      const detected = useLocal ? existsSync(localDir) : existsSync(userDir);
      return { dir, detected, ...(useLocal ? { local: true } : {}) };
    },
    install(ctx) {
      const scriptPath = join(ctx.home, "runtime", "reflex-hook.js");
      const installOpts = ctx.plugin
        ? { pluginDir: ctx.targetDir, scriptPath, env: ctx.env }
        : { hermesDir: ctx.detectedDir, scriptPath, env: ctx.env };

      const preflight = installHermesPlugin({ ...installOpts, dryRun: true });
      if (!preflight.ok) {
        throw new HostOperationError(1, {
          code: preflight.code ?? "PLUGIN_ERROR",
          file: preflight.path,
          message: preflight.error ?? `Refused to modify ${preflight.path}`,
          hint: preflight.code === "SYMLINK_REFUSED"
            ? `Replace the symlink at ${preflight.path} and re-run reflex init.`
            : undefined,
        });
      }
      preflightRuntimeBundles(ctx, "reflex-hook.js");
      if (ctx.dryRun) {
        return {
          host: "hermes",
          action: "install",
          changed: preflight.changed,
          dryRun: true,
          path: preflight.yamlPath,
          pluginPath: preflight.yamlPath,
          scriptPath,
          diff: preflight.diff,
        };
      }
      copyRuntimeBundles(ctx, "reflex-hook.js");
      const res = installHermesPlugin({ ...installOpts, dryRun: false });
      if (!res.ok) {
        throw new HostOperationError(1, {
          code: res.code ?? "PLUGIN_ERROR",
          file: res.path,
          message: res.error ?? `Failed to install Hermes plugin at ${res.pluginDir}`,
        });
      }
      return {
        host: "hermes",
        action: "install",
        changed: res.changed,
        dryRun: false,
        path: res.yamlPath,
        pluginPath: res.yamlPath,
        scriptPath,
        ...(res.backupPath ? { backupPath: res.backupPath } : {}),
        diff: res.diff,
      };
    },
    uninstall(ctx) {
      const scriptPath = join(ctx.home, "runtime", "reflex-hook.js");
      const res = uninstallHermesPlugin({
        hermesDir: ctx.detectedDir,
        scriptPath,
        env: ctx.env,
        dryRun: ctx.dryRun,
      });
      if (!res.ok) {
        throw new HostOperationError(1, {
          code: res.code ?? "PLUGIN_ERROR",
          file: res.path,
          message: res.error ?? `Failed to uninstall Hermes plugin from ${res.pluginDir}`,
        });
      }
      return {
        host: "hermes",
        action: "uninstall",
        changed: res.changed,
        dryRun: ctx.dryRun,
        path: res.yamlPath,
        pluginPath: res.yamlPath,
        ...(res.backupPath ? { backupPath: res.backupPath } : {}),
        diff: res.diff,
      };
    },
  },

  openclaw: {
    id: "openclaw",
    displayName: "OpenClaw",
    kind: "plugin",
    supportsLocal: false,
    supportsPlugin: true,
    hasGlobalPause: true,
    stateDir: "openclaw",
    journalPrefix: "dev.reflex.openclaw",
    pausedKey: "openclaw",
    globalHint: "~/.openclaw/extensions/reflex",
    toolInputOptions: OPENCLAW_TOOL_INPUT_OPTIONS,
    detect(env, _cwd, local) {
      const dir = openclawHome(env);
      const detected = !local && existsSync(dir);
      return { dir, detected };
    },
    install(ctx) {
      const res = installOpenClawPlugin({
        ...(ctx.plugin ? { extDir: ctx.targetDir } : { openclawDir: ctx.detectedDir }),
        distDir: ctx.dist,
        dryRun: ctx.dryRun,
        env: ctx.env,
      });
      if (!res.ok) {
        throw new HostOperationError(1, {
          code: res.code,
          file: res.path,
          message: res.error,
          hint: res.code === "MISSING_DIST_BUNDLE"
            ? 'Run "pnpm build" from the reflex package root before running reflex init.'
            : res.code === "SYMLINK_REFUSED"
              ? `Replace the symlink at ${res.path} and re-run reflex init.`
              : undefined,
        });
      }
      return {
        host: "openclaw",
        action: "install",
        changed: res.changed,
        dryRun: ctx.dryRun,
        path: res.scriptPath,
        pluginPath: res.pluginPath,
        scriptPath: res.scriptPath,
        ...(res.backupPaths?.[0] ? { backupPath: res.backupPaths[0] } : {}),
        diff: res.diff,
      };
    },
    uninstall(ctx) {
      const res = uninstallOpenClawPlugin({
        openclawDir: ctx.detectedDir,
        distDir: ctx.dist,
        dryRun: ctx.dryRun,
        env: ctx.env,
      });
      if (!res.ok) {
        throw new HostOperationError(1, {
          code: res.code,
          file: res.path,
          message: res.error,
        });
      }
      return {
        host: "openclaw",
        action: "uninstall",
        changed: res.changed,
        dryRun: ctx.dryRun,
        path: res.scriptPath,
        pluginPath: res.pluginPath,
        diff: res.diff,
      };
    },
  },
};

export function implementedHosts(): KnownHostName[] {
  return HOST_ORDER.filter((host) => HOST_REGISTRY[host] !== undefined);
}

export function hookHosts(): HostDescriptor[] {
  return implementedHosts()
    .map((host) => HOST_REGISTRY[host]!)
    .filter((desc) => desc.hasGlobalPause);
}

export function getHostDescriptor(host: string): HostDescriptor | undefined {
  return Object.hasOwn(HOST_REGISTRY, host) ? HOST_REGISTRY[host as KnownHostName] : undefined;
}
