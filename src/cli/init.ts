// `reflex init` — auto-detect installed hosts and install/uninstall Reflex hooks & extensions safely.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertSafeDir, assertSafeFile, ConfigFsError } from "../hooks/config-fs.ts";
import {
  getHostDescriptor,
  HOST_REGISTRY,
  HostOperationError,
  implementedHosts,
  type HostInitResult,
} from "../hosts/registry.ts";
import type { KnownHostName } from "../types.ts";
import { distDir, hostDirs, resolveReflexHome } from "./project.ts";
import { CliError, emitJson, type CliOptionSpec, type CliRegistry } from "./registry.ts";

export type { HostInitResult };

type HostTarget = "auto" | KnownHostName;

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

function toCliError(err: unknown): never {
  if (err instanceof CliError) throw err;
  if (err instanceof ConfigFsError) {
    throw new CliError(1, {
      code: err.code,
      file: err.path,
      message: err.message,
      hint: err.code === "SYMLINK_REFUSED"
        ? `Replace or remove the symlink at ${err.path} and re-run reflex init.`
        : undefined,
    });
  }
  if (err instanceof HostOperationError) {
    throw new CliError(err.exitCode, {
      code: err.code,
      ...(err.file ? { file: err.file } : {}),
      message: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
    });
  }
  throw err;
}

export function registerInitCommand(registry: CliRegistry): void {
  const hosts = implementedHosts();
  const hostChoices = ["auto", ...hosts] as const;
  const localHosts = hosts.filter((h) => HOST_REGISTRY[h]?.supportsLocal);
  const pluginHosts = hosts.filter((h) => HOST_REGISTRY[h]?.supportsPlugin);

  const initOptions: readonly CliOptionSpec[] = [
    {
      name: "host",
      type: "string",
      valueName: "<target>",
      choices: hostChoices,
      description: "Target host to configure (default: auto).",
    },
    { name: "dry-run", type: "boolean", description: "Preview planned changes and diffs without modifying files." },
    { name: "yes", short: "y", type: "boolean", description: "Confirm installation non-interactively." },
    { name: "uninstall", type: "boolean", description: "Remove Reflex hooks/extensions from the selected host(s)." },
    { name: "plugin", type: "boolean", description: "Generate a standalone plugin directory in --dir for plugin-capable hosts." },
    { name: "local", type: "boolean", description: "Target project-local host directories under --dir." },
    { name: "dir", type: "string", valueName: "<path>", description: "Project root for --plugin or --local (default: cwd)." },
  ];

  registry.register({
    name: "init",
    summary: "Detect installed coding-agent hosts and configure Reflex hooks or extensions",
    usage: `reflex init [--host ${hostChoices.join("|")}] [--dry-run] [--yes] [--uninstall] [--plugin] [--local] [--dir <path>] [--json]`,
    options: initOptions,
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
          hint: "Use --uninstall without --plugin to remove Reflex hooks or extensions.",
        });
      }
      if (plugin && requestedHost !== "auto") {
        const desc = getHostDescriptor(requestedHost);
        if (!desc?.supportsPlugin) {
          throw new CliError(2, {
            code: "UNSUPPORTED_OPTION",
            message: `--plugin is only supported with --host ${pluginHosts.join(", ")} (got --host ${requestedHost})`,
          });
        }
      }
      if (local && requestedHost !== "auto") {
        const desc = getHostDescriptor(requestedHost);
        if (!desc?.supportsLocal) {
          throw new CliError(2, {
            code: "UNSUPPORTED_OPTION",
            message: `--local is only supported with --host ${localHosts.join(", ")}, or auto (got --host ${requestedHost})`,
            hint: `Omit --local to configure user-level ${requestedHost} extensions, or use --local with ${localHosts.join(" / ")}.`,
          });
        }
      }

      const detectedMap = hostDirs(io.env, targetDir, local);
      const detectedHosts = hosts.filter((h) => {
        if (!detectedMap[h]?.detected) return false;
        const desc = HOST_REGISTRY[h]!;
        if (plugin && !desc.supportsPlugin) return false;
        if (local && !desc.supportsLocal) return false;
        return true;
      });

      const selected: KnownHostName[] = requestedHost === "auto" ? detectedHosts : [requestedHost];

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
            ? localHosts.map((h) => join(targetDir, HOST_REGISTRY[h]?.localHint ?? `.${h}`)).join(", ")
            : hosts.map((h) => HOST_REGISTRY[h]?.globalHint ?? h).join(", ");
          io.stdout(
            `reflex init: no installed host directories detected (checked ${checked}).\n` +
              (local
                ? `Re-run with --host <${localHosts.join("|")}> to install a specific project-local host.\n`
                : plugin
                  ? `Re-run with --host <${pluginHosts.join("|")}> --plugin to generate a standalone plugin.\n`
                  : `Re-run with --host <${hosts.join("|")}> to install a specific host.\n`),
          );
        }
        return 0;
      }

      const home = resolveReflexHome(io.env);
      const dist = distDir();

      const executeForHost = (host: KnownHostName, passDryRun: boolean): HostInitResult => {
        const desc = getHostDescriptor(host);
        const info = detectedMap[host];
        if (!desc || !info) {
          throw new CliError(2, {
            code: "UNSUPPORTED_OPTION",
            message: `Unknown or unimplemented host "${host}"`,
          });
        }
        const ctx = {
          env: io.env,
          home,
          dist,
          targetDir,
          detectedDir: info.dir,
          local,
          plugin,
          dryRun: passDryRun,
          preflightRuntimeBundle: (bundleName: string) => {
            preflightRuntimeBundle(dist, home, bundleName);
          },
          copyRuntimeBundle: (bundleName: string) => copyRuntimeBundle(dist, home, bundleName),
        };
        try {
          return uninstall ? desc.uninstall(ctx) : desc.install(ctx);
        } catch (err) {
          toCliError(err);
        }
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
          detected: detectedHosts,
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
