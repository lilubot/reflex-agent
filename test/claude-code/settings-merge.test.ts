import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
 existsSync,
 lstatSync,
 mkdirSync,
 mkdtempSync,
 readdirSync,
 readFileSync,
 rmSync,
 symlinkSync,
 writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HOOK_EVENTS } from "../../src/claude-code/adapter.ts";
import {
 buildReflexHooks,
 claudeConfigDir,
 claudeSettingsPath,
 formatUnifiedDiff,
 installClaudeSettings,
 isReflexHookCommand,
 mergeClaudeHooks,
 parseClaudeSettings,
 reflexHookCommand,
 uninstallClaudeSettings,
 unmergeClaudeHooks,
} from "../../src/claude-code/settings.ts";

const temps: string[] = [];
function tempDir(tag: string): string {
 const dir = mkdtempSync(join(tmpdir(), `reflex-cc-settings-${tag}-`));
 temps.push(dir);
 return dir;
}

afterAll(() => {
 for (const dir of temps) {
  rmSync(dir, { recursive: true, force: true });
 }
});

describe("Claude Code settings.json safe merger/unmerger", () => {
 test("1. fresh install: dry-run previews diff without creating dir/file; real install creates valid settings.json", () => {
  const base = tempDir("fresh");
  const configDir = join(base, "nested", ".claude");
  const scriptPath = join(base, "runtime", "reflex-cc.js");

  const dry = installClaudeSettings({ configDir, scriptPath, dryRun: true });
  expect(dry.ok).toBe(true);
  expect(dry.changed).toBe(true);
  expect(dry.dryRun).toBe(true);
  expect(dry.backupPath).toBeUndefined();
  expect(dry.eventsAffected).toEqual([...HOOK_EVENTS]);
  expect(dry.diff).toContain("--- /dev/null");
  expect(dry.diff).toContain("reflex-cc.js");
  for (const ev of HOOK_EVENTS) {
   expect(dry.diff).toContain(`hook ${ev}`);
  }
  expect(existsSync(configDir)).toBe(false);

  const real = installClaudeSettings({ configDir, scriptPath });
  expect(real.ok).toBe(true);
  expect(real.changed).toBe(true);
  expect(real.dryRun).toBe(false);
  expect(real.backupPath).toBeUndefined();
  expect(real.eventsAffected).toEqual([...HOOK_EVENTS]);

  const settingsFile = claudeSettingsPath(configDir);
  expect(existsSync(settingsFile)).toBe(true);
  const text = readFileSync(settingsFile, "utf8");
  expect(text.endsWith("\n")).toBe(true);

  const parsed = JSON.parse(text) as { hooks: Record<string, unknown[]> };
  expect(Object.keys(parsed.hooks)).toEqual([...HOOK_EVENTS]);
  expect(parsed.hooks).toEqual(buildReflexHooks(resolve(scriptPath)));
 });

 test("2. merge preserves real-world user top-level keys, non-Reflex events, matcher groups, and matcher-less user hooks", () => {
  const base = tempDir("realworld");
  const configDir = join(base, ".claude");
  mkdirSync(configDir, { recursive: true });
  const settingsFile = join(configDir, "settings.json");
  const scriptPath = join(base, "reflex", "runtime", "reflex-cc.js");

  const initialDoc = {
   env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1" },
   permissions: { allow: ["Bash(git status:*)"], defaultMode: "default" },
   theme: "dark",
   autoMode: true,
   hooks: {
    PreToolUse: [
     { matcher: "Bash", hooks: [{ type: "command", command: "rtk hook claude", timeout: 5 }] },
     { matcher: "Read|Grep", hooks: [{ type: "command", command: "jcm hook-read", timeout: 5 }] },
     { hooks: [{ type: "command", command: "python3 /opt/hooks/acme_ledger.py", timeout: 5 }] },
    ],
    SessionStart: [
     { matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: "echo startup" }] },
    ],
    SubagentStart: [
     { matcher: "*", hooks: [{ type: "command", command: "echo subagent-start" }] },
    ],
    PreCompact: [
     { hooks: [{ type: "command", command: "echo pre-compact" }] },
    ],
    TaskCompleted: [
     { hooks: [{ type: "command", command: "echo task-done" }] },
    ],
   },
  };
  writeFileSync(settingsFile, `${JSON.stringify(initialDoc, null, 2)}\n`, "utf8");

  const res = installClaudeSettings({ configDir, scriptPath });
  expect(res.ok).toBe(true);
  expect(res.changed).toBe(true);
  expect(res.backupPath).toBeDefined();

  const updated = JSON.parse(readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
  expect(updated.env).toEqual(initialDoc.env);
  expect(updated.permissions).toEqual(initialDoc.permissions);
  expect(updated.theme).toBe("dark");
  expect(updated.autoMode).toBe(true);

  const hooks = updated.hooks as Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }> }>>;
  expect(hooks.SubagentStart).toEqual(initialDoc.hooks.SubagentStart);
  expect(hooks.PreCompact).toEqual(initialDoc.hooks.PreCompact);
  expect(hooks.TaskCompleted).toEqual(initialDoc.hooks.TaskCompleted);

  expect(hooks.PreToolUse).toHaveLength(4);
  expect(hooks.PreToolUse![0]).toEqual(initialDoc.hooks.PreToolUse[0]);
  expect(hooks.PreToolUse![1]).toEqual(initialDoc.hooks.PreToolUse[1]);
  expect(hooks.PreToolUse![2]).toEqual(initialDoc.hooks.PreToolUse[2]);
  expect(hooks.PreToolUse![3]).toEqual({
   hooks: [{ type: "command", command: reflexHookCommand(resolve(scriptPath), "PreToolUse"), timeout: 10 }],
  });

  for (const ev of HOOK_EVENTS) {
   expect(hooks[ev]).toBeDefined();
   const reflexGroups = hooks[ev]!.filter((g) => !g.matcher && g.hooks.some((h) => isReflexHookCommand(h.command)));
   expect(reflexGroups).toHaveLength(1);
  }
 });

 test("3. mixed matcher group & non-empty matcher edge cases on merge and uninstall", () => {
  const scriptPath = "/opt/reflex/runtime/reflex-cc.js";
  const initialDoc = {
   hooks: {
    PreToolUse: [
     {
      matcher: "Bash",
      hooks: [
       { type: "command", command: "echo user-bash-hook", timeout: 5 },
       { type: "command", command: "node '/old/reflex-cc.js' hook PreToolUse", timeout: 10 },
      ],
     },
    ],
    Stop: [
     {
      matcher: "custom-matcher",
      hooks: [{ type: "command", command: "node '/old/reflex-cc.js' hook Stop", timeout: 10 }],
     },
    ],
   },
  };
  const snapshot = structuredClone(initialDoc);

  const merged = mergeClaudeHooks(initialDoc, scriptPath);
  expect(initialDoc).toEqual(snapshot); // pure, never mutates input
  expect(merged.changed).toBe(true);

  const hooks = merged.doc.hooks as Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }> }>>;
  expect(hooks.PreToolUse).toHaveLength(2);
  expect(hooks.PreToolUse![0]).toEqual({
   matcher: "Bash",
   hooks: [{ type: "command", command: "echo user-bash-hook", timeout: 5 }],
  });
  expect(hooks.PreToolUse![1]).toEqual({
   hooks: [{ type: "command", command: reflexHookCommand(scriptPath, "PreToolUse"), timeout: 10 }],
  });

  // Stop's reflex-only non-empty matcher group was replaced by standalone matcher-less Reflex group
  expect(hooks.Stop).toHaveLength(1);
  expect(hooks.Stop![0]!.matcher).toBeUndefined();
  expect(hooks.Stop![0]!.hooks[0]!.command).toBe(reflexHookCommand(scriptPath, "Stop"));

  // Uninstall removes only Reflex entries and keeps user hooks + matcher intact
  const mixedForUninstall = {
   hooks: {
    PreToolUse: [
     {
      matcher: "Bash",
      hooks: [
       { type: "command", command: "echo user-bash-hook", timeout: 5 },
       { type: "command", command: reflexHookCommand(scriptPath, "PreToolUse"), timeout: 10 },
      ],
     },
    ],
   },
  };
  const unmerged = unmergeClaudeHooks(mixedForUninstall);
  expect(unmerged.changed).toBe(true);
  expect(unmerged.eventsAffected).toEqual(["PreToolUse"]);
  expect(unmerged.doc).toEqual({
   hooks: {
    PreToolUse: [
     {
      matcher: "Bash",
      hooks: [{ type: "command", command: "echo user-bash-hook", timeout: 5 }],
     },
    ],
   },
  });
 });

 test("4. backup creation: Windows-safe timestamp, byte-exact preservation, and same-ms collision handling", () => {
  const base = tempDir("backup");
  const configDir = join(base, ".claude");
  mkdirSync(configDir, { recursive: true });
  const settingsFile = join(configDir, "settings.json");
  const scriptA = join(base, "a", "reflex-cc.js");
  const scriptB = join(base, "b", "reflex-cc.js");

  // Single-line JSON without trailing newline (like E2E-T4-05)
  const rawInitial = Buffer.from(JSON.stringify({ theme: "light", custom: [1, 2] }), "utf8");
  writeFileSync(settingsFile, rawInitial);

  const fixedNow = () => new Date("2026-11-30T09:02:25.123Z");
  const r1 = installClaudeSettings({ configDir, scriptPath: scriptA, now: fixedNow });
  expect(r1.ok).toBe(true);
  expect(r1.changed).toBe(true);
  expect(r1.backupPath).toBe(join(configDir, "settings.json.bak-2026-11-30T09-02-25-123Z"));
  expect(readFileSync(r1.backupPath!)).toEqual(rawInitial);
  expect(r1.backupPath!.slice(settingsFile.length)).not.toContain(":");

  // Second mutation at the exact same millisecond gets -1 suffix without clobbering first backup
  const beforeSecond = readFileSync(settingsFile);
  const r2 = installClaudeSettings({ configDir, scriptPath: scriptB, now: fixedNow });
  expect(r2.ok).toBe(true);
  expect(r2.changed).toBe(true);
  expect(r2.backupPath).toBe(join(configDir, "settings.json.bak-2026-11-30T09-02-25-123Z-1"));
  expect(readFileSync(r1.backupPath!)).toEqual(rawInitial);
  expect(readFileSync(r2.backupPath!)).toEqual(beforeSecond);
 });

 test("5. idempotency across repeated installs, scriptPath updates, and pre-existing duplicate Reflex deduplication", () => {
  const base = tempDir("idempotent");
  const configDir = join(base, ".claude");
  mkdirSync(configDir, { recursive: true });
  const settingsFile = join(configDir, "settings.json");
  const script1 = join(base, "v1", "reflex-cc.js");
  const script2 = join(base, "v2", "reflex-cc.js");

  writeFileSync(
   settingsFile,
   `${JSON.stringify({
    hooks: {
     PreToolUse: [
      { matcher: "Bash", hooks: [{ type: "command", command: "echo user-pre" }] },
      {
       hooks: [
        { type: "command", command: "node '/dup/a/reflex-cc.js' hook PreToolUse", timeout: 10 },
        { type: "command", command: "node '/dup/b/reflex-cc.js' hook PreToolUse", timeout: 10 },
       ],
      },
      { hooks: [{ type: "command", command: "node '/dup/c/reflex-cc.js' hook PreToolUse", timeout: 10 }] },
     ],
    },
   }, null, 2)}\n`,
  );

  const first = installClaudeSettings({ configDir, scriptPath: script1 });
  expect(first.ok).toBe(true);
  expect(first.changed).toBe(true);
  const parsedFirst = JSON.parse(readFileSync(settingsFile, "utf8")) as {
   hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };
  expect(parsedFirst.hooks.PreToolUse).toHaveLength(2);
  expect(parsedFirst.hooks.PreToolUse![1]!.hooks).toHaveLength(1);
  expect(parsedFirst.hooks.PreToolUse![1]!.hooks[0]!.command).toBe(reflexHookCommand(resolve(script1), "PreToolUse"));

  // Repeated run is a clean no-op with zero backups added
  const backupsBefore = readdirSync(configDir).filter((f) => f.startsWith("settings.json.bak-"));
  const second = installClaudeSettings({ configDir, scriptPath: script1 });
  expect(second).toEqual({
   ok: true,
   path: settingsFile,
   changed: false,
   dryRun: false,
   eventsAffected: [],
   diff: "",
  });
  const backupsAfter = readdirSync(configDir).filter((f) => f.startsWith("settings.json.bak-"));
  expect(backupsAfter).toEqual(backupsBefore);

  // Updating scriptPath replaces in-place without duplicating
  const third = installClaudeSettings({ configDir, scriptPath: script2 });
  expect(third.ok).toBe(true);
  expect(third.changed).toBe(true);
  expect(third.eventsAffected).toEqual([...HOOK_EVENTS]);
  const parsedThird = JSON.parse(readFileSync(settingsFile, "utf8")) as {
   hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };
  expect(parsedThird.hooks.PreToolUse).toHaveLength(2);
  expect(parsedThird.hooks.PreToolUse![1]!.hooks[0]!.command).toBe(reflexHookCommand(resolve(script2), "PreToolUse"));
 });

 test("6. clean uninstall: dry-run, real uninstall, preserves user hooks & unrelated empty structures, handles missing/no-op", () => {
  const base = tempDir("uninstall");
  const configDir = join(base, ".claude");
  const scriptPath = join(base, "runtime", "reflex-cc.js");

  // Missing settings.json -> clean no-op, does not create directory or file
  const missing = uninstallClaudeSettings({ configDir });
  expect(missing).toEqual({
   ok: true,
   path: join(configDir, "settings.json"),
   changed: false,
   dryRun: false,
   eventsAffected: [],
   diff: "",
  });
  expect(existsSync(configDir)).toBe(false);

  // Round-trip from { theme: "dark" } -> install -> uninstall -> { theme: "dark" }
  mkdirSync(configDir, { recursive: true });
  const settingsFile = join(configDir, "settings.json");
  writeFileSync(settingsFile, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
  installClaudeSettings({ configDir, scriptPath });

  const dryUn = uninstallClaudeSettings({ configDir, dryRun: true });
  expect(dryUn.ok).toBe(true);
  expect(dryUn.changed).toBe(true);
  expect(dryUn.dryRun).toBe(true);
  expect(dryUn.backupPath).toBeUndefined();
  expect(dryUn.diff).toContain("-  \"hooks\": {");
  // Still installed on disk
  expect((JSON.parse(readFileSync(settingsFile, "utf8")) as { hooks?: unknown }).hooks).toBeDefined();

  const realUn = uninstallClaudeSettings({ configDir });
  expect(realUn.ok).toBe(true);
  expect(realUn.changed).toBe(true);
  expect(realUn.backupPath).toBeDefined();
  expect(JSON.parse(readFileSync(settingsFile, "utf8"))).toEqual({ theme: "dark" });

  // Unrelated empty structures are preserved when no Reflex hooks were removed from them
  writeFileSync(
   settingsFile,
   `${JSON.stringify({
    theme: "dark",
    hooks: {
     Notification: [],
     PreToolUse: [
      { matcher: "Bash", hooks: [{ type: "command", command: "echo keep-me" }] },
      { hooks: [{ type: "command", command: "node '/any/path/reflex-cc.js' hook PreToolUse", timeout: 10 }] },
     ],
    },
   }, null, 2)}\n`,
  );
  const partialUn = uninstallClaudeSettings({ configDir });
  expect(partialUn.ok).toBe(true);
  expect(partialUn.changed).toBe(true);
  expect(partialUn.eventsAffected).toEqual(["PreToolUse"]);
  expect(JSON.parse(readFileSync(settingsFile, "utf8"))).toEqual({
   theme: "dark",
   hooks: {
    Notification: [],
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo keep-me" }] }],
   },
  });

  // Second uninstall is a no-op
  const noopUn = uninstallClaudeSettings({ configDir });
  expect(noopUn.ok).toBe(true);
  expect(noopUn.changed).toBe(false);
 });

 test("7. malformed JSON & invalid structure refusal without touching disk or creating backups", () => {
  const base = tempDir("malformed");
  const cases: Array<{ name: string; content: string; code: "MALFORMED_JSON" | "INVALID_ROOT" | "INVALID_HOOKS" }> = [
   { name: "broken", content: "{ broken settings json", code: "MALFORMED_JSON" },
   { name: "empty", content: "", code: "MALFORMED_JSON" },
   { name: "whitespace", content: "   \r\n  ", code: "MALFORMED_JSON" },
   { name: "array-root", content: "[]", code: "INVALID_ROOT" },
   { name: "null-root", content: "null", code: "INVALID_ROOT" },
   { name: "number-root", content: "42", code: "INVALID_ROOT" },
   { name: "string-root", content: "\"hello\"", code: "INVALID_ROOT" },
   { name: "hooks-string", content: JSON.stringify({ hooks: "bad" }), code: "INVALID_HOOKS" },
   { name: "hooks-array", content: JSON.stringify({ hooks: [] }), code: "INVALID_HOOKS" },
   { name: "event-object", content: JSON.stringify({ hooks: { PreToolUse: {} } }), code: "INVALID_HOOKS" },
   { name: "group-null", content: JSON.stringify({ hooks: { PreToolUse: [null] } }), code: "INVALID_HOOKS" },
   { name: "inner-hooks-bad", content: JSON.stringify({ hooks: { PreToolUse: [{ hooks: "bad" }] } }), code: "INVALID_HOOKS" },
  ];

  for (const c of cases) {
   const configDir = join(base, c.name);
   mkdirSync(configDir, { recursive: true });
   const settingsFile = join(configDir, "settings.json");
   const originalBytes = Buffer.from(c.content, "utf8");
   writeFileSync(settingsFile, originalBytes);

   const installRes = installClaudeSettings({ configDir, scriptPath: join(base, "reflex-cc.js") });
   expect(installRes.ok).toBe(false);
   expect(installRes.changed).toBe(false);
   expect(installRes.code).toBe(c.code);
   expect(installRes.error).toBeTruthy();
   expect(readFileSync(settingsFile)).toEqual(originalBytes);
   expect(readdirSync(configDir)).toEqual(["settings.json"]);

   const uninstallRes = uninstallClaudeSettings({ configDir });
   expect(uninstallRes.ok).toBe(false);
   expect(uninstallRes.changed).toBe(false);
   expect(uninstallRes.code).toBe(c.code);
   expect(uninstallRes.error).toBeTruthy();
   expect(readFileSync(settingsFile)).toEqual(originalBytes);
   expect(readdirSync(configDir)).toEqual(["settings.json"]);
  }
 });

 test("8. cross-platform: CLAUDE_CONFIG_DIR, CRLF, UTF-8 BOM, indentation, special-char POSIX/Windows paths, diff helper", () => {
  const customDir = tempDir("envdir");
  expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: customDir })).toBe(resolve(customDir));
  expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "   " })).toBe(join(homedir(), ".claude"));
  expect(claudeConfigDir({})).toBe(join(homedir(), ".claude"));

  // CRLF + UTF-8 BOM + 4-space indentation preservation
  const crlfDir = join(customDir, ".claude");
  mkdirSync(crlfDir, { recursive: true });
  const crlfFile = join(crlfDir, "settings.json");
  const initialCrlf = "\uFEFF{\r\n    \"theme\": \"dark\"\r\n}\r\n";
  writeFileSync(crlfFile, initialCrlf, "utf8");

  const parsed = parseClaudeSettings(initialCrlf, crlfFile);
  expect(parsed.ok).toBe(true);
  if (parsed.ok) {
   expect(parsed.hasBom).toBe(true);
   expect(parsed.eol).toBe("\r\n");
   expect(parsed.indent).toBe("    ");
   expect(parsed.trailingNewline).toBe(true);
  }

  const crlfInstall = installClaudeSettings({ configDir: crlfDir, scriptPath: join(customDir, "reflex-cc.js") });
  expect(crlfInstall.ok).toBe(true);
  expect(crlfInstall.changed).toBe(true);
  const written = readFileSync(crlfFile, "utf8");
  expect(written.startsWith("\uFEFF")).toBe(true);
  expect(written).toContain("\r\n    \"hooks\": {");
  expect(written.replaceAll("\r\n", "")).not.toContain("\n");
  expect(written.endsWith("\r\n")).toBe(true);
  expect(crlfInstall.diff).toContain("--- ");
  expect(crlfInstall.diff).not.toContain("\r");

  // Special characters in POSIX and Windows paths
  const posixSpecial = "/home/a $HOME `id` \\x 'q'/reflex-cc.js";
  const winSpecial = "C:\\Users\\o'brien\\.reflex\\runtime\\reflex-cc.js";
  const posixCmd = reflexHookCommand(posixSpecial, "Stop");
  const winCmd = reflexHookCommand(winSpecial, "PreToolUse");
  expect(isReflexHookCommand(posixCmd)).toBe(true);
  expect(isReflexHookCommand(winCmd)).toBe(true);
  expect(isReflexHookCommand("node \"C:\\Program Files\\Reflex\\reflex-cc.js\" hook PreToolUse")).toBe(true);
  expect(isReflexHookCommand("reflex-cc hook SessionStart")).toBe(true);
  expect(isReflexHookCommand("python3 /home/user/.claude/hooks/acme_ledger.py")).toBe(false);
  expect(isReflexHookCommand("node '/home/reflex-cc/other.js' hook PreToolUse")).toBe(false);
  expect(isReflexHookCommand("node '/opt/reflex-cc.js' status")).toBe(false);
  expect(isReflexHookCommand(undefined)).toBe(false);

  const sh = Bun.which("sh");
  if (sh) {
   const r = spawnSync(sh, ["-c", posixCmd.replace(/^node /, "printf %s ").replace(/ hook Stop$/, "")], { encoding: "utf8" });
   expect(r.stdout).toBe(posixSpecial);
  }

  // formatUnifiedDiff no-op and large-input fallback
  expect(formatUnifiedDiff("a\r\nb\r\n", "a\nb\n", "settings.json")).toBe("");
  const bigA = Array.from({ length: 1500 }, (_, i) => `line-${i}`).join("\n");
  const bigB = bigA.replace("line-750", "line-750-edited");
  const bigDiff = formatUnifiedDiff(bigA, bigB, "settings.json");
  expect(bigDiff).toContain("-line-750");
  expect(bigDiff).toContain("+line-750-edited");
 });

 test("9. LF indentation detection & preservation (4-space, tab, 2-space, and CRLF tab) across parse, install, and uninstall", () => {
  const base = tempDir("lf-indent");
  const cases: Array<{ name: string; indent: string; eol: "\n" | "\r\n" }> = [
   { name: "lf-4space", indent: "    ", eol: "\n" },
   { name: "lf-tab", indent: "\t", eol: "\n" },
   { name: "lf-2space", indent: "  ", eol: "\n" },
   { name: "crlf-tab", indent: "\t", eol: "\r\n" },
  ];

  for (const c of cases) {
   const configDir = join(base, c.name);
   mkdirSync(configDir, { recursive: true });
   const settingsFile = join(configDir, "settings.json");
   const scriptPath = join(base, "runtime", "reflex-cc.js");
   const rawInitial = `{"theme":"dark"}`
    .replace(`{"theme":"dark"}`, `{${c.eol}${c.indent}"theme": "dark"${c.eol}}${c.eol}`);
   writeFileSync(settingsFile, rawInitial, "utf8");

   const parsed = parseClaudeSettings(rawInitial, settingsFile);
   expect(parsed.ok).toBe(true);
   if (parsed.ok) {
    expect(parsed.eol).toBe(c.eol);
    expect(parsed.indent).toBe(c.indent);
    expect(parsed.trailingNewline).toBe(true);
   }

   const installed = installClaudeSettings({ configDir, scriptPath });
   expect(installed.ok).toBe(true);
   expect(installed.changed).toBe(true);
   const afterInstall = readFileSync(settingsFile, "utf8");
   expect(afterInstall).toContain(`${c.eol}${c.indent}"theme": "dark",${c.eol}${c.indent}"hooks": {${c.eol}`);
   expect(afterInstall).toContain(`${c.eol}${c.indent}${c.indent}"PreToolUse": [`);
   if (c.eol === "\n") {
    expect(afterInstall).not.toContain("\r\n");
   } else {
    expect(afterInstall.replaceAll("\r\n", "")).not.toContain("\n");
   }

   const uninstalled = uninstallClaudeSettings({ configDir });
   expect(uninstalled.ok).toBe(true);
   expect(uninstalled.changed).toBe(true);
   expect(readFileSync(settingsFile, "utf8")).toBe(rawInitial);
  }
 });

 test("10. isReflexHookCommand hardening: rejects echo/comments/non-hook lookalikes and handles shell wrappers end-to-end", () => {
  const positives = [
   "node '/home/user/.reflex/runtime/reflex-cc.js' hook PreToolUse",
   "node '/home/my user/reflex home/reflex-cc.js' hook SessionStart",
   "node '/home/o'\\''brien/.reflex/reflex-cc.js' hook Stop",
   "node '/home/a\\b/reflex-cc.js' hook PostToolUse",
   "node \"C:\\Program Files\\Reflex\\reflex-cc.js\" hook PreToolUse",
   "node C:\\Users\\alice\\.reflex\\runtime\\reflex-cc.js hook Stop",
   "& \"C:\\path\\to\\reflex-cc.js\" hook PreToolUse",
   "reflex-cc hook PreToolUse",
   "reflex-cc hook",
   "bash -c \"node '/path/reflex-cc.js' hook\"",
   "sh -c \"node \\\"/path/reflex-cc.js\\\" hook PreToolUse\"",
   "bash -lc 'node \"/path/reflex-cc.js\" hook'",
   "powershell -NoProfile -ExecutionPolicy Bypass -Command \"& 'C:\\path\\reflex-cc.js' hook PreToolUse\"",
   "cmd /c \"node \\\"C:\\path\\reflex-cc.js\\\" hook PreToolUse\"",
   "cmd.exe /d /c \"node \\\"C:\\path\\reflex-cc.js\\\" hook PreToolUse\"",
   "bun --smol run '/path/reflex-cc.js' hook PreToolUse",
   "REFLEX_HOME=/tmp/h node --no-warnings '/path/reflex-cc.js' hook PreToolUse",
  ];
  for (const cmd of positives) {
   expect(isReflexHookCommand(cmd)).toBe(true);
  }

  const negatives = [
   "echo \"see reflex-cc hook docs\"",
   "echo /path/reflex-cc hook",
   "printf '%s\\n' \"reflex-cc hook PreToolUse\"",
   "true # reflex-cc hook PreToolUse",
   "# node '/path/reflex-cc.js' hook PreToolUse",
   "echo /path/reflex-cc/readme.txt",
   "reflex-cc-helper hook PreToolUse",
   "node /opt/reflex-cc-helper.js hook PreToolUse",
   "node '/opt/reflex-cc.js' status",
   "node '/home/reflex-cc/other.js' hook PreToolUse",
   "node '/opt/reflex-cc.js.bak' hook PreToolUse",
   "bash -c \"echo 'node /path/reflex-cc.js hook'\"",
   "bash -c \"true # node '/path/reflex-cc.js' hook\"",
   "node -e \"console.log('reflex-cc.js hook')\"",
   "node --eval=\"console.log('reflex-cc.js hook')\"",
   "node --print=\"'reflex-cc.js hook'\"",
   "node --check=/path/reflex-cc.js hook",
   "node -pe \"'reflex-cc.js hook'\"",
   "node -ep \"'reflex-cc.js hook'\"",
   "node '/tmp/wrapper.js' '/path/reflex-cc.js' hook",
   "node '/unclosed/reflex-cc.js hook",
   "",
   "   ",
   null,
   undefined,
  ];
  for (const cmd of negatives) {
   expect(isReflexHookCommand(cmd)).toBe(false);
  }

  // End-to-end merge & uninstall: false-positive-prone user hooks stay intact; shell-wrapped Reflex hook is replaced/removed
  const base = tempDir("cmd-hardening");
  const configDir = join(base, ".claude");
  mkdirSync(configDir, { recursive: true });
  const settingsFile = join(configDir, "settings.json");
  const scriptPath = join(base, "runtime", "reflex-cc.js");
  const userKeep1 = "echo \"see reflex-cc hook docs\"";
  const userKeep2 = "echo /path/reflex-cc hook";
  const userKeep3 = "true # reflex-cc hook PreToolUse";
  writeFileSync(
   settingsFile,
   `${JSON.stringify({
    hooks: {
     PreToolUse: [
      { hooks: [{ type: "command", command: userKeep1 }] },
      { hooks: [{ type: "command", command: userKeep2 }] },
      { matcher: "Bash", hooks: [{ type: "command", command: userKeep3 }] },
      { hooks: [{ type: "command", command: "bash -c \"node '/old/reflex-cc.js' hook\"" }] },
     ],
    },
   }, null, 2)}\n`,
   "utf8",
  );

  const installed = installClaudeSettings({ configDir, scriptPath });
  expect(installed.ok).toBe(true);
  expect(installed.changed).toBe(true);
  const afterInstall = JSON.parse(readFileSync(settingsFile, "utf8")) as {
   hooks: { PreToolUse: Array<{ matcher?: string; hooks: Array<{ command: string }> }> };
  };
  expect(afterInstall.hooks.PreToolUse.map((g) => g.hooks[0]!.command)).toEqual([
   userKeep1,
   userKeep2,
   userKeep3,
   reflexHookCommand(resolve(scriptPath), "PreToolUse"),
  ]);

  const uninstalled = uninstallClaudeSettings({ configDir });
  expect(uninstalled.ok).toBe(true);
  expect(uninstalled.changed).toBe(true);
  const afterUninstall = JSON.parse(readFileSync(settingsFile, "utf8")) as {
   hooks: { PreToolUse: Array<{ matcher?: string; hooks: Array<{ command: string }> }> };
  };
  expect(afterUninstall.hooks.PreToolUse.map((g) => g.hooks[0]!.command)).toEqual([
   userKeep1,
   userKeep2,
   userKeep3,
  ]);
 });

 test("installClaudeSettings and uninstallClaudeSettings refuse symlinked settings.json without overwriting target", () => {
  const base = tempDir("symlink");
  const configDir = join(base, ".claude");
  mkdirSync(configDir, { recursive: true });
  const realTarget = join(base, "outside-target.json");
  const targetPayload = '{"keep":true}\n';
  writeFileSync(realTarget, targetPayload, "utf8");
  const settingsFile = join(configDir, "settings.json");
  symlinkSync(realTarget, settingsFile);

  const ins = installClaudeSettings({ configDir, scriptPath: join(base, "reflex-cc.js") });
  expect(ins.ok).toBe(false);
  expect(ins.code).toBe("SYMLINK_REFUSED");
  expect(lstatSync(settingsFile).isSymbolicLink()).toBe(true);
  expect(readFileSync(realTarget, "utf8")).toBe(targetPayload);

  const unins = uninstallClaudeSettings({ configDir });
  expect(unins.ok).toBe(false);
  expect(unins.code).toBe("SYMLINK_REFUSED");
  expect(lstatSync(settingsFile).isSymbolicLink()).toBe(true);
  expect(readFileSync(realTarget, "utf8")).toBe(targetPayload);
 });

 test("real-HOME isolation: claudeConfigDir, claudeSettingsPath, and install/uninstall honor env.HOME and never leak to fallback sentinel", () => {
  const sentinelHome = tempDir("sentinel-home");
  const sentinelClaudeDir = join(resolve(sentinelHome), ".claude");
  const sentinelClaudeSettings = join(sentinelClaudeDir, "settings.json");
  mkdirSync(sentinelClaudeDir, { recursive: true });
  const sentinelContent = '{"sentinel":true}\n';
  writeFileSync(sentinelClaudeSettings, sentinelContent, "utf8");

  const fakeHome = tempDir("fake-home");
  const expectedDir = join(resolve(fakeHome), ".claude");
  const expectedSettings = join(expectedDir, "settings.json");
  const expectedScript = join(resolve(fakeHome), ".reflex", "runtime", "reflex-cc.js");
  expect(expectedDir).not.toBe(sentinelClaudeDir);

  // Explicit env argument honors HOME (and blank CLAUDE_CONFIG_DIR falls back to env.HOME)
  const isoEnv: NodeJS.ProcessEnv = { HOME: fakeHome, USERPROFILE: fakeHome };
  expect(claudeConfigDir(isoEnv)).toBe(expectedDir);
  expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "   ", ...isoEnv })).toBe(expectedDir);
  expect(claudeSettingsPath(undefined, isoEnv)).toBe(expectedSettings);

  const expectedScriptJson = JSON.stringify(expectedScript).slice(1, -1);

  // Explicit opts.env installs & uninstalls strictly inside fakeHome
  const dryEnv = installClaudeSettings({ env: isoEnv, dryRun: true });
  expect(dryEnv.ok).toBe(true);
  expect(dryEnv.path).toBe(expectedSettings);
  expect(dryEnv.diff).toContain(expectedScriptJson);
  expect(existsSync(expectedSettings)).toBe(false);

  const insEnv = installClaudeSettings({ env: isoEnv });
  expect(insEnv.ok).toBe(true);
  expect(insEnv.changed).toBe(true);
  expect(insEnv.path).toBe(expectedSettings);
  expect(existsSync(expectedSettings)).toBe(true);
  expect(readFileSync(expectedSettings, "utf8")).toContain(expectedScriptJson);

  const uninsEnv = uninstallClaudeSettings({ env: isoEnv });
  expect(uninsEnv.ok).toBe(true);
  expect(uninsEnv.changed).toBe(true);
  expect(uninsEnv.path).toBe(expectedSettings);

  // Mutated process.env.HOME under Bun on Linux (where os.homedir() ignores HOME) must still never leak
  const procFakeHome = tempDir("proc-fake-home");
  const procExpectedDir = join(resolve(procFakeHome), ".claude");
  const procExpectedSettings = join(procExpectedDir, "settings.json");
  const prev = {
   HOME: process.env.HOME,
   USERPROFILE: process.env.USERPROFILE,
   CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
   REFLEX_HOME: process.env.REFLEX_HOME,
  };
  try {
   process.env.HOME = sentinelHome;
   process.env.USERPROFILE = sentinelHome;
   delete process.env.CLAUDE_CONFIG_DIR;
   delete process.env.REFLEX_HOME;

   // Explicit opts.env still isolates away from ambient sentinelHome
   const scopedDry = installClaudeSettings({ env: isoEnv, dryRun: true });
   expect(scopedDry.ok).toBe(true);
   expect(scopedDry.path).toBe(expectedSettings);

   process.env.HOME = procFakeHome;
   process.env.USERPROFILE = procFakeHome;

   expect(claudeConfigDir()).toBe(procExpectedDir);
   expect(claudeSettingsPath()).toBe(procExpectedSettings);

   const procIns = installClaudeSettings({ dryRun: true });
   expect(procIns.ok).toBe(true);
   expect(procIns.path).toBe(procExpectedSettings);
   expect(procIns.path.startsWith(resolve(procFakeHome))).toBe(true);
   expect(procIns.diff).toContain(
    JSON.stringify(join(resolve(procFakeHome), ".reflex", "runtime", "reflex-cc.js")).slice(1, -1),
   );
  } finally {
   for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
   }
  }

  // Sentinel home settings.json must be byte-for-byte untouched
  expect(readFileSync(sentinelClaudeSettings, "utf8")).toBe(sentinelContent);
 });

 test("portable --home, --kind, and --provider flags are preserved by mergeClaudeHooks and recognized on uninstall", () => {
  const dir = tempDir("portable-flags");
  const settingsFile = join(dir, "settings.json");
  const hooks = buildReflexHooks(".reflex-home/runtime/reflex-cc.js", {
   homeFlag: ".reflex-home",
   kindFlag: "coordinator",
  });
  const cmd = hooks.PreToolUse![0]!.hooks[0]!.command;
  expect(cmd).toBe("node '.reflex-home/runtime/reflex-cc.js' --home '.reflex-home' --kind 'coordinator' hook PreToolUse");
  expect(isReflexHookCommand(cmd)).toBe(true);
  expect(isReflexHookCommand("node .reflex-home/runtime/reflex-cc.js --home=.reflex-home --kind=reviewer hook Stop")).toBe(true);

  // Reconciling with a new scriptPath preserves explicit --home, --kind, and --provider options
  const docWithFlags = {
   hooks: {
    ...hooks,
    PreToolUse: [
     {
      hooks: [
       {
        type: "command",
        command: "node '/old/reflex-cc.js' --home '.reflex-home' --kind 'lead' --provider '/opt/p1.js' --provider='/opt/p2.js' hook PreToolUse",
        timeout: 10,
       },
      ],
     },
    ],
    Stop: [
     { hooks: [{ type: "command", command: "node '/old/reflex-cc.js' hook Stop", timeout: 10 }] },
     { hooks: [{ type: "command", command: "node '/older/reflex-cc.js' hook Stop", timeout: 10 }] },
    ],
   },
  };
  const merged = mergeClaudeHooks(docWithFlags, "/new/reflex-cc.js");
  expect(merged.changed).toBe(true);
  const mergedHooks = merged.doc.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  expect(mergedHooks.PreToolUse).toHaveLength(1);
  expect(mergedHooks.PreToolUse![0]!.hooks[0]!.command).toBe(
   "node '/new/reflex-cc.js' --home '.reflex-home' --kind 'lead' --provider '/opt/p1.js' --provider '/opt/p2.js' hook PreToolUse",
  );
  // Idempotent on second merge with same scriptPath
  const mergedAgain = mergeClaudeHooks(merged.doc, "/new/reflex-cc.js");
  expect(mergedAgain.changed).toBe(false);
  // Ordinary unflagged duplicates are still deduplicated to a single unflagged entry
  expect(mergedHooks.Stop).toHaveLength(1);
  expect(mergedHooks.Stop![0]!.hooks[0]!.command).toBe("node '/new/reflex-cc.js' hook Stop");

  writeFileSync(settingsFile, `${JSON.stringify(merged.doc, null, 2)}\n`, "utf8");
  const removed = uninstallClaudeSettings({ settingsPath: settingsFile });
  expect(removed.ok).toBe(true);
  expect(removed.changed).toBe(true);
  expect(JSON.parse(readFileSync(settingsFile, "utf8"))).toEqual({});
 });
});
