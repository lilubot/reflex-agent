// Unified Node-targeted subprocess CLI entrypoint for hook-based hosts (`dist/reflex-hook.js`).
//
//   reflex-hook [--host <host>] hook <Event>        read hook JSON on stdin, emit JSON or exit 2 + stderr
//   reflex-hook [--host <host>] <Event>             shorthand for `hook <Event>`
//   reflex-hook [--host <host>] status [dir]        rules, trust, capabilities, and active flows
//   reflex-hook [--host <host>] trust [dir]         approve every current untrusted project file
//   reflex-hook [--host <host>] pause|resume        toggle global pause flag for the selected host
//   reflex-hook [--host <host>] hooks-json [path]   print hooks.json snippet (alias: `settings`)
//   reflex-hook [--host <host>] plugin-json         print plugin.json manifest (where supported)
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { antigravityDialect } from "../antigravity/adapter.ts";
import { antigravityHooksJson, antigravityPluginManifest, installedAntigravityScript } from "../antigravity/settings.ts";
import { codexDialect } from "../codex/adapter.ts";
import { codexHooksJson, codexPluginManifest, installedCodexScript } from "../codex/settings.ts";
import { hermesDialect } from "../hermes/adapter.ts";
import { installedHermesScript } from "../hermes/settings.ts";
import { hookPause, hookResume, hookStatus, hookTrust, readHookStdin, resolveHookOptions } from "./cli-ops.ts";
import { reflexHome, type EngineHookEvent } from "./constants.ts";
import { runHookEngine, type HookDialect, type HookOptions } from "./engine.ts";

export interface HookCliTarget {
  readonly dialect: HookDialect;
  readonly installedScript: (home?: string) => string;
  readonly hooksJson?: (script: string) => string;
  readonly pluginJson?: () => Record<string, unknown>;
}

const HOOK_CLI_TARGETS: Record<string, HookCliTarget> = {
  codex: {
    dialect: codexDialect,
    installedScript: (home = reflexHome()) => installedCodexScript(home),
    hooksJson: (script) => codexHooksJson(script),
    pluginJson: () => codexPluginManifest(),
  },
  antigravity: {
    dialect: antigravityDialect,
    installedScript: (home = reflexHome()) => installedAntigravityScript(home),
    hooksJson: (script) => antigravityHooksJson(script),
    pluginJson: () => antigravityPluginManifest(),
  },
  hermes: {
    dialect: hermesDialect,
    installedScript: (home = reflexHome()) => installedHermesScript(home),
  },
};

export function registerHookCliTarget(host: string, target: HookCliTarget): void {
  Object.defineProperty(HOOK_CLI_TARGETS, host, {
    value: target,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function formatUsage(host: string, target?: HookCliTarget): string {
  const hosts = Object.keys(HOOK_CLI_TARGETS).join("|");
  const events = target ? target.dialect.events.join("|") : "SessionStart|UserPromptSubmit|PreToolUse|PostToolUse|Stop";
  const subcommands = [
    `[hook] <${events}>`,
    "status [dir]",
    "trust [dir]",
    "pause",
    "resume",
    ...(!target || target.hooksJson ? ["hooks-json [script-path]"] : []),
    ...(!target || target.pluginJson ? ["plugin-json"] : []),
  ];
  return `usage: reflex-hook [--host <${hosts}>] [--home <dir>] [--kind <role>] [--provider <path>] ${subcommands.join(" | ")}`;
}

function extractHookCwd(dialect: HookDialect, event: string, rawStdin: string): string | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(rawStdin);
  } catch {
    return undefined;
  }
  try {
    const mapped = dialect.mapEvent ? dialect.mapEvent(event) : (event as EngineHookEvent);
    const parsed = mapped && dialect.parseInput ? dialect.parseInput(raw, mapped) : raw;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const cwd = (parsed as Record<string, unknown>).cwd;
      if (typeof cwd === "string" && cwd.trim().length > 0) return cwd;
    }
  } catch {
    // ignore parse errors; runHookEngine fails open on malformed input
  }
  return undefined;
}

function extractCliFlags(argv: readonly string[]): {
  host: string;
  home?: string;
  kind?: string;
  providerPaths: string[];
  rest: string[];
  error?: string;
} {
  let host = "codex";
  let home: string | undefined;
  let kind: string | undefined;
  const providerPaths: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "--host" || tok === "--home" || tok === "--kind" || tok === "--provider") {
      const next = argv[i + 1];
      if (next === undefined || next === "" || next.startsWith("-")) {
        return { host, home, kind, providerPaths, rest, error: `reflex: option ${tok} requires a value` };
      }
      if (tok === "--host") host = next;
      else if (tok === "--home") home = next;
      else if (tok === "--kind") kind = next;
      else providerPaths.push(next);
      i++;
      continue;
    }
    if (tok.startsWith("--host=") || tok.startsWith("--home=") || tok.startsWith("--kind=") || tok.startsWith("--provider=")) {
      const eq = tok.indexOf("=");
      const flag = tok.slice(0, eq);
      const val = tok.slice(eq + 1);
      if (!val) return { host, home, kind, providerPaths, rest, error: `reflex: option ${flag} requires a non-empty value` };
      if (flag === "--host") host = val;
      else if (flag === "--home") home = val;
      else if (flag === "--kind") kind = val;
      else providerPaths.push(val);
      continue;
    }
    rest.push(tok);
  }
  return { host, home, kind, providerPaths, rest };
}

export async function main(argv: string[], opts: HookOptions = {}): Promise<number> {
  const parsed = extractCliFlags(argv);
  if (parsed.error) {
    console.error(parsed.error);
    console.error(formatUsage(parsed.host));
    return 2;
  }
  const target = Object.hasOwn(HOOK_CLI_TARGETS, parsed.host) ? HOOK_CLI_TARGETS[parsed.host] : undefined;
  if (!target) {
    console.error(`reflex: unknown --host "${parsed.host}" (expected one of: ${Object.keys(HOOK_CLI_TARGETS).join(", ")})`);
    return 2;
  }
  const homeOverride = parsed.home ? resolve(parsed.home) : opts.home;
  const { dialect } = target;
  const [cmd, arg] = parsed.rest;
  const isShorthandEvent = cmd !== undefined && (dialect.events as readonly string[]).includes(cmd);

  if (cmd === "hook" || isShorthandEvent) {
    const event = isShorthandEvent ? cmd : (arg ?? "");
    if (!event) {
      console.error("reflex: hook command requires an event name");
      console.error(formatUsage(parsed.host, target));
      return 2;
    }
    try {
      const rawStdin = readHookStdin();
      const hookCwd = extractHookCwd(dialect, event, rawStdin) ?? process.cwd();
      const effectiveOpts = await resolveHookOptions(
        {
          ...opts,
          ...(homeOverride !== undefined ? { home: homeOverride } : {}),
          ...(parsed.kind !== undefined ? { kind: parsed.kind } : {}),
        },
        parsed.providerPaths,
        hookCwd,
      );
      const res = await runHookEngine(dialect, event, rawStdin, effectiveOpts);
      if (res.stdout !== undefined) process.stdout.write(`${JSON.stringify(res.stdout)}\n`);
      if (res.stderr !== undefined && res.stderr.length > 0) {
        process.stderr.write(res.stderr.endsWith("\n") ? res.stderr : `${res.stderr}\n`);
      }
      return res.exitCode;
    } catch {
      return 0;
    }
  }

  try {
    switch (cmd) {
      case "status":
        console.log(hookStatus(resolve(arg ?? process.cwd()), dialect, homeOverride));
        return 0;
      case "trust":
        console.log(hookTrust(resolve(arg ?? process.cwd()), homeOverride));
        return 0;
      case "pause":
        console.log(hookPause(dialect.stateDir, dialect.host, homeOverride));
        return 0;
      case "resume":
        console.log(hookResume(dialect.stateDir, homeOverride));
        return 0;
      case "hooks-json":
      case "settings": {
        if (!target.hooksJson) {
          console.error(`reflex: ${dialect.host} does not use hooks-json`);
          return 2;
        }
        const script = resolve(arg ?? target.installedScript(homeOverride ?? reflexHome()));
        console.log(target.hooksJson(script));
        return 0;
      }
      case "plugin-json":
        if (!target.pluginJson) {
          console.error(`reflex: ${dialect.host} does not use plugin-json`);
          return 2;
        }
        console.log(JSON.stringify(target.pluginJson(), null, 2));
        return 0;
      default:
        console.error(formatUsage(parsed.host, target));
        return cmd === "help" || cmd === "--help" ? 0 : 2;
    }
  } catch (e) {
    console.error(`reflex: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

export { codexHooksJson, codexPluginManifest, installedCodexScript };

try {
  if (
    process.argv[1] &&
    realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  ) {
    process.exitCode = await main(process.argv.slice(2));
  }
} catch {
  // imported as a module, or argv[1] does not resolve
}
