// `reflex init` — auto-detect installed hosts and install/uninstall Reflex hooks & extensions safely.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { installClaudeSettings, uninstallClaudeSettings } from "../claude-code/settings.ts";
import { installCodexHooks, installCodexPlugin, uninstallCodexHooks } from "../codex/settings.ts";
import { distDir, hostDirs, resolveReflexHome } from "./project.ts";
import { CliError, emitJson, type CliIO, type CliOptionSpec, type CliRegistry } from "./registry.ts";

type HostName = "claude-code" | "codex" | "pi" | "omp";
type HostTarget = "auto" | HostName;

const HOST_CHOICES = ["auto", "claude-code", "codex", "pi", "omp"] as const;
const HOST_ORDER: readonly HostName[] = ["claude-code", "codex", "pi", "omp"];

const INIT_OPTIONS: readonly CliOptionSpec[] = [
  {
    name: "host",
    type: "string",
    valueName: "<target>",
    choices: HOST_CHOICES,
    description: "Target host to configure (default: auto).",
  },
  { name: "dry-run", type: "boolean", description: "Preview planned changes and diffs without modifying files." },
  { name: "yes", short: "y", type: "boolean", description: "Confirm installation non-interactively." },
  { name: "uninstall", type: "boolean", description: "Remove Reflex hooks/extensions from the selected host(s)." },
  { name: "plugin", type: "boolean", description: "For Codex: generate .codex-plugin/plugin.json and sibling hooks.json in --dir." },
  { name: "local", type: "boolean", description: "Target project-local .claude / .codex directories under --dir." },
  { name: "dir", type: "string", valueName: "<path>", description: "Project root for --plugin or --local (default: cwd)." },
];

export interface HostInitResult {
  host: HostName;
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

function assertSafeDir(dirPath: string): void {
  let st;
  try {
    st = lstatSync(dirPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new CliError(1, {
      code: "READ_ERROR",
      file: dirPath,
      message: `Failed to inspect directory ${dirPath}: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new CliError(1, {
      code: "SYMLINK_REFUSED",
      file: dirPath,
      message: st.isSymbolicLink()
        ? `Refusing symlinked directory: ${dirPath}`
        : `Expected directory (found non-directory): ${dirPath}`,
      hint: `Replace ${dirPath} with a regular directory and re-run reflex init.`,
    });
  }
}

function assertSafeFile(filePath: string): void {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new CliError(1, {
      code: "READ_ERROR",
      file: filePath,
      message: `Failed to inspect file ${filePath}: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new CliError(1, {
      code: "SYMLINK_REFUSED",
      file: filePath,
      message: st.isSymbolicLink()
        ? `Refusing symlinked file: ${filePath}`
        : `Expected regular file (found non-regular file): ${filePath}`,
      hint: `Remove or replace ${filePath} with a regular file and re-run reflex init.`,
    });
  }
}

function filesDiffer(srcPath: string, destPath: string): boolean {
  if (!existsSync(destPath)) return true;
  try {
    return !readFileSync(srcPath).equals(readFileSync(destPath));
  } catch {
    return true;
  }
}

function preflightRuntimeBundle(
  dist: string,
  home: string,
  bundleName: string,
): { srcBundle: string; runtimeDir: string; chunks: string[]; staleChunks: string[]; srcHosts: string } {
  const srcBundle = join(dist, bundleName);
  if (!existsSync(srcBundle)) {
    throw new CliError(1, {
      code: "MISSING_DIST_BUNDLE",
      file: srcBundle,
      message: `Built runtime bundle not found: ${srcBundle}`,
      hint: 'Run "pnpm build" from the reflex package root before running reflex init.',
    });
  }
  const runtimeDir = join(home, "runtime");
  assertSafeDir(runtimeDir);
  const chunks = readdirSync(dist).filter((f) => /^chunk-.*\.js$/.test(f));
  const staleChunks = existsSync(runtimeDir)
    ? readdirSync(runtimeDir).filter((f) => /^chunk-.*\.js$/.test(f) && !chunks.includes(f))
    : [];

  assertSafeFile(join(runtimeDir, bundleName));
  for (const chunk of chunks) {
    assertSafeFile(join(runtimeDir, chunk));
  }
  for (const stale of staleChunks) {
    assertSafeFile(join(runtimeDir, stale));
  }
  const srcHosts = join(dist, "hosts.json");
  assertSafeFile(join(runtimeDir, "hosts.json"));
  assertSafeFile(join(runtimeDir, "package.json"));

  return { srcBundle, runtimeDir, chunks, staleChunks, srcHosts };
}

function copyRuntimeBundle(dist: string, home: string, bundleName: string): string {
  const { srcBundle, runtimeDir, chunks, staleChunks, srcHosts } = preflightRuntimeBundle(dist, home, bundleName);
  mkdirSync(runtimeDir, { recursive: true });
  for (const f of staleChunks) {
    rmSync(join(runtimeDir, f), { force: true });
  }
  const destBundle = join(runtimeDir, bundleName);
  copyFileSync(srcBundle, destBundle);
  for (const chunk of chunks) {
    copyFileSync(join(dist, chunk), join(runtimeDir, chunk));
  }

  if (existsSync(srcHosts)) {
    copyFileSync(srcHosts, join(runtimeDir, "hosts.json"));
  }
  const pkgPath = join(runtimeDir, "package.json");
  const pkgContent = '{"type":"module"}\n';
  if (!existsSync(pkgPath) || readFileSync(pkgPath, "utf8") !== pkgContent) {
    writeFileSync(pkgPath, pkgContent, "utf8");
  }
  return destBundle;
}

function initExtensionHost(
  host: "pi" | "omp",
  agentDir: string,
  dist: string,
  dryRun: boolean,
  uninstall: boolean,
): HostInitResult {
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
    if (!dryRun && changed) {
      rmSync(destScript, { force: true });
      rmSync(destHosts, { force: true });
    }
    return {
      host,
      action: "uninstall",
      changed,
      dryRun,
      path: destScript,
      diff: changed ? `--- ${destScript}\n+++ /dev/null\n` : "",
    };
  }

  const bundleName = host === "pi" ? "reflex-pi.js" : "reflex.js";
  const srcScript = join(dist, bundleName);
  if (!existsSync(srcScript)) {
    throw new CliError(1, {
      code: "MISSING_DIST_BUNDLE",
      file: srcScript,
      message: `Built extension bundle not found: ${srcScript}`,
      hint: 'Run "pnpm build" before running reflex init.',
    });
  }
  const srcHosts = join(dist, "hosts.json");
  const scriptChanged = filesDiffer(srcScript, destScript);
  const hostsChanged = existsSync(srcHosts) && filesDiffer(srcHosts, destHosts);
  const changed = scriptChanged || hostsChanged;

  if (!dryRun && changed) {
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
    dryRun,
    path: destScript,
    scriptPath: destScript,
    diff: changed ? `--- ${existsSync(destScript) ? destScript : "/dev/null"}\n+++ ${destScript}\n` : "",
  };
}

export function registerInitCommand(registry: CliRegistry): void {
  registry.register({
    name: "init",
    summary: "Detect installed coding-agent hosts and configure Reflex hooks or extensions",
    usage: "reflex init [--host auto|claude-code|codex|pi|omp] [--dry-run] [--yes] [--uninstall] [--plugin] [--local] [--dir <path>] [--json]",
    options: INIT_OPTIONS,
    examples: [
      "reflex init --host auto --dry-run --json",
      "reflex init --host auto --yes --json",
      "reflex init --host claude-code --yes",
      "reflex init --host codex --plugin --dir . --yes",
      "reflex init --host claude-code --uninstall --dry-run",
    ],
    run(args, io) {
      const requestedHost = (args.getString("host") ?? "auto") as HostTarget;
      const dryRun = args.getBoolean("dry-run");
      const uninstall = args.getBoolean("uninstall");
      const plugin = args.getBoolean("plugin");
      const local = args.getBoolean("local");
      const targetDir = resolve(io.cwd, args.getString("dir") ?? io.cwd);

      if (plugin && uninstall) {
        throw new CliError(2, {
          code: "MUTUALLY_EXCLUSIVE_FLAGS",
          message: "--plugin and --uninstall cannot be used together",
          hint: "Use --uninstall without --plugin to remove Reflex hooks from hooks.json.",
        });
      }
      if (plugin && requestedHost !== "codex" && requestedHost !== "auto") {
        throw new CliError(2, {
          code: "UNSUPPORTED_OPTION",
          message: `--plugin is only supported with --host codex (got --host ${requestedHost})`,
        });
      }
      if (local && (requestedHost === "pi" || requestedHost === "omp")) {
        throw new CliError(2, {
          code: "UNSUPPORTED_OPTION",
          message: `--local is only supported with --host claude-code, codex, or auto (got --host ${requestedHost})`,
          hint: `Omit --local to configure user-level ${requestedHost} extensions, or use --host claude-code or --host codex with --local.`,
        });
      }

      const detectedMap = hostDirs(io.env, targetDir, local);
      const selected: HostName[] =
        requestedHost === "auto"
          ? HOST_ORDER.filter((h) => detectedMap[h].detected)
          : [requestedHost];

      if (requestedHost === "auto" && selected.length === 0) {
        if (args.json) {
          emitJson(io, {
            mode: uninstall ? "uninstall" : "install",
            host: requestedHost,
            dryRun,
            detected: [],
            hosts: [],
            changed: false,
          });
        } else {
          const checked = local
            ? `${join(targetDir, ".claude")}, ${join(targetDir, ".codex")}`
            : "~/.claude, ~/.codex, ~/.pi/agent, ~/.omp/agent";
          io.stdout(
            `reflex init: no installed host directories detected (checked ${checked}).\n` +
              (local
                ? "Re-run with --host <claude-code|codex> to install a specific project-local host.\n"
                : "Re-run with --host <claude-code|codex|pi|omp> to install a specific host.\n"),
          );
        }
        return 0;
      }

      const home = resolveReflexHome(io.env);
      const dist = distDir();

      const executeForHost = (host: HostName, passDryRun: boolean): HostInitResult => {
        const info = detectedMap[host];
        if (host === "claude-code") {
          const scriptPath = join(home, "runtime", "reflex-cc.js");
          assertSafeDir(info.dir);
          assertSafeFile(join(info.dir, "settings.json"));
          if (uninstall) {
            const res = uninstallClaudeSettings({ configDir: info.dir, scriptPath, dryRun: passDryRun });
            if (!res.ok) {
              throw new CliError(1, {
                code: res.code ?? "SETTINGS_ERROR",
                file: res.path,
                message: res.error ?? `Failed to uninstall Claude Code hooks from ${res.path}`,
              });
            }
            return {
              host,
              action: "uninstall",
              changed: res.changed,
              dryRun: passDryRun,
              path: res.path,
              ...(res.backupPath ? { backupPath: res.backupPath } : {}),
              eventsAffected: res.eventsAffected,
              diff: res.diff,
            };
          }

          const preflight = installClaudeSettings({ configDir: info.dir, scriptPath, dryRun: true });
          if (!preflight.ok) {
            throw new CliError(1, {
              code: preflight.code ?? "SETTINGS_ERROR",
              file: preflight.path,
              message: preflight.error ?? `Refused to modify ${preflight.path}`,
              hint: preflight.code === "SYMLINK_REFUSED"
                ? `Replace the symlink at ${preflight.path} with a regular file and re-run reflex init.`
                : "Fix the malformed JSON in settings.json and re-run reflex init.",
            });
          }
          preflightRuntimeBundle(dist, home, "reflex-cc.js");
          if (passDryRun) {
            return {
              host,
              action: "install",
              changed: preflight.changed,
              dryRun: true,
              path: preflight.path,
              scriptPath,
              eventsAffected: preflight.eventsAffected,
              diff: preflight.diff,
            };
          }
          copyRuntimeBundle(dist, home, "reflex-cc.js");
          const res = installClaudeSettings({ configDir: info.dir, scriptPath, dryRun: false });
          if (!res.ok) {
            throw new CliError(1, {
              code: res.code ?? "SETTINGS_ERROR",
              file: res.path,
              message: res.error ?? `Failed to update ${res.path}`,
            });
          }
          return {
            host,
            action: "install",
            changed: res.changed,
            dryRun: false,
            path: res.path,
            scriptPath,
            ...(res.backupPath ? { backupPath: res.backupPath } : {}),
            eventsAffected: res.eventsAffected,
            diff: res.diff,
          };
        }

        if (host === "codex") {
          const scriptPath = join(home, "runtime", "reflex-hook.js");
          if (uninstall) {
            assertSafeDir(info.dir);
            assertSafeFile(join(info.dir, "hooks.json"));
            const res = uninstallCodexHooks({ codexDir: info.dir, scriptPath, dryRun: passDryRun });
            if (!res.ok) {
              throw new CliError(1, {
                code: res.code ?? "HOOKS_ERROR",
                file: res.path,
                message: res.error ?? `Failed to uninstall Codex hooks from ${res.path}`,
              });
            }
            return {
              host,
              action: "uninstall",
              changed: res.changed,
              dryRun: passDryRun,
              path: res.path,
              ...(res.backupPath ? { backupPath: res.backupPath } : {}),
              eventsAffected: res.eventsAffected,
              diff: res.diff,
            };
          }

          if (plugin) {
            assertSafeDir(join(targetDir, ".codex-plugin"));
            assertSafeFile(join(targetDir, ".codex-plugin", "plugin.json"));
            assertSafeFile(join(targetDir, "hooks.json"));
            const preflight = installCodexPlugin({ root: targetDir, scriptPath, dryRun: true });
            if (!preflight.ok) {
              throw new CliError(1, {
                code: preflight.code ?? (preflight.hooksResult.ok ? "PLUGIN_ERROR" : (preflight.hooksResult.code ?? "HOOKS_ERROR")),
                file: preflight.hooksResult.ok ? preflight.pluginPath : preflight.hooksPath,
                message: preflight.error ?? "Failed to install Codex plugin",
              });
            }
            preflightRuntimeBundle(dist, home, "reflex-hook.js");
            if (passDryRun) {
              return {
                host,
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
            copyRuntimeBundle(dist, home, "reflex-hook.js");
            const res = installCodexPlugin({ root: targetDir, scriptPath, dryRun: false });
            if (!res.ok) {
              throw new CliError(1, {
                code: res.code ?? (res.hooksResult.ok ? "PLUGIN_ERROR" : (res.hooksResult.code ?? "HOOKS_ERROR")),
                file: res.hooksResult.ok ? res.pluginPath : res.hooksPath,
                message: res.error ?? "Failed to install Codex plugin",
              });
            }
            return {
              host,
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

          assertSafeDir(info.dir);
          assertSafeFile(join(info.dir, "hooks.json"));
          const preflight = installCodexHooks({ codexDir: info.dir, scriptPath, dryRun: true });
          if (!preflight.ok) {
            throw new CliError(1, {
              code: preflight.code ?? "HOOKS_ERROR",
              file: preflight.path,
              message: preflight.error ?? `Refused to modify ${preflight.path}`,
              hint: preflight.code === "SYMLINK_REFUSED"
                ? `Replace the symlink at ${preflight.path} with a regular file and re-run reflex init.`
                : "Fix the malformed JSON in hooks.json and re-run reflex init.",
            });
          }
          preflightRuntimeBundle(dist, home, "reflex-hook.js");
          if (passDryRun) {
            return {
              host,
              action: "install",
              changed: preflight.changed,
              dryRun: true,
              path: preflight.path,
              scriptPath,
              eventsAffected: preflight.eventsAffected,
              diff: preflight.diff,
            };
          }
          copyRuntimeBundle(dist, home, "reflex-hook.js");
          const res = installCodexHooks({ codexDir: info.dir, scriptPath, dryRun: false });
          if (!res.ok) {
            throw new CliError(1, {
              code: res.code ?? "HOOKS_ERROR",
              file: res.path,
              message: res.error ?? `Failed to update ${res.path}`,
            });
          }
          return {
            host,
            action: "install",
            changed: res.changed,
            dryRun: false,
            path: res.path,
            scriptPath,
            ...(res.backupPath ? { backupPath: res.backupPath } : {}),
            eventsAffected: res.eventsAffected,
            diff: res.diff,
          };
        }

        // pi or omp
        return initExtensionHost(host, info.dir, dist, passDryRun, uninstall);
      };

      // Preflight all selected hosts before mutating disk so multi-host auto init fails closed cleanly.
      const preflightResults = selected.map((host) => executeForHost(host, true));
      const results: HostInitResult[] = dryRun
        ? preflightResults
        : selected.map((host) => executeForHost(host, false));

      const anyChanged = results.some((r) => r.changed);
      if (args.json) {
        emitJson(io, {
          mode: uninstall ? "uninstall" : "install",
          host: requestedHost,
          dryRun,
          detected: HOST_ORDER.filter((h) => detectedMap[h].detected),
          hosts: results,
          changed: anyChanged,
        });
        return 0;
      }

      const lines: string[] = [];
      for (const r of results) {
        const statusTag = dryRun
          ? r.changed
            ? "would update"
            : "already up to date"
          : r.changed
            ? r.action === "uninstall"
              ? "uninstalled"
              : "installed"
            : "already up to date";
        lines.push(`reflex init [${r.host}]: ${statusTag} (${r.path})`);
        if (r.pluginPath) lines.push(`  plugin manifest: ${r.pluginPath}`);
        if (r.backupPath) lines.push(`  backup: ${r.backupPath}`);
        if (dryRun && r.diff) lines.push(r.diff.trimEnd());
      }
      io.stdout(`${lines.join("\n")}\n`);
      return 0;
    },
  });
}
