import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
 CODEX_HOOK_EVENTS,
 codexDialect,
 HOST,
 installedScript,
 journalDays,
 pausedFlag,
 runCodexHook,
 sweepJournals,
} from "../../src/codex/adapter.ts";
import {
 codexHooksJson as indexCodexHooksJson,
 codexPluginManifest as indexCodexPluginManifest,
 installedCodexScript as indexInstalledCodexScript,
 main as codexMain,
} from "../../src/codex/index.ts";
import {
 codexHome,
 codexHooksJson,
 codexHooksPath,
 codexPluginManifest,
 codexPluginManifestPath,
 formatHookCommand,
 installCodexHooks,
 installCodexPlugin,
 installedCodexScript,
 isReflexCodexCommand,
 mergeCodexHooksDoc,
 parseHooksDocument,
 uninstallCodexHooks,
 unmergeCodexHooksDoc,
} from "../../src/codex/settings.ts";
import { sha256 } from "../../src/core/index.ts";
import { journalPath, journalTypes, readJournal } from "../../src/hooks/journal.ts";
import { extractResultText, extractToolFields } from "../../src/hooks/tools.ts";
import { trustHashes } from "../../src/loop/index.ts";
import type { LogRow } from "../../src/types.ts";

const REPO = join(import.meta.dir, "..", "..");
const ENTRY = join(REPO, "src", "codex", "index.ts");

const temps: string[] = [];
const temp = (tag: string): string => {
 const d = mkdtempSync(join(tmpdir(), `reflex-codex-${tag}-`));
 temps.push(d);
 return d;
};

const realEnv = { ...process.env };
const sentinel = mkdtempSync(join(tmpdir(), "reflex-codex-sentinel-"));
temps.push(sentinel);
const sentinelUser = join(sentinel, "user");
const sentinelReflex = join(sentinel, "reflex-home");
const sentinelCodex = join(sentinel, "codex-home");
mkdirSync(sentinelUser, { recursive: true });

beforeAll(() => {
 process.env.HOME = sentinelUser;
 process.env.USERPROFILE = sentinelUser;
 process.env.REFLEX_HOME = sentinelReflex;
 process.env.CODEX_HOME = sentinelCodex;
});

afterAll(() => {
 for (const k of ["HOME", "USERPROFILE", "REFLEX_HOME", "CODEX_HOME", "REFLEX_PAUSED", "REFLEX_KIND", "REFLEX_ENV", "REFLEX_MODEL"] as const) {
  if (realEnv[k] === undefined) delete process.env[k];
  else process.env[k] = realEnv[k];
 }
 for (const d of temps) rmSync(d, { recursive: true, force: true });
});

let home = "";
let root = "";
beforeEach(() => {
 home = temp("home");
 root = temp("root");
});

const noGit = () => undefined;

const writeRule = (rel: string, front: string, body: string, dir = home): string => {
 const p = join(dir, rel);
 mkdirSync(join(p, ".."), { recursive: true });
 const text = `---\n${front}\n---\n${body}\n`;
 writeFileSync(p, text, "utf8");
 return text;
};

const invoke = (event: string, extra: Record<string, unknown> = {}, session = "cx-1") =>
 runCodexHook(
  event,
  JSON.stringify({ session_id: session, cwd: root, hook_event_name: event, ...extra }),
  { home, git: noGit },
 );

const readLogs = (): LogRow[] => {
 const dir = join(home, "log");
 if (!existsSync(dir)) return [];
 return readdirSync(dir)
  .filter((n) => n.endsWith(".jsonl"))
  .flatMap((n) =>
   readFileSync(join(dir, n), "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l) as LogRow),
  );
};

describe("codex tool aliasing and result normalization", () => {
 test("aliases shell/exec_command -> bash and apply_patch -> edit with cmd/command and patch support", () => {
  const opts = codexDialect.toolInputOptions;
  expect(extractToolFields(HOST, "shell", { command: "ls -la" }, opts)).toEqual({
   tool: "bash",
   command: "ls -la",
  });
  expect(extractToolFields(HOST, "exec_command", { cmd: "pnpm test" }, opts)).toEqual({
   tool: "bash",
   command: "pnpm test",
  });
  expect(extractToolFields(HOST, "exec_command", { command: "git status" }, opts)).toEqual({
   tool: "bash",
   command: "git status",
  });
  expect(extractToolFields(HOST, "apply_patch", { file_path: "src/a.ts", patch: "+hello" }, opts)).toEqual({
   tool: "edit",
   path: "src/a.ts",
   content: "+hello",
  });
  expect(extractToolFields(HOST, "mcp__github__update_issue", { issue_number: 42 }, opts)).toEqual({
   tool: "mcp__github__update_issue",
  });
  expect(extractToolFields(HOST, "toString", null, opts)).toEqual({ tool: "toString" });
  expect(extractToolFields(HOST, "__proto__", { command: "x" }, opts)).toEqual({ tool: "__proto__", command: "x" });
 });

 test("extractResultText separates stdout/stderr for bash and strips edit bodies", () => {
  expect(extractResultText(HOST, "shell", { stdout: "ok\nFACT x=1", stderr: "warn" })).toEqual({
   text: "ok\nFACT x=1\nwarn",
   flowText: "ok\nFACT x=1",
  });
  expect(extractResultText(HOST, "exec_command", "plain output")).toEqual({
   text: "plain output",
   flowText: "plain output",
  });
  const editRes = extractResultText(HOST, "apply_patch", {
   filePath: "src/a.ts",
   type: "update",
   content: "SECRET_BODY",
   patch: "SECRET_PATCH",
  });
  expect(editRes.text).toBe('{"filePath":"src/a.ts","type":"update"}');
  expect(editRes.text).not.toContain("SECRET_");
 });
});

describe("codex hook adapter & lifecycle", () => {
 test("SessionStart emits untrusted/invalid notices once, logs host: codex, and sweeps stale journals", async () => {
  writeRule("untrusted.md", "on: prompt\nmatch: never\ndo: inject", "Untrusted.", join(root, ".reflex"));
  writeRule("bad.md", "on: nope\nmatch: x\ndo: inject", "Bad.");

  const stale = journalPath(home, "old-session", "codex");
  mkdirSync(join(stale, ".."), { recursive: true });
  writeFileSync(stale, '{"type":"custom","customType":"dev.reflex.codex.start"}\n');
  const oldTime = new Date(Date.now() - 20 * 86_400_000);
  const { utimesSync } = await import("node:fs");
  utimesSync(stale, oldTime, oldTime);
  writeFileSync(join(home, "config.json"), JSON.stringify({ codexJournalDays: 7 }));
  expect(journalDays(home)).toBe(7);

  const first = await invoke("SessionStart", { model: "gpt-5", source: "startup" });
  expect(first.exitCode).toBe(0);
  expect(first.stderr).toBeUndefined();
  const msg = String(first.stdout?.systemMessage ?? "");
  expect(msg).toContain("1 untrusted project file(s)");
  expect(msg).toContain("reflex trust");
  expect(msg).toContain("1 invalid rule file(s)");
  expect(existsSync(stale)).toBe(false);

  const second = await invoke("SessionStart", { model: "gpt-5", source: "resume" });
  expect(second).toEqual({ exitCode: 0 });

  const sessRow = readLogs().find((r): r is Extract<LogRow, { kind: "session" }> => r.kind === "session");
  expect(sessRow?.host).toBe("codex");
  expect(sweepJournals(home, journalPath(home, "cx-1", "codex"), 7)).toEqual([]);
 });

 test("UserPromptSubmit handles inject, slash bypass, block (exit 2), and fail-closed ask (exit 2)", async () => {
  writeRule("hint.md", "on: prompt\nmatch: text~^hello\ndo: inject", "Be concise.");
  writeRule("blk.md", "on: prompt\nmatch: text~^forbid$\ndo: block", "Forbidden prompt.");
  writeRule("ask.md", "on: prompt\nmatch: text~^confirm$\ndo: ask", "Are you sure?");

  const inj = await invoke("UserPromptSubmit", { prompt: "hello world" });
  expect(inj).toEqual({
   exitCode: 0,
   stdout: { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Be concise." } },
  });

  const slash = await invoke("UserPromptSubmit", { prompt: "/forbid" });
  expect(slash).toEqual({ exitCode: 0 });

  const blk = await invoke("UserPromptSubmit", { prompt: "forbid" });
  expect(blk).toEqual({ exitCode: 2, stderr: "Forbidden prompt.\n— reflex user/blk" });

  const ask = await invoke("UserPromptSubmit", { prompt: "confirm" });
  expect(ask).toEqual({ exitCode: 2, stderr: "Are you sure?\n(needs confirmation, no UI)\n— reflex user/ask" });
  expect(readLogs().filter((r) => r.kind === "fired" && r.reflex === "ask")).toEqual([
   expect.objectContaining({ delivered: false, action: "ask" }),
  ]);
 });

 test("PreToolUse supports Grammar v1.1, kind/model/env/profiles, and fail-closed ask", async () => {
  const prevKind = process.env.REFLEX_KIND;
  const prevEnv = process.env.REFLEX_ENV;
  process.env.REFLEX_KIND = "builder";
  process.env.REFLEX_ENV = "ci";
  try {
   writeRule(
    "v11-block.md",
    'on: tool\nwhen: kind:builder,env:ci,model~gpt-5\nmatch: cmd "git push"\nunless: cmd "git push --dry-run"\ndo: block',
    "Push blocked for builder.",
   );
   writeRule(
    "args-inj.md",
    "on: tool\nmatch: tool~^mcp__gh__create$,args.owner~^org$\ndo: inject",
    "Check org labels.",
   );
   writeRule("ask-del.md", "on: tool\nmatch: tool~^bash$,command~^rm\\b\ndo: ask", "Confirm rm.");

   const blk = await invoke("PreToolUse", {
    model: "gpt-5",
    tool_name: "exec_command",
    tool_input: { cmd: "git push origin main" },
    tool_use_id: "t1",
   });
   expect(blk).toEqual({ exitCode: 2, stderr: "Push blocked for builder.\n— reflex user/v11-block" });

   const dry = await invoke("PreToolUse", {
    model: "gpt-5",
    tool_name: "exec_command",
    tool_input: { cmd: "git push --dry-run" },
    tool_use_id: "t2",
   });
   expect(dry).toEqual({ exitCode: 0 });

   const mcp = await invoke("PreToolUse", {
    model: "gpt-5",
    tool_name: "mcp__gh__create",
    tool_input: { owner: "org", title: "hi" },
    tool_use_id: "t3",
   });
   expect(mcp).toEqual({
    exitCode: 0,
    stdout: { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "Check org labels." } },
   });

   const ask = await invoke("PreToolUse", {
    model: "gpt-5",
    tool_name: "shell",
    tool_input: { command: "rm -rf tmp" },
    tool_use_id: "t4",
   });
   expect(ask).toEqual({ exitCode: 2, stderr: "Confirm rm.\n(needs confirmation, no UI)\n— reflex user/ask-del" });
   const types = journalTypes(codexDialect.journalPrefix);
   const entries = readJournal(journalPath(home, "cx-1", "codex"));
   expect(entries.some((e) => e.customType === types.ask)).toBe(false);
  } finally {
   if (prevKind === undefined) delete process.env.REFLEX_KIND;
   else process.env.REFLEX_KIND = prevKind;
   if (prevEnv === undefined) delete process.env.REFLEX_ENV;
   else process.env.REFLEX_ENV = prevEnv;
  }
 });

 test("PostToolUse delivers result injects and flow steps directly without PostToolBatch", async () => {
  writeRule(
   "flow.md",
   "flow: 1\nstart: prompt text~^go$",
   [
    "## facts",
    "done_test: yes",
    "## test",
    "when: done_test=?",
    'act: cmd "pnpm test"',
    "ok: => done_test=yes",
    "Run pnpm test.",
    "## fin",
    "when: done_test=yes",
    "terminal: done",
    "Done.",
   ].join("\n"),
  );

  const p = await invoke("UserPromptSubmit", { prompt: "go" });
  expect(p.exitCode).toBe(0);
  expect((p.stdout?.hookSpecificOutput as Record<string, unknown>)?.additionalContext).toBe(
   'Flow flow, step "test": Run pnpm test.',
  );

  const stopEarly = await invoke("Stop", { last_assistant_message: "finished", stop_hook_active: false });
  expect(stopEarly.exitCode).toBe(2);
  expect(stopEarly.stderr).toContain('Flow flow is at step "test"');

  const pre = await invoke("PreToolUse", {
   tool_name: "exec_command",
   tool_input: { cmd: "pnpm test" },
   tool_use_id: "c1",
  });
  expect(pre).toEqual({ exitCode: 0 });

  const post = await invoke("PostToolUse", {
   tool_name: "exec_command",
   tool_input: { cmd: "pnpm test" },
   tool_response: { stdout: "ok" },
   tool_use_id: "c1",
  });
  expect(post).toEqual({
   exitCode: 0,
   stdout: { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: 'Flow flow, step "fin": Done.' } },
  });

  const stopDone = await invoke("Stop", { last_assistant_message: "all done", stop_hook_active: false });
  expect(stopDone).toEqual({ exitCode: 0 });

  const types = journalTypes(codexDialect.journalPrefix);
  const entries = readJournal(journalPath(home, "cx-1", "codex"));
  expect(entries.some((e) => e.customType === types.resulted)).toBe(false);
 });

 test("Stop enforces stop_hook_active and once-per-turn inject", async () => {
  writeRule("s-inj.md", "on: stop\nmatch: text~CHECK\ndo: inject", "Verify output.");
  const r1 = await invoke("Stop", { last_assistant_message: "CHECK", stop_hook_active: false });
  expect(r1).toEqual({
   exitCode: 0,
   stdout: { hookSpecificOutput: { hookEventName: "Stop", additionalContext: "Verify output." } },
  });
  // Second Stop in the same turn does not repeat stop inject.
  const r2 = await invoke("Stop", { last_assistant_message: "CHECK", stop_hook_active: false });
  expect(r2).toEqual({ exitCode: 0 });
  // Fresh turn with stop_hook_active: true still suppresses Stop inject.
  await invoke("UserPromptSubmit", { prompt: "another turn" });
  const r3 = await invoke("Stop", { last_assistant_message: "CHECK", stop_hook_active: true });
  expect(r3).toEqual({ exitCode: 0 });
 });

 test("malformed stdin, missing fields, unknown events, pause, and subagent isolation", async () => {
  writeRule("blk.md", "on: tool\nmatch: tool~^bash$\ndo: block", "Blocked.");

  for (const ev of ["FutureCodexEvent", "PostToolBatch", "SessionEnd"]) {
   expect(await runCodexHook(ev, JSON.stringify({ session_id: "s", cwd: root }), { home, git: noGit })).toEqual({
    exitCode: 0,
   });
  }
  for (const bad of ["{bad", "", "[]", "{}", '{"session_id":"s"}', JSON.stringify({ cwd: root })]) {
   expect(await runCodexHook("PreToolUse", bad, { home, git: noGit })).toEqual({ exitCode: 0 });
  }

  const prevPaused = process.env.REFLEX_PAUSED;
  try {
   process.env.REFLEX_PAUSED = "1";
   expect(
    await invoke("PreToolUse", { tool_name: "shell", tool_input: { command: "ls" }, tool_use_id: "p1" }, "s-pause"),
   ).toEqual({ exitCode: 0 });

   process.env.REFLEX_PAUSED = "false";
   const active = await invoke(
    "PreToolUse",
    { tool_name: "shell", tool_input: { command: "ls" }, tool_use_id: "p2" },
    "s-pause",
   );
   expect(active.exitCode).toBe(2);

   mkdirSync(join(pausedFlag(home), ".."), { recursive: true });
   writeFileSync(pausedFlag(home), "");
   expect(
    await invoke("PreToolUse", { tool_name: "shell", tool_input: { command: "ls" }, tool_use_id: "p3" }, "s-pause"),
   ).toEqual({ exitCode: 0 });
   rmSync(pausedFlag(home), { force: true });
  } finally {
   if (prevPaused === undefined) delete process.env.REFLEX_PAUSED;
   else process.env.REFLEX_PAUSED = prevPaused;
  }

  // Subagent isolation writes separate <session>:<agent_id> journal and evaluates active rules.
  const sub = await invoke(
   "PreToolUse",
   { agent_id: "worker-1", tool_name: "shell", tool_input: { command: "ls" }, tool_use_id: "sub1" },
   "s-main",
  );
  expect(sub.exitCode).toBe(2);
  expect(existsSync(journalPath(home, "s-main:worker-1", "codex"))).toBe(true);
  expect(existsSync(journalPath(home, "s-main", "codex"))).toBe(false);
 });
});

describe("codex settings.ts (hooks.json & plugin.json)", () => {
 test("path helpers, command quoting (POSIX + win32), and command detection", () => {
  expect(codexHome({ CODEX_HOME: join(root, "custom-codex") })).toBe(resolve(root, "custom-codex"));
  expect(codexHooksPath(join(root, "cx"))).toBe(join(root, "cx", "hooks.json"));
  expect(installedCodexScript(home)).toBe(installedScript(home));
  expect(codexPluginManifestPath(root)).toBe(join(resolve(root), ".codex-plugin", "plugin.json"));

  const posixCmd = formatHookCommand("/tmp/with space/reflex-hook.js", "PreToolUse", "linux");
  expect(posixCmd).toBe("node '/tmp/with space/reflex-hook.js' hook PreToolUse");
  const winCmd = formatHookCommand('C:\\Users\\a b\\reflex-hook.js', "PreToolUse", "win32");
  expect(winCmd).toBe('node "C:\\Users\\a b\\reflex-hook.js" hook PreToolUse');

  expect(isReflexCodexCommand(posixCmd)).toBe(true);
  expect(isReflexCodexCommand(winCmd)).toBe(true);
  expect(isReflexCodexCommand(`node '/tmp/it'\\''s/reflex-hook.js' hook PreToolUse`)).toBe(true);
  expect(isReflexCodexCommand('bash -c "node \'/path/reflex-hook.js\' hook PreToolUse"')).toBe(true);
  expect(isReflexCodexCommand("node '/path/reflex-hook.js' PreToolUse")).toBe(true);
  expect(isReflexCodexCommand("reflex-hook Stop")).toBe(true);
  expect(isReflexCodexCommand("env FOO=1 node /path/reflex-hook.js hook SessionStart")).toBe(true);
  expect(isReflexCodexCommand('cmd /c node "C:\\Users\\a b\\reflex-hook.js" hook UserPromptSubmit')).toBe(true);
  expect(isReflexCodexCommand('cmd.exe /d /c "node \\"C:\\path\\reflex-hook.js\\" hook PreToolUse"')).toBe(true);
  expect(isReflexCodexCommand("bun --smol run /path/reflex-hook.js hook PreToolUse")).toBe(true);
  expect(isReflexCodexCommand(`pwsh -Command "node 'C:\\\\Users\\\\a b\\\\reflex-hook.js' hook PostToolUse"`)).toBe(true);

  for (const nonReflex of [
   "echo codex-user-hook",
   "echo reflex-hook.js",
   "echo 'reflex-hook'",
   'echo "see reflex-hook.js hook"',
   "printf '%s' 'reflex-hook.js hook PreToolUse'",
   "true # reflex-hook.js hook PreToolUse",
   "# node /path/reflex-hook.js hook PreToolUse",
   "cd /tmp/reflex-hook.js && ./user-hook.sh",
   "FOO=/tmp/reflex-hook.js ./user-hook.sh",
   "node /tmp/user-hook.js --config /etc/reflex-hook.js",
   "node -e \"console.log('reflex-hook.js hook PreToolUse')\"",
   "node --eval=\"console.log('reflex-hook.js hook PreToolUse')\"",
   "node --print=\"'reflex-hook.js hook PreToolUse'\"",
   "node --check=/path/reflex-hook.js hook PreToolUse",
   "node -pe \"'reflex-hook.js hook PreToolUse'\"",
   "node -ep \"'reflex-hook.js hook PreToolUse'\"",
   "node '/path/reflex-hook.js' status",
   "node '/path/reflex-hook.js'",
   'node "/path/reflex-hook.js"hook PreToolUse',
   "node /tmp/reflex-hook.js/my-custom-hook.js hook PreToolUse",
   "node /tmp/reflex-hook-custom.js hook PreToolUse",
  ]) {
   expect(isReflexCodexCommand(nonReflex)).toBe(false);
  }

  if (process.platform !== "win32") {
   const quotedPath = "/tmp/$HOME/`id`/reflex-hook.js";
   const cmd = formatHookCommand(quotedPath, "Stop", "linux");
   const scriptArg = cmd.replace(/^node\s+/, "").replace(/\s+hook\s+Stop$/, "");
   const r = spawnSync("sh", ["-c", `printf '%s' ${scriptArg}`], { encoding: "utf8" });
   expect(r.status).toBe(0);
   expect(r.stdout).toBe(quotedPath);
  }

  const parsed = JSON.parse(codexHooksJson("/opt/reflex-hook.js", "linux")) as {
   hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string; timeoutSec: number }> }>>;
  };
  expect(Object.keys(parsed.hooks)).toEqual([...CODEX_HOOK_EVENTS]);
  for (const ev of CODEX_HOOK_EVENTS) {
   expect(parsed.hooks[ev]).toEqual([
    { hooks: [{ type: "command", command: `node '/opt/reflex-hook.js' hook ${ev}`, timeoutSec: 10 }] },
   ]);
  }
 });

 test("parseHooksDocument, mergeCodexHooksDoc, unmergeCodexHooksDoc validate and preserve user hooks", () => {
  expect(() => parseHooksDocument("{bad")).toThrow(/Malformed JSON/);
  expect(() => parseHooksDocument("[]")).toThrow(/expected a JSON object/);
  expect(() => parseHooksDocument('{"hooks":[]}')).toThrow(/expected an object/);
  expect(() => parseHooksDocument('{"hooks":{"PreToolUse":{}}}')).toThrow(/expected an array/);

  const existing = {
   customKey: { keep: true },
   hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo user-pre" }] }],
    FutureEvent: [{ hooks: [{ type: "command", command: "echo future" }] }],
   },
  };
  const merged = mergeCodexHooksDoc(existing, "/app/reflex-hook.js", "linux");
  expect(merged.customKey).toEqual({ keep: true });
  const hooks = merged.hooks as Record<string, unknown[]>;
  expect(hooks.FutureEvent).toEqual(existing.hooks.FutureEvent);
  expect(hooks.PreToolUse).toHaveLength(2);

  const unmerged = unmergeCodexHooksDoc(merged);
  const afterHooks = unmerged.hooks as Record<string, unknown[]>;
  expect(afterHooks.PreToolUse).toEqual(existing.hooks.PreToolUse);
  expect(afterHooks.FutureEvent).toEqual(existing.hooks.FutureEvent);
  for (const ev of ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop"]) {
   expect(afterHooks[ev]).toBeUndefined();
  }
 });

 test("installCodexHooks & uninstallCodexHooks: dryRun, backup, idempotency, malformed refusal, CRLF/BOM", () => {
  const cxDir = join(root, ".codex");
  const hooksPath = join(cxDir, "hooks.json");
  const script = join(home, "runtime", "reflex-hook.js");

  // Dry run on non-existent file creates nothing.
  const dry = installCodexHooks({ hooksPath, script, dryRun: true });
  expect(dry.ok).toBe(true);
  expect(dry.changed).toBe(true);
  expect(dry.diff).toContain("--- /dev/null");
  expect(existsSync(cxDir)).toBe(false);

  // Fresh install.
  const fresh = installCodexHooks({ hooksPath, script });
  expect(fresh.ok).toBe(true);
  expect(fresh.changed).toBe(true);
  if (fresh.ok) expect(fresh.backupPath).toBeUndefined();
  expect(existsSync(hooksPath)).toBe(true);

  // Idempotent re-run produces changed: false and no backup.
  const again = installCodexHooks({ hooksPath, script });
  expect(again.ok).toBe(true);
  expect(again.changed).toBe(false);
  expect(readdirSync(cxDir)).toEqual(["hooks.json"]);

  // Pre-existing file with CRLF + user hook creates exact-byte backup and preserves CRLF + user hook.
  const userDoc =
   '\uFEFF{\r\n  "theme": "light",\r\n  "hooks": {\r\n    "Stop": [\r\n      {\r\n        "hooks": [\r\n          {\r\n            "type": "command",\r\n            "command": "echo user-stop"\r\n          }\r\n        ]\r\n      }\r\n    ]\r\n  }\r\n}\r\n';
  writeFileSync(hooksPath, userDoc, "utf8");
  const fixedNow = () => new Date("2026-11-30T10:15:30.123Z");
  const merged = installCodexHooks({ hooksPath, script, now: fixedNow });
  expect(merged.ok).toBe(true);
  expect(merged.changed).toBe(true);
  if (!merged.ok) throw new Error("expected ok");
  expect(merged.backupPath).toBe(join(cxDir, "hooks.json.bak-2026-11-30T10-15-30-123Z"));
  expect(readFileSync(merged.backupPath!, "utf8")).toBe(userDoc);
  const mergedText = readFileSync(hooksPath, "utf8");
  expect(mergedText.startsWith("\uFEFF")).toBe(true);
  expect(mergedText).toContain("\r\n");

  // Uninstall removes Reflex hooks and keeps user-stop.
  const un = uninstallCodexHooks({ hooksPath, now: fixedNow });
  expect(un.ok).toBe(true);
  expect(un.changed).toBe(true);
  const afterUn = JSON.parse(readFileSync(hooksPath, "utf8").replace(/^\uFEFF/, "")) as {
   theme: string;
   hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };
  expect(afterUn.theme).toBe("light");
  expect(afterUn.hooks.Stop?.[0]?.hooks[0]?.command).toBe("echo user-stop");
  expect(afterUn.hooks.PreToolUse).toBeUndefined();

  // Corrupt hooks.json is refused without creating backup or touching bytes.
  const corruptPath = join(root, "corrupt-hooks.json");
  const corrupt = "{ broken json";
  writeFileSync(corruptPath, corrupt, "utf8");
  const refused = installCodexHooks({ hooksPath: corruptPath, script });
  expect(refused.ok).toBe(false);
  expect(readFileSync(corruptPath, "utf8")).toBe(corrupt);
  expect(readdirSync(root).filter((n) => n.startsWith("corrupt-hooks.json.bak-"))).toEqual([]);

  // Symlinked hooks.json is refused without overwriting symlink target.
  const symDir = join(root, "sym-codex");
  mkdirSync(symDir, { recursive: true });
  const outside = join(symDir, "outside.json");
  const outsideBytes = '{"keep":"codex"}\n';
  writeFileSync(outside, outsideBytes, "utf8");
  const symHooks = join(symDir, "hooks.json");
  symlinkSync(outside, symHooks);
  const symIns = installCodexHooks({ hooksPath: symHooks, script });
  expect(symIns.ok).toBe(false);
  if (!symIns.ok) expect(symIns.code).toBe("SYMLINK_REFUSED");
  expect(lstatSync(symHooks).isSymbolicLink()).toBe(true);
  expect(readFileSync(outside, "utf8")).toBe(outsideBytes);
  const symUn = uninstallCodexHooks({ hooksPath: symHooks });
  expect(symUn.ok).toBe(false);
  if (!symUn.ok) expect(symUn.code).toBe("SYMLINK_REFUSED");
  expect(lstatSync(symHooks).isSymbolicLink()).toBe(true);
 });

 test("installCodexPlugin creates .codex-plugin/plugin.json and merges sibling hooks.json", () => {
  const pluginRepo = join(root, "plugin-repo");
  const script = join(home, "runtime", "reflex-hook.js");
  mkdirSync(pluginRepo, { recursive: true });
  writeFileSync(
   join(pluginRepo, "hooks.json"),
   JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo repo-user" }] }] } }, null, 2),
  );

  const dry = installCodexPlugin({ root: pluginRepo, script, dryRun: true });
  expect(dry.ok).toBe(true);
  expect(dry.changed).toBe(true);
  expect(existsSync(codexPluginManifestPath(pluginRepo))).toBe(false);

  const res = installCodexPlugin({ root: pluginRepo, script });
  expect(res.ok).toBe(true);
  expect(res.changed).toBe(true);
  const manifest = JSON.parse(readFileSync(codexPluginManifestPath(pluginRepo), "utf8")) as Record<string, unknown>;
  expect(manifest).toEqual(codexPluginManifest());
  expect(manifest.hooks).toBe("./hooks.json");

  const siblingHooks = JSON.parse(readFileSync(join(pluginRepo, "hooks.json"), "utf8")) as {
   hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };
  const preCmds = siblingHooks.hooks.PreToolUse!.flatMap((g) => g.hooks.map((h) => h.command));
  expect(preCmds).toContain("echo repo-user");
  expect(preCmds.some((c) => isReflexCodexCommand(c))).toBe(true);
 });

 test("merge & unmerge preserve non-Reflex user hooks whose args or env mention reflex-hook", () => {
  const userHooks = {
   hooks: {
    PreToolUse: [
     {
      hooks: [
       { type: "command", command: "cd /tmp/reflex-hook.js && ./user-hook.sh" },
       { type: "command", command: "FOO=/tmp/reflex-hook.js ./user-hook.sh" },
       { type: "command", command: "node /tmp/user-hook.js --config /etc/reflex-hook.js" },
      ],
     },
    ],
   },
  };
  const merged = mergeCodexHooksDoc(userHooks, "/app/reflex-hook.js", "linux");
  const unmerged = unmergeCodexHooksDoc(merged);
  expect(unmerged).toEqual(userHooks);
 });

 test("installCodexHooks & uninstallCodexHooks preserve LF 4-space and tab indentation", () => {
  const script = join(home, "runtime", "reflex-hook.js");

  for (const [label, indent] of [
   ["4space", "    "],
   ["tab", "\t"],
  ] as const) {
   const dir = join(root, `indent-${label}`);
   const hooksPath = join(dir, "hooks.json");
   mkdirSync(dir, { recursive: true });
   const initial = `{\n${indent}"user": true,\n${indent}"hooks": {\n${indent}${indent}"Stop": [\n${indent}${indent}${indent}{\n${indent}${indent}${indent}${indent}"hooks": [\n${indent}${indent}${indent}${indent}${indent}{\n${indent}${indent}${indent}${indent}${indent}${indent}"type": "command",\n${indent}${indent}${indent}${indent}${indent}${indent}"command": "echo user-stop"\n${indent}${indent}${indent}${indent}${indent}}\n${indent}${indent}${indent}${indent}]\n${indent}${indent}${indent}}\n${indent}${indent}]\n${indent}}\n}\n`;
   writeFileSync(hooksPath, initial, "utf8");

   const installed = installCodexHooks({ hooksPath, script });
   expect(installed.ok).toBe(true);
   expect(installed.changed).toBe(true);
   const installedText = readFileSync(hooksPath, "utf8");
   expect(installedText).not.toContain("\r\n");
   expect(installedText.split("\n")[1]).toBe(`${indent}"user": true,`);

   const uninstalled = uninstallCodexHooks({ hooksPath });
   expect(uninstalled.ok).toBe(true);
   expect(uninstalled.changed).toBe(true);
   const uninstalledText = readFileSync(hooksPath, "utf8");
   expect(uninstalledText).not.toContain("\r\n");
   expect(uninstalledText).toBe(initial);
  }
 });

 test("installCodexPlugin is transactional and leaves hooks.json unmutated on .codex-plugin/plugin.json errors", () => {
  const script = join(home, "runtime", "reflex-hook.js");

  // 1. Existing regular file at <root>/.codex-plugin must fail before mutating <root>/hooks.json.
  const blockedRepo = join(root, "blocked-plugin-dir");
  mkdirSync(blockedRepo, { recursive: true });
  const initialHooks = `${JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo keep-me" }] }] } }, null, 2)}\n`;
  const blockedHooksPath = join(blockedRepo, "hooks.json");
  writeFileSync(blockedHooksPath, initialHooks, "utf8");
  writeFileSync(join(blockedRepo, ".codex-plugin"), "not a directory", "utf8");

  const dryBlocked = installCodexPlugin({ root: blockedRepo, script, dryRun: true });
  expect(dryBlocked.ok).toBe(false);
  expect(dryBlocked.changed).toBe(false);

  const resBlocked = installCodexPlugin({ root: blockedRepo, script });
  expect(resBlocked.ok).toBe(false);
  expect(resBlocked.changed).toBe(false);
  expect(readFileSync(blockedHooksPath, "utf8")).toBe(initialHooks);
  expect(readdirSync(blockedRepo).filter((n) => n.startsWith("hooks.json.bak-"))).toEqual([]);

  // 2. Existing directory at <root>/.codex-plugin/plugin.json must fail before mutating <root>/hooks.json.
  const dirPluginRepo = join(root, "dir-plugin-json");
  mkdirSync(join(dirPluginRepo, ".codex-plugin", "plugin.json"), { recursive: true });
  const dirHooksPath = join(dirPluginRepo, "hooks.json");
  writeFileSync(dirHooksPath, initialHooks, "utf8");

  const resDirPlugin = installCodexPlugin({ root: dirPluginRepo, script });
  expect(resDirPlugin.ok).toBe(false);
  expect(resDirPlugin.changed).toBe(false);
  expect(readFileSync(dirHooksPath, "utf8")).toBe(initialHooks);
  expect(readdirSync(dirPluginRepo).filter((n) => n.startsWith("hooks.json.bak-"))).toEqual([]);

  // 3. Invalid hooks.json (directory) leaves .codex-plugin uncreated.
  const badHooksRepo = join(root, "dir-hooks-json");
  mkdirSync(join(badHooksRepo, "hooks.json"), { recursive: true });
  const resBadHooks = installCodexPlugin({ root: badHooksRepo, script });
  expect(resBadHooks.ok).toBe(false);
  expect(resBadHooks.changed).toBe(false);
  expect(existsSync(join(badHooksRepo, ".codex-plugin"))).toBe(false);

  // 4. Symlinked .codex-plugin/plugin.json and symlinked .codex-plugin directory fail closed with SYMLINK_REFUSED.
  const symPluginRepo = join(root, "sym-plugin-json");
  mkdirSync(join(symPluginRepo, ".codex-plugin"), { recursive: true });
  const symTarget = join(root, "outside-plugin.json");
  const symSentinel = '{"keep":"plugin-target"}\n';
  writeFileSync(symTarget, symSentinel, "utf8");
  const symPluginPath = codexPluginManifestPath(symPluginRepo);
  symlinkSync(symTarget, symPluginPath);
  const symHooksPath = join(symPluginRepo, "hooks.json");
  writeFileSync(symHooksPath, initialHooks, "utf8");

  const resSymPlugin = installCodexPlugin({ root: symPluginRepo, script });
  expect(resSymPlugin.ok).toBe(false);
  expect(resSymPlugin.changed).toBe(false);
  expect(resSymPlugin.code).toBe("SYMLINK_REFUSED");
  expect(lstatSync(symPluginPath).isSymbolicLink()).toBe(true);
  expect(readFileSync(symTarget, "utf8")).toBe(symSentinel);
  expect(readFileSync(symHooksPath, "utf8")).toBe(initialHooks);

  const symDirRepo = join(root, "sym-plugin-dir");
  const outsideDir = join(root, "outside-plugin-dir");
  mkdirSync(symDirRepo, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  symlinkSync(outsideDir, join(symDirRepo, ".codex-plugin"));
  const resSymDir = installCodexPlugin({ root: symDirRepo, script });
  expect(resSymDir.ok).toBe(false);
  expect(resSymDir.changed).toBe(false);
  expect(resSymDir.code).toBe("SYMLINK_REFUSED");
  expect(existsSync(join(outsideDir, "plugin.json"))).toBe(false);
 });
});

describe("Node-targeted ESM bundle & CLI subprocess", () => {
 test("builds with Bun.build --target node and runs all CLI subcommands under node", async () => {
  const bundleDir = temp("bundle");
  const build = await Bun.build({
   entrypoints: [ENTRY],
   outdir: bundleDir,
   target: "node",
   naming: "reflex-hook.js",
  });
  expect(build.success).toBe(true);
  writeFileSync(join(bundleDir, "package.json"), JSON.stringify({ type: "module" }) + "\n");
  const bundle = join(bundleDir, "reflex-hook.js");

  const isoHome = temp("cli-home");
  const isoRepo = temp("cli-repo");
  const env = { ...process.env, REFLEX_HOME: isoHome };
  const runCli = (args: string[], stdin = "") =>
   spawnSync("node", ["--no-experimental-detect-module", bundle, ...args], {
    cwd: isoRepo,
    env,
    input: stdin,
    encoding: "utf8",
   });

  // Help & unknown subcommand.
  expect(runCli(["--help"]).status).toBe(0);
  expect(runCli(["unknown-cmd"]).status).toBe(2);

  // hooks-json & plugin-json.
  const hj = runCli(["hooks-json", bundle]);
  expect(hj.status).toBe(0);
  expect(JSON.parse(hj.stdout).hooks.PreToolUse[0].hooks[0].command).toContain("reflex-hook.js");
  const pj = runCli(["plugin-json"]);
  expect(pj.status).toBe(0);
  expect(JSON.parse(pj.stdout).hooks).toBe("./hooks.json");

  // Untrusted project rule -> SessionStart notice -> trust -> status -> PreToolUse block -> pause -> allow -> resume -> block.
  writeRule("guard.md", 'on: tool\nmatch: cmd "rm -rf"\ndo: block', "Do not rm -rf.", join(isoRepo, ".reflex"));

  const start = runCli(
   ["hook", "SessionStart"],
   JSON.stringify({ session_id: "cli-s1", cwd: isoRepo, hook_event_name: "SessionStart" }),
  );
  expect(start.status).toBe(0);
  expect(JSON.parse(start.stdout).systemMessage).toContain("1 untrusted");

  const tr = runCli(["trust", isoRepo]);
  expect(tr.status).toBe(0);
  expect(tr.stdout).toContain("trusted 1 file(s)");

  const st = runCli(["status", isoRepo]);
  expect(st.status).toBe(0);
  expect(st.stdout).toContain("1 loaded (1 active");

  // Shorthand `<Event>` invocation without `hook` prefix.
  const blk = runCli(
   ["PreToolUse"],
   JSON.stringify({
    session_id: "cli-s1",
    cwd: isoRepo,
    tool_name: "exec_command",
    tool_input: { cmd: "rm -rf build" },
    tool_use_id: "c1",
   }),
  );
  expect(blk.status).toBe(2);
  expect(blk.stdout).toBe("");
  expect(blk.stderr).toContain("Do not rm -rf.");
  expect(blk.stderr).toContain("— reflex project/guard");

  expect(runCli(["pause"]).status).toBe(0);
  const paused = runCli(
   ["hook", "PreToolUse"],
   JSON.stringify({
    session_id: "cli-s1",
    cwd: isoRepo,
    tool_name: "exec_command",
    tool_input: { cmd: "rm -rf build" },
    tool_use_id: "c2",
   }),
  );
  expect(paused.status).toBe(0);
  expect(paused.stdout).toBe("");

  expect(runCli(["resume"]).status).toBe(0);
  const resumed = runCli(
   ["hook", "PreToolUse"],
   JSON.stringify({
    session_id: "cli-s1",
    cwd: isoRepo,
    tool_name: "exec_command",
    tool_input: { cmd: "rm -rf build" },
    tool_use_id: "c3",
   }),
  );
  expect(resumed.status).toBe(2);

  // Malformed stdin never crashes host.
  const bad = runCli(["hook", "PreToolUse"], "{not-json");
  expect(bad.status).toBe(0);
  expect(bad.stdout).toBe("");
  expect(bad.stderr).toBe("");
 });

 test("PreToolUse and PostToolUse handle tool_input.paths (mixed and paths-only) for path_glob: rules and flows", async () => {
  writeRule("glob-src.md", "on: tool\nmatch: path_glob:src/**\ndo: inject", "SRC_GLOB_HIT");
  writeRule(
   "glob-flow.md",
   "flow: 1\nstart: tool tool~^edit$,path_glob:src/**",
   [
    "## facts",
    "tested: yes",
    "built: yes",
    "## step1",
    "when: tested=?",
    "act: tool~^edit$,path_glob:tests/**",
    "ok: path~^tests/ => tested=yes",
    "Edit tests next.",
    "## step2",
    "when: tested=yes, built=?",
    "act: tool~^edit$,path_glob:dist/**",
    "ok: path~^dist/ => built=yes",
    "Update dist next.",
    "## done",
    "when: tested=yes, built=yes",
    "terminal: done",
    "Flow complete.",
   ].join("\n"),
  );

  const preMixed = await invoke(
   "PreToolUse",
   { tool_name: "apply_patch", tool_input: { file_path: "docs/a.md", paths: ["src/app.ts"] }, tool_use_id: "cxp1" },
   "cx-paths-1",
  );
  expect(preMixed.exitCode).toBe(0);
  const mixedCtx = String((preMixed.stdout?.hookSpecificOutput as Record<string, unknown>)?.additionalContext ?? "");
  expect(mixedCtx).toContain("SRC_GLOB_HIT");
  expect(mixedCtx).toContain('Flow glob-flow, step "step1": Edit tests next.');

  const preBlk = await invoke(
   "PreToolUse",
   { tool_name: "apply_patch", tool_input: { file_path: "docs/a.md", paths: ["dist/out.js"] }, tool_use_id: "cxp2" },
   "cx-paths-1",
  );
  expect(preBlk.exitCode).toBe(2);
  expect(preBlk.stderr).toContain('Flow glob-flow is at step "step1", not "step2"');

  const preTest = await invoke(
   "PreToolUse",
   { tool_name: "apply_patch", tool_input: { file_path: "docs/a.md", paths: ["tests/a.test.ts"] }, tool_use_id: "cxp3" },
   "cx-paths-1",
  );
  expect(preTest.exitCode).toBe(0);
  const postTest = await invoke(
   "PostToolUse",
   { tool_name: "apply_patch", tool_input: { file_path: "docs/a.md", paths: ["tests/a.test.ts"] }, tool_response: { type: "update" }, tool_use_id: "cxp3" },
   "cx-paths-1",
  );
  expect(postTest.exitCode).toBe(0);
  expect(String((postTest.stdout?.hookSpecificOutput as Record<string, unknown>)?.additionalContext ?? "")).toContain(
   'Flow glob-flow, step "step2": Update dist next.',
  );

  const preOnly = await invoke(
   "PreToolUse",
   { tool_name: "apply_patch", tool_input: { paths: ["src/only.ts"] }, tool_use_id: "cxp4" },
   "cx-paths-2",
  );
  expect(preOnly.exitCode).toBe(0);
  const onlyCtx = String((preOnly.stdout?.hookSpecificOutput as Record<string, unknown>)?.additionalContext ?? "");
  expect(onlyCtx).toContain("SRC_GLOB_HIT");
  expect(onlyCtx).toContain('Flow glob-flow, step "step1": Edit tests next.');
 });

 test("in-process main import does not auto-run, preserves named exports, and handles --help & direct unbundled run", async () => {
  expect(typeof codexMain).toBe("function");
  expect(indexCodexHooksJson).toBe(codexHooksJson);
  expect(indexCodexPluginManifest).toBe(codexPluginManifest);
  expect(indexInstalledCodexScript).toBe(installedCodexScript);
  const code = await codexMain(["--help"]);
  expect(code).toBe(0);

  const direct = spawnSync(process.execPath, [ENTRY, "plugin-json"], { encoding: "utf8" });
  expect(direct.status).toBe(0);
  expect(JSON.parse(direct.stdout)).toEqual(codexPluginManifest());
 });

 test("real-HOME isolation: codexHome, codexHooksPath, and install/uninstall honor env.HOME and never leak to fallback sentinel", () => {
  const fallbackHome = temp("fallback-home");
  const fallbackCodexDir = join(resolve(fallbackHome), ".codex");
  const fallbackCodexHooks = join(fallbackCodexDir, "hooks.json");
  mkdirSync(fallbackCodexDir, { recursive: true });
  const sentinelContent = '{"hooks":{"Stop":[]}}\n';
  writeFileSync(fallbackCodexHooks, sentinelContent, "utf8");

  const fakeHome = temp("fake-home");
  const expectedDir = join(resolve(fakeHome), ".codex");
  const expectedHooks = join(expectedDir, "hooks.json");
  const expectedScript = join(resolve(fakeHome), ".reflex", "runtime", "reflex-hook.js");
  expect(expectedDir).not.toBe(fallbackCodexDir);

  const isoEnv: NodeJS.ProcessEnv = { HOME: fakeHome, USERPROFILE: fakeHome };
  expect(codexHome(isoEnv)).toBe(expectedDir);
  expect(codexHome({ CODEX_HOME: "   ", ...isoEnv })).toBe(expectedDir);
  expect(codexHooksPath(undefined, isoEnv)).toBe(expectedHooks);

  const expectedScriptJson = JSON.stringify(expectedScript).slice(1, -1);
  const ins = installCodexHooks({ env: isoEnv });
  expect(ins.ok).toBe(true);
  expect(ins.changed).toBe(true);
  expect(ins.path).toBe(expectedHooks);
  expect(existsSync(expectedHooks)).toBe(true);
  expect(readFileSync(expectedHooks, "utf8")).toContain(expectedScriptJson);

  const unins = uninstallCodexHooks({ env: isoEnv });
  expect(unins.ok).toBe(true);
  expect(unins.changed).toBe(true);
  expect(unins.path).toBe(expectedHooks);

  // Mutated process.env.HOME without CODEX_HOME / REFLEX_HOME must resolve inside procFakeHome, never fallbackHome
  const procFakeHome = temp("proc-fake-home");
  const procExpectedDir = join(resolve(procFakeHome), ".codex");
  const procExpectedHooks = join(procExpectedDir, "hooks.json");
  const prev = {
   HOME: process.env.HOME,
   USERPROFILE: process.env.USERPROFILE,
   CODEX_HOME: process.env.CODEX_HOME,
   REFLEX_HOME: process.env.REFLEX_HOME,
  };
  try {
   process.env.HOME = fallbackHome;
   process.env.USERPROFILE = fallbackHome;
   delete process.env.CODEX_HOME;
   delete process.env.REFLEX_HOME;

   // Explicit opts.env still isolates away from ambient fallbackHome
   const scopedDry = installCodexHooks({ env: isoEnv, dryRun: true });
   expect(scopedDry.ok).toBe(true);
   expect(scopedDry.path).toBe(expectedHooks);

   process.env.HOME = procFakeHome;
   process.env.USERPROFILE = procFakeHome;

   expect(codexHome()).toBe(procExpectedDir);
   expect(codexHooksPath()).toBe(procExpectedHooks);

   const dry = installCodexHooks({ dryRun: true });
   expect(dry.ok).toBe(true);
   expect(dry.path).toBe(procExpectedHooks);
   expect(dry.path.startsWith(resolve(procFakeHome))).toBe(true);
   expect(dry.diff).toContain(
    JSON.stringify(join(resolve(procFakeHome), ".reflex", "runtime", "reflex-hook.js")).slice(1, -1),
   );
  } finally {
   for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
   }
  }

  expect(readFileSync(fallbackCodexHooks, "utf8")).toBe(sentinelContent);
 });

 test("scripts/smoke-codex.mjs parses cleanly and rejects unknown --only scenario", () => {
  const smokePath = join(REPO, "scripts", "smoke-codex.mjs");
  const syntax = spawnSync("node", ["--check", smokePath], { encoding: "utf8" });
  expect(syntax.status).toBe(0);
  const unknown = spawnSync("node", [smokePath, "--only", "S99"], { encoding: "utf8" });
  expect(unknown.status).toBe(1);
  expect(unknown.stderr).toContain("unknown scenario S99");
 });
});

describe("sentinel isolation", () => {
 test("no test touched sentinel REFLEX_HOME or ~/.reflex or ~/.codex", () => {
  expect([sentinelReflex, sentinelCodex, join(sentinelUser, ".reflex"), join(sentinelUser, ".codex")].filter((p) => existsSync(p))).toEqual([]);
 });
});
