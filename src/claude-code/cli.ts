import { canonicalJSON, hostProfile } from "../core/hosts.ts";
// reflex-cc — the Claude Code entry point.
//
//   reflex-cc hook <Event>    read the hook JSON on stdin, print the hook answer (never fails the host)
//   reflex-cc status [dir]    rules, trust and errors for a project (default: cwd)
//   reflex-cc trust [dir]     approve every current untrusted project file (OMP `/reflex trust`)
//   reflex-cc pause|resume    stop / restart actions in every Claude Code session (logging continues)
//   reflex-cc settings [path] print the settings.json `hooks` block (default path: <home>/runtime/reflex-cc.js)
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadReflexes, learnedDirOf, projectKey, sha256 } from "../core/index.ts";
import { isTrusted, loadConfig, loadTrust, trustHashes } from "../loop/index.ts";
import { envPaused, HOOK_EVENTS, installedScript, judgeEpoch, pausedFlag, reflexHome, runHook } from "./hook.ts";
import { createFlowRuntime, FLOW_TYPE, judgeUnavailable } from "../runtime/index.ts";
import { readJournal } from "./journal.ts";

const git = (args: string[], cwd: string): string | undefined => {
 try {
  return execFileSync("git", args, { cwd, timeout: 5_000, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", windowsHide: true }).trim() || undefined;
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
 const loaded = loadReflexes({ root, home, project, learnedDir: learnedDirOf(home, project.key, root, config.learnedInRepo), isTrusted: (h) => isTrusted(trust, h) });
 return { home, project, loaded, config };
}

/** Matcher-less hook entries for every event the runtime handles; `command` runs this script under node. */
export function settingsSnippet(script: string): string {
 // Claude Code runs `command` through bash (PowerShell on Windows without Git Bash): single quotes keep `$`,
 // backticks and backslashes literal in both. shortcut: a `'` in the path is escaped for bash only.
 const command = `node '${script.replaceAll("'", "'\\''")}'`;
 const hooks: Record<string, unknown> = {};
 for (const event of HOOK_EVENTS) hooks[event] = [{ hooks: [{ type: "command", command: `${command} hook ${event}`, timeout: 10 }] }];
 return JSON.stringify({ hooks }, null, 2);
}

function status(dir: string): string {
 const { home, project, loaded, config } = loadFor(dir);
 const active = loaded.reflexes.filter((r) => r.state === "active").length;
 const untrustedCount = loaded.untrusted.length + (loaded.untrustedProfiles?.length ?? 0);
 const judgeDiagnostic = judgeUnavailable(config);
 const lines = [
  `reflex project ${project.key} (${project.root})${existsSync(pausedFlag(home)) ? " (paused)" : envPaused() ? " (paused by REFLEX_PAUSED)" : ""}`,
  `  home ${home}`,
  `  host capabilities ${canonicalJSON(hostProfile("claude-code"))}`,
  `  ${loaded.reflexes.length} loaded (${active} active, ${loaded.reflexes.length - active} shadow)` +
  `${untrustedCount > 0 ? `, ${untrustedCount} untrusted` : ""}${loaded.errors.length > 0 ? `, ${loaded.errors.length} invalid` : ""}`,
  ...(judgeDiagnostic ? [`  ${judgeDiagnostic}`] : []),
  ...(loaded.stopped.length > 0 ? [`  loading stopped at a cap (${loaded.stopped.join(", ")}): later rules in that domain are absent`] : []),
  ...loaded.errors.slice(0, 5).map((e) => `  invalid ${e.path}: ${e.message}`),
  ...(loaded.errors.length > 5 ? [`  … ${loaded.errors.length - 5} more invalid`] : []),
  ...[...loaded.untrusted, ...loaded.untrustedFlows, ...(loaded.untrustedProfiles ?? [])].map((r) => `  untrusted ${r.path}`),
  ...(loaded.packFiles === undefined ? ["  pack inventory unavailable — loading refused or incomplete"] :
   [...loaded.packFiles.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([pack, files]) => `  pack ${pack}: ${files.length} file(s) digest ${sha256(files.length ? `${[...files].sort().join("\n")}\n` : "").slice(0, 12)}`)),
  ...((loaded.flows.length + loaded.untrustedFlows.length > 0) ? [`  ${loaded.flows.length} flow(s)${loaded.untrustedFlows.length > 0 ? `, ${loaded.untrustedFlows.length} untrusted` : ""}`] : []),
 ];
 // Read selected atomic root snapshots through the same restore seam as hooks; status never
 // persists mutations, advances a step, or infers a child run from independent journal rows.
 const sessions = join(home, "claude-code", "sessions");
 const subFlowKeys = new Set(loaded.flows.filter((f) => f.when.some((c) => c.kind === "sub")).map((f) => `${f.scope}/${f.id}`));
 for (const name of existsSync(sessions) ? readdirSync(sessions).filter((name) => name.endsWith(".jsonl")).sort() : []) {
  const entries = readJournal(join(sessions, name));
  const projectEntry = [...entries].reverse().find((entry) => entry.customType === "dev.reflex.cc.project");
  const savedProject = projectEntry?.data;
  if (!savedProject || typeof savedProject !== "object" || !("root" in savedProject) || savedProject.root !== project.root) continue;
  const isSubJournal = entries.some((entry) =>
   (entry.customType === "dev.reflex.cc.start" && typeof entry.data === "object" && entry.data !== null && (entry.data as { isSub?: unknown }).isSub === true)
   || (entry.customType === FLOW_TYPE && typeof entry.data === "object" && entry.data !== null && typeof (entry.data as { key?: unknown }).key === "string" && subFlowKeys.has((entry.data as { key: string }).key)),
  );
  const runtime = createFlowRuntime({
   log: () => {}, persist: () => {}, notify: () => {},
   config: () => config,
   toolCalls: () => entries.filter((entry) => entry.customType === "dev.reflex.cc.call").length,
   paused: () => existsSync(pausedFlag(home)) || envPaused(),
   isSub: () => isSubJournal,
  });
  // Journal entries are structurally compatible with SessionEntry; restore validates each payload.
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
 trustHashes(home, pending.map((r) => r.hash));
 return [`reflex: trusted ${pending.length} file(s)`, ...pending.map((r) => `  ${r.path}`)].join("\n");
}

const readStdin = (): string => {
 try {
  return readFileSync(0, "utf8");
 } catch {
  return "";
 }
};

const USAGE = "usage: reflex-cc hook <SessionStart|UserPromptSubmit|PreToolUse|PostToolUse|PostToolUseFailure|PostToolBatch|Stop|SessionEnd> | status [dir] | trust [dir] | pause | resume | settings [script-path]";

export async function main(argv: string[]): Promise<number> {
 const [cmd, arg] = argv;
 if (cmd === "hook") {
  // The host contract: exit 0 always; print JSON only when there is an answer.
  try {
   const out = await runHook(arg ?? "", readStdin());
   if (out !== undefined) process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
   // never fail the host
  }
  return 0;
 }
 try {
  switch (cmd) {
   case "status": console.log(status(resolve(arg ?? process.cwd()))); return 0;
   case "trust": console.log(trust(resolve(arg ?? process.cwd()))); return 0;
   case "pause": {
    const flag = pausedFlag(reflexHome());
    mkdirSync(dirname(flag), { recursive: true });
    writeFileSync(flag, "");
    writeFileSync(judgeEpoch(reflexHome()), randomUUID());
    console.log("reflex paused in Claude Code sessions (logging continues)");
    return 0;
   }
   case "resume": {
    const home = reflexHome();
    rmSync(pausedFlag(home), { force: true });
    mkdirSync(dirname(judgeEpoch(home)), { recursive: true });
    writeFileSync(judgeEpoch(home), randomUUID());
    console.log("reflex resumed");
    return 0;
   }
   case "settings": {
    const script = resolve(arg ?? installedScript(reflexHome()));
    // The quoting is bash's; PowerShell (Windows without Git Bash) would misparse it and every hook would silently no-op.
    if (script.includes("'")) console.error(`reflex: warning: the path contains ' — this command works under bash only; under PowerShell move REFLEX_HOME to a path without '`);
    console.log(settingsSnippet(script));
    return 0;
   }
   default: console.error(USAGE); return cmd === "help" || cmd === "--help" ? 0 : 2;
  }
 } catch (e) {
  console.error(`reflex: ${e instanceof Error ? e.message : String(e)}`);
  return 1;
 }
}
