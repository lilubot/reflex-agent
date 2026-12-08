// reflex-cc — the Claude Code entry point.
//
//   reflex-cc hook <Event>    read the hook JSON on stdin, print the hook answer (never fails the host)
//   reflex-cc status [dir]    rules, trust and errors for a project (default: cwd)
//   reflex-cc trust [dir]     approve every current untrusted project file (OMP `/reflex trust`)
//   reflex-cc pause|resume    stop / restart actions in every Claude Code session (logging continues)
//   reflex-cc settings [path] print the settings.json `hooks` block (default path: <home>/runtime/reflex-cc.js)
import { resolve } from "node:path";
import { hookPause, hookResume, hookStatus, hookTrust, readHookStdin, resolveHookOptions } from "../hooks/cli-ops.ts";
import { claudeCodeDialect } from "./adapter.ts";
import { HOOK_EVENTS, installedScript, reflexHome, runHook } from "./hook.ts";

/** Matcher-less hook entries for every event the runtime handles; `command` runs this script under node. */
export function settingsSnippet(script: string, opts: { home?: string } = {}): string {
 // Claude Code runs `command` through bash (PowerShell on Windows without Git Bash): single quotes keep `$`,
 // backticks and backslashes literal in both. shortcut: a `'` in the path is escaped for bash only.
 const quote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;
 const homePart = opts.home ? ` --home ${quote(opts.home)}` : "";
 const command = `node ${quote(script)}${homePart}`;
 const hooks: Record<string, unknown> = {};
 for (const event of HOOK_EVENTS) hooks[event] = [{ hooks: [{ type: "command", command: `${command} hook ${event}`, timeout: 10 }] }];
 return JSON.stringify({ hooks }, null, 2);
}

const USAGE = "usage: reflex-cc [--home <dir>] [--kind <role>] [--provider <path>] hook <SessionStart|UserPromptSubmit|PreToolUse|PostToolUse|PostToolUseFailure|PostToolBatch|SubagentStart|SubagentStop|Stop|SessionEnd> | status [dir] | trust [dir] | pause | resume | settings [script-path]";

function extractCcFlags(argv: readonly string[]): {
 home?: string;
 kind?: string;
 providerPaths: string[];
 rest: string[];
 error?: string;
} {
 let home: string | undefined;
 let kind: string | undefined;
 const providerPaths: string[] = [];
 const rest: string[] = [];
 for (let i = 0; i < argv.length; i++) {
  const tok = argv[i]!;
  if (tok === "--home" || tok === "--kind" || tok === "--provider") {
   const next = argv[i + 1];
   if (next === undefined || next === "" || next.startsWith("-")) {
    return { home, kind, providerPaths, rest, error: `reflex: option ${tok} requires a value` };
   }
   if (tok === "--home") home = next;
   else if (tok === "--kind") kind = next;
   else providerPaths.push(next);
   i++;
   continue;
  }
  if (tok.startsWith("--home=") || tok.startsWith("--kind=") || tok.startsWith("--provider=")) {
   const eq = tok.indexOf("=");
   const flag = tok.slice(0, eq);
   const val = tok.slice(eq + 1);
   if (!val) return { home, kind, providerPaths, rest, error: `reflex: option ${flag} requires a non-empty value` };
   if (flag === "--home") home = val;
   else if (flag === "--kind") kind = val;
   else providerPaths.push(val);
   continue;
  }
  rest.push(tok);
 }
 return { home, kind, providerPaths, rest };
}

export async function main(argv: string[]): Promise<number> {
 const parsed = extractCcFlags(argv);
 if (parsed.error) {
  const isHookInvocation = parsed.rest[0] === "hook" || (parsed.rest.length === 0 && argv.includes("hook"));
  if (isHookInvocation) {
   // Never exit 2 on a hook invocation: Claude Code treats exit 2 as a tool denial.
   return 0;
  }
  console.error(parsed.error);
  console.error(USAGE);
  return 2;
 }
 const homeOverride = parsed.home ? resolve(parsed.home) : undefined;
 const [cmd, arg] = parsed.rest;
 if (cmd === "hook") {
  // The host contract: exit 0 always; print JSON only when there is an answer.
  try {
   const effectiveOpts = await resolveHookOptions(
    {
     ...(homeOverride !== undefined ? { home: homeOverride } : {}),
     ...(parsed.kind !== undefined ? { kind: parsed.kind } : {}),
    },
    parsed.providerPaths,
   );
   const out = await runHook(arg ?? "", readHookStdin(), effectiveOpts);
   if (out !== undefined) process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
   // never fail the host
  }
  return 0;
 }
 try {
  switch (cmd) {
   case "status": console.log(hookStatus(resolve(arg ?? process.cwd()), claudeCodeDialect, homeOverride)); return 0;
   case "trust": console.log(hookTrust(resolve(arg ?? process.cwd()), homeOverride)); return 0;
   case "pause": console.log(hookPause("claude-code", "Claude Code", homeOverride)); return 0;
   case "resume": console.log(hookResume("claude-code", homeOverride)); return 0;
   case "settings": {
    const script = resolve(arg ?? installedScript(homeOverride ?? reflexHome()));
    // The quoting is bash's; PowerShell (Windows without Git Bash) would misparse it and every hook would silently no-op.
    if (script.includes("'") || homeOverride?.includes("'")) {
     console.error(`reflex: warning: the path contains ' — this command works under bash only; under PowerShell move REFLEX_HOME to a path without '`);
    }
    console.log(settingsSnippet(script, homeOverride !== undefined ? { home: homeOverride } : {}));
    return 0;
   }
   default: console.error(USAGE); return cmd === "help" || cmd === "--help" ? 0 : 2;
  }
 } catch (e) {
  console.error(`reflex: ${e instanceof Error ? e.message : String(e)}`);
  return 1;
 }
}
