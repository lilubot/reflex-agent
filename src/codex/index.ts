// Node-targeted CLI entrypoint for OpenAI Codex CLI hooks (`dist/reflex-hook.js`).
//
//   reflex-hook hook <Event>        read hook JSON on stdin, print JSON or exit 2 + stderr reason
//   reflex-hook <Event>             shorthand for `hook <Event>`
//   reflex-hook status [dir]        rules, trust, capabilities, and active flows (default: cwd)
//   reflex-hook trust [dir]         approve every current untrusted project file
//   reflex-hook pause|resume        stop / restart actions in every Codex session (logging continues)
//   reflex-hook hooks-json [path]   print hooks.json block (alias: `settings`)
//   reflex-hook plugin-json         print .codex-plugin/plugin.json manifest
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJSON, hostProfile } from "../core/hosts.ts";
import { learnedDirOf, loadReflexes, projectKey, sha256 } from "../core/index.ts";
import { journalTypes, readJournal, sessionsDir } from "../hooks/journal.ts";
import { isTrusted, loadConfig, loadTrust, trustHashes } from "../loop/index.ts";
import { createFlowRuntime, FLOW_TYPE, judgeUnavailable } from "../runtime/index.ts";
import {
 CODEX_HOOK_EVENTS,
 envPaused,
 HOST,
 installedScript,
 judgeEpoch,
 pausedFlag,
 reflexHome,
 runCodexHook,
} from "./adapter.ts";
import { codexHooksJson, codexPluginManifest, installedCodexScript } from "./settings.ts";

export { codexHooksJson, codexPluginManifest, installedCodexScript };

const git = (args: string[], cwd: string): string | undefined => {
 try {
  return (
   execFileSync("git", args, {
    cwd,
    timeout: 5_000,
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    windowsHide: true,
   }).trim() || undefined
  );
 } catch {
  return undefined;
 }
};

function loadFor(dir: string) {
 const home = reflexHome();
 const root = git(["rev-parse", "--show-toplevel"], dir) ?? dir;
 const remote = git(["remote", "get-url", "origin"], root);
 const project = { key: projectKey(root, remote), root, ...(remote !== undefined ? { remote } : {}) };
 const config = loadConfig(home);
 const trust = loadTrust(home);
 const loaded = loadReflexes({
  root,
  home,
  project,
  learnedDir: learnedDirOf(home, project.key, root, config.learnedInRepo),
  isTrusted: (h) => isTrusted(trust, h),
 });
 return { home, project, loaded, config };
}

function status(dir: string): string {
 const { home, project, loaded, config } = loadFor(dir);
 const active = loaded.reflexes.filter((r) => r.state === "active").length;
 const untrustedCount = loaded.untrusted.length + (loaded.untrustedProfiles?.length ?? 0);
 const judgeDiagnostic = judgeUnavailable(config);
 const lines = [
  `reflex project ${project.key} (${project.root})${existsSync(pausedFlag(home)) ? " (paused)" : envPaused() ? " (paused by REFLEX_PAUSED)" : ""}`,
  `  home ${home}`,
  `  host capabilities ${canonicalJSON(hostProfile(HOST))}`,
  `  ${loaded.reflexes.length} loaded (${active} active, ${loaded.reflexes.length - active} shadow)` +
   `${untrustedCount > 0 ? `, ${untrustedCount} untrusted` : ""}${loaded.errors.length > 0 ? `, ${loaded.errors.length} invalid` : ""}`,
  ...(judgeDiagnostic ? [`  ${judgeDiagnostic}`] : []),
  ...(loaded.stopped.length > 0
   ? [`  loading stopped at a cap (${loaded.stopped.join(", ")}): later rules in that domain are absent`]
   : []),
  ...loaded.errors.slice(0, 5).map((e) => `  invalid ${e.path}: ${e.message}`),
  ...(loaded.errors.length > 5 ? [`  … ${loaded.errors.length - 5} more invalid`] : []),
  ...[...loaded.untrusted, ...loaded.untrustedFlows, ...(loaded.untrustedProfiles ?? [])].map(
   (r) => `  untrusted ${r.path}`,
  ),
  ...(loaded.packFiles === undefined
   ? ["  pack inventory unavailable — loading refused or incomplete"]
   : [...loaded.packFiles.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(
       ([pack, files]) =>
        `  pack ${pack}: ${files.length} file(s) digest ${sha256(files.length ? `${[...files].sort().join("\n")}\n` : "").slice(0, 12)}`,
      )),
  ...(loaded.flows.length + loaded.untrustedFlows.length > 0
   ? [`  ${loaded.flows.length} flow(s)${loaded.untrustedFlows.length > 0 ? `, ${loaded.untrustedFlows.length} untrusted` : ""}`]
   : []),
 ];

 const types = journalTypes("dev.reflex.codex");
 const sessions = sessionsDir(home, "codex");
 const subFlowKeys = new Set(
  loaded.flows.filter((f) => f.when.some((c) => c.kind === "sub")).map((f) => `${f.scope}/${f.id}`),
 );
 for (const name of existsSync(sessions) ? readdirSync(sessions).filter((n) => n.endsWith(".jsonl")).sort() : []) {
  const entries = readJournal(join(sessions, name));
  const projectEntry = [...entries].reverse().find((entry) => entry.customType === types.project);
  const savedProject = projectEntry?.data;
  if (!savedProject || typeof savedProject !== "object" || !("root" in savedProject) || savedProject.root !== project.root) {
   continue;
  }
  const isSubJournal = entries.some(
   (entry) =>
    (entry.customType === types.start &&
     typeof entry.data === "object" &&
     entry.data !== null &&
     (entry.data as { isSub?: unknown }).isSub === true) ||
    (entry.customType === FLOW_TYPE &&
     typeof entry.data === "object" &&
     entry.data !== null &&
     typeof (entry.data as { key?: unknown }).key === "string" &&
     subFlowKeys.has((entry.data as { key: string }).key)),
  );
  const runtime = createFlowRuntime({
   log: () => {},
   persist: () => {},
   notify: () => {},
   config: () => config,
   toolCalls: () => entries.filter((entry) => entry.customType === types.call).length,
   paused: () => existsSync(pausedFlag(home)) || envPaused(),
   isSub: () => isSubJournal,
  });
  runtime.restore(entries);
  runtime.sync(loaded.flows);
  const summary = runtime.summary();
  if (summary.length) lines.push(`  session ${name.slice(0, -6)}`, ...summary.map((line) => `    ${line}`));
 }
 return lines.join("\n");
}

function trust(dir: string): string {
 const { home, loaded } = loadFor(dir);
 const pending = [...loaded.untrusted, ...loaded.untrustedFlows, ...(loaded.untrustedProfiles ?? [])];
 if (pending.length === 0) return "reflex: nothing untrusted";
 trustHashes(
  home,
  pending.map((r) => r.hash),
 );
 return [`reflex: trusted ${pending.length} file(s)`, ...pending.map((r) => `  ${r.path}`)].join("\n");
}

const readStdin = (): string => {
 try {
  return readFileSync(0, "utf8");
 } catch {
  return "";
 }
};

const USAGE =
 "usage: reflex-hook [hook] <SessionStart|UserPromptSubmit|PreToolUse|PostToolUse|Stop> | status [dir] | trust [dir] | pause | resume | hooks-json [script-path] | plugin-json";

export async function main(argv: string[]): Promise<number> {
 const [cmd, arg] = argv;
 const isShorthandEvent = cmd !== undefined && (CODEX_HOOK_EVENTS as readonly string[]).includes(cmd);
 if (cmd === "hook" || isShorthandEvent) {
  const event = isShorthandEvent ? cmd : (arg ?? "");
  try {
   const res = await runCodexHook(event, readStdin());
   if (res.stdout !== undefined) process.stdout.write(`${JSON.stringify(res.stdout)}\n`);
   if (res.stderr !== undefined && res.stderr.length > 0) {
    process.stderr.write(res.stderr.endsWith("\n") ? res.stderr : `${res.stderr}\n`);
   }
   return res.exitCode;
  } catch {
   // Never crash the host on unexpected hook errors.
   return 0;
  }
 }

 try {
  switch (cmd) {
   case "status":
    console.log(status(resolve(arg ?? process.cwd())));
    return 0;
   case "trust":
    console.log(trust(resolve(arg ?? process.cwd())));
    return 0;
   case "pause": {
    const home = reflexHome();
    const flag = pausedFlag(home);
    mkdirSync(dirname(flag), { recursive: true });
    writeFileSync(flag, "");
    const epoch = judgeEpoch(home);
    mkdirSync(dirname(epoch), { recursive: true });
    writeFileSync(epoch, randomUUID());
    console.log("reflex paused in Codex sessions (logging continues)");
    return 0;
   }
   case "resume": {
    const home = reflexHome();
    rmSync(pausedFlag(home), { force: true });
    const epoch = judgeEpoch(home);
    mkdirSync(dirname(epoch), { recursive: true });
    writeFileSync(epoch, randomUUID());
    console.log("reflex resumed");
    return 0;
   }
   case "hooks-json":
   case "settings": {
    const script = resolve(arg ?? installedScript(reflexHome()));
    if (process.platform !== "win32" && script.includes("'")) {
     console.error(
      "reflex: warning: the path contains ' — move REFLEX_HOME to a path without ' if your shell does not preserve single-quote escapes",
     );
    }
    process.stdout.write(codexHooksJson(script));
    return 0;
   }
   case "plugin-json":
    console.log(JSON.stringify(codexPluginManifest(), null, 2));
    return 0;
   case "help":
   case "--help":
    console.log(USAGE);
    return 0;
   default:
    console.error(USAGE);
    return 2;
  }
 } catch (e) {
  console.error(`reflex: ${e instanceof Error ? e.message : String(e)}`);
  return 1;
 }
}

try {
 if (
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))
 ) {
  main(process.argv.slice(2)).then((code) => {
   process.exitCode = code;
  });
 }
} catch {
 // Ignore unresolvable argv[1] when imported as a module in tests.
}
