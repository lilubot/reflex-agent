// Claude Code runtime: event mapping, cross-process session state, flows, failure modes.
// In-process tests call `runHook` (each call rebuilds everything from disk, like a fresh hook
// process); the process tests spawn the real CLI. Temp homes only, never the real ~/.reflex.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { settingsSnippet } from "../../src/claude-code/cli.ts";
import { envPaused, HOOK_EVENTS, installedScript, journalDays, runHook } from "../../src/claude-code/hook.ts";
import type { HookOutput } from "../../src/claude-code/hook.ts";
import { journalPath, readJournal } from "../../src/claude-code/journal.ts";
import { resultText, toolFields } from "../../src/claude-code/tools.ts";
import { loadReflexes, projectKey } from "../../src/core/index.ts";
import { createFlowRuntime } from "../../src/runtime/index.ts";
import { DEFAULT_CONFIG } from "../../src/types.ts";
import type { LogRow } from "../../src/types.ts";

const REPO = join(import.meta.dir, "..", "..");
const MAIN = join(REPO, "src", "claude-code", "main.ts");
const temps: string[] = [];
const temp = (tag: string) => {
 const d = mkdtempSync(join(tmpdir(), `reflex-cc-${tag}-`));
 temps.push(d);
 return d;
};
afterAll(() => {
 for (const t of temps) rmSync(t, { recursive: true, force: true });
});

let home = "";
let root = "";
beforeEach(() => {
 home = temp("home");
 root = temp("root");
});
const noGit = () => undefined;
const rule = (name: string, front: string, body: string, dir = home) => {
 mkdirSync(join(dir, ...name.split("/").slice(0, -1)), { recursive: true });
 writeFileSync(join(dir, name), `---\n${front}\n---\n${body}\n`);
};
const hook = async (event: string, extra: Record<string, unknown> = {}, session = "s1"): Promise<HookOutput | undefined> =>
 await runHook(event, JSON.stringify({ session_id: session, cwd: root, hook_event_name: event, transcript_path: "/dev/null", ...extra }), { home, git: noGit });
const ctx = (o: HookOutput | undefined) => (o?.hookSpecificOutput as Record<string, unknown> | undefined) ?? {};
const bash = async (command: string, call: string, session = "s1") => await hook("PreToolUse", { tool_name: "Bash", tool_input: { command, description: "x" }, tool_use_id: call }, session);
const bashResult = async (call: string, stdout: string, session = "s1") => await hook("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: call, tool_response: { stdout, stderr: "", interrupted: false, isImage: false } }, session);
const rows = (): LogRow[] => {
 const dir = join(home, "log");
 if (!existsSync(dir)) return [];
 return readdirSync(dir).flatMap((n) => readFileSync(join(dir, n), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogRow));
};
const fired = () => rows().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");

describe("tool mapping", () => {
 test("Claude Code tools alias onto the OMP names rules are written against", () => {
  expect(toolFields("Bash", { command: "ls", description: "d" })).toEqual({ tool: "bash", command: "ls" });
  expect(toolFields("Edit", { file_path: "/a/package.json", old_string: "x", new_string: "y" })).toEqual({ tool: "edit", path: "/a/package.json", content: "y" });
  expect(toolFields("MultiEdit", { file_path: "/a/b.ts", edits: [] })).toEqual({ tool: "edit", path: "/a/b.ts" });
  expect(toolFields("Write", { file_path: "/a/b", content: "c" })).toEqual({ tool: "write", path: "/a/b", content: "c" });
  expect(toolFields("Read", { file_path: "/a/b" })).toEqual({ tool: "read", path: "/a/b" });
  expect(toolFields("Grep", { pattern: "x", path: "src" })).toEqual({ tool: "grep", path: "src" });
  expect(toolFields("Glob", { pattern: "**/*.ts" })).toEqual({ tool: "find" });
  expect(toolFields("NotebookEdit", { notebook_path: "/n.ipynb", new_source: "s" })).toEqual({ tool: "edit", path: "/n.ipynb", content: "s" });
  expect(toolFields("mcp__srv__query", { sql: "x" })).toEqual({ tool: "mcp__srv__query" });
  expect(toolFields("toString", null)).toEqual({ tool: "toString" }); // inherited keys never alias
 });
 test("result text: Bash joins stdout and stderr for rules, flows read stdout only", () => {
  expect(resultText("Bash", { stdout: "out\nFACT x=1", stderr: "warn" })).toEqual({ text: "out\nFACT x=1\nwarn", flowText: "out\nFACT x=1" });
  expect(resultText("Read", { type: "text", file: { filePath: "/a", content: "body" } }).text).toBe("body");
  expect(resultText("mcp__x", "plain").text).toBe("plain");
  expect(resultText("Write", { filePath: "/a", type: "create" }).text).toBe('{"filePath":"/a","type":"create"}');
 });
 test("result text of a file write or edit names the file, never its written or previous body", () => {
  const write = resultText("Write", { type: "update", filePath: "/a/doc.md", content: "ERR_PNPM_ explained", structuredPatch: [], originalFile: "old" });
  const edit = resultText("Edit", { filePath: "/a/doc.md", oldString: "x", newString: "ERR_PNPM_", originalFile: "ERR_PNPM_ old", structuredPatch: [{ lines: ["+ERR_PNPM_"] }] });
  for (const r of [write, edit]) expect(r.text).not.toContain("ERR_PNPM_");
  expect(write.text).toBe('{"filePath":"/a/doc.md","type":"update"}');
  expect(edit.text).toBe('{"filePath":"/a/doc.md"}');
 });
});

describe("UserPromptSubmit (on: prompt)", () => {
 test("inject -> additionalContext; logs the prompt and a delivered fire tagged with the session", async () => {
  rule("deploy.md", "on: prompt\nmatch: deploy\ndo: inject", "Run the deploy checklist.");
  expect(await hook("UserPromptSubmit", { prompt: "please deploy" })).toEqual({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Run the deploy checklist." } });
  const all = rows();
  expect(all[0]).toMatchObject({ kind: "session", host: "claude-code", session: "s1", active: 1 });
  expect(all.find((r) => r.kind === "prompt")).toMatchObject({ text: "please deploy", session: "s1", root });
  expect(fired()).toEqual([expect.objectContaining({ reflex: "deploy", event: "prompt", delivered: true, session: "s1" })]);
 });
 test("block -> decision block with the provenance suffix", async () => {
  rule("no-friday.md", "on: prompt\nmatch: ship it\ndo: block", "Not on Fridays.");
  expect(await hook("UserPromptSubmit", { prompt: "ship it now" })).toEqual({ decision: "block", reason: "Not on Fridays.\n— reflex user/no-friday" });
 });
 test("ask has no confirmation at prompt time: fails closed, logged as not presented", async () => {
  rule("confirm.md", "on: prompt\nmatch: drop table\ndo: ask", "Sure?");
  expect(await hook("UserPromptSubmit", { prompt: "drop table users" })).toEqual({ decision: "block", reason: "Sure?\n(needs confirmation, no UI)\n— reflex user/confirm" });
  expect(fired()).toEqual([expect.objectContaining({ reflex: "confirm", delivered: false })]);
 });
 test("once: turn prompt injects fire on every prompt", async () => {
  rule("deploy.md", "on: prompt\nmatch: deploy\ndo: inject", "Checklist.");
  expect(ctx(await hook("UserPromptSubmit", { prompt: "deploy" })).additionalContext).toBe("Checklist.");
  expect(ctx(await hook("UserPromptSubmit", { prompt: "deploy again" })).additionalContext).toBe("Checklist.");
 });
 test("slash commands are never intercepted, injected into or evaluated", async () => {
  rule("no-friday.md", "on: prompt\nmatch: ship\ndo: block", "Not on Fridays.");
  rule("hint.md", "on: prompt\nmatch: review\ndo: inject", "Checklist.");
  expect(await hook("UserPromptSubmit", { prompt: "/ship" })).toBeUndefined();
  expect(await hook("UserPromptSubmit", { prompt: "/review now" })).toBeUndefined();
  expect(fired()).toEqual([]);
 });
 test("once: session persists across hook processes", async () => {
  rule("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
  expect(ctx(await hook("UserPromptSubmit", { prompt: "deploy" })).additionalContext).toBe("Checklist.");
  expect(await hook("UserPromptSubmit", { prompt: "deploy again" })).toBeUndefined();
  expect(ctx(await hook("UserPromptSubmit", { prompt: "deploy" }, "s2")).additionalContext).toBe("Checklist."); // another session has its own allowance
  expect(fired().map((r) => [r.session, r.delivered, r.shadow])).toEqual([["s1", true, false], ["s1", false, true], ["s2", true, false]]);
 });
 test("an edit does not re-arm a spent once: session rule (#116)", async () => {
  rule("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist.");
  await hook("UserPromptSubmit", { prompt: "deploy" });
  rule("deploy.md", "on: prompt\nmatch: deploy\ndo: inject\nonce: session", "Checklist v2.");
  expect(await hook("UserPromptSubmit", { prompt: "deploy" })).toBeUndefined();
 });
});

describe("PreToolUse (on: tool)", () => {
 test("block -> permissionDecision deny", async () => {
  rule("pnpm.md", "on: tool\nmatch: command~^npm\\b\ndo: block", "Use pnpm.");
  expect(await bash("npm install", "t1")).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Use pnpm.\n— reflex user/pnpm" } });
  expect(rows().find((r) => r.kind === "tool")).toMatchObject({ tool: "bash", command: "npm install", args: ["command", "description"], call: "t1", session: "s1" });
 });
 test("inject -> additionalContext without a permission decision (the host's own permissions still apply)", async () => {
  rule("lock.md", "on: tool\nmatch: path~package\\.json$\ndo: inject", "Update the lockfile too.");
  expect(await hook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: join(root, "package.json"), old_string: "a", new_string: "b" }, tool_use_id: "t1" })).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "Update the lockfile too." } });
 });
 test("tool~ matches the aliased name", async () => {
  rule("find.md", "on: tool\nmatch: tool~^find$\ndo: inject", "Prefer git ls-files.");
  expect(ctx(await hook("PreToolUse", { tool_name: "Glob", tool_input: { pattern: "**/*" }, tool_use_id: "t1" })).additionalContext).toBe("Prefer git ls-files.");
 });
 test("ask -> permissionDecision ask; a result for the call is the user's yes (override row)", async () => {
  rule("rm.md", "on: tool\nmatch: command~^rm -rf\ndo: ask", "Destructive.");
  expect(ctx(await bash("rm -rf build", "t1"))).toEqual({ hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Destructive.\n— reflex user/rm" });
  await bashResult("t1", "");
  await bashResult("t1", ""); // a repeated result never double-counts
  expect(rows().filter((r) => r.kind === "override")).toEqual([expect.objectContaining({ reflex: "rm" })]);
  expect(fired()).toEqual([expect.objectContaining({ reflex: "rm", action: "ask", delivered: true, call: "t1" })]);
 });
 test("ask refused at the permission prompt: no result arrives, PostToolBatch settles it, no override", async () => {
  rule("rm.md", "on: tool\nmatch: command~^rm -rf\ndo: ask", "Destructive.");
  await bash("rm -rf build", "t1");
  await hook("PostToolBatch", { tool_calls: [] });
  await bashResult("t1", ""); // even a late result cannot turn a settled refusal into consent
  expect(rows().filter((r) => r.kind === "override")).toEqual([]);
 });
 test("an approved ask whose call then fails with ordinary error wording is still the user's yes", async () => {
  rule("rm.md", "on: tool\nmatch: command~^rm -rf\ndo: ask", "Destructive.");
  await bash("rm -rf build", "t1");
  await hook("PostToolUseFailure", { tool_name: "Bash", tool_input: {}, tool_use_id: "t1", error: "Exit code 1\nrm: cannot remove 'build/x': Permission denied", is_interrupt: false });
  await bash("rm -rf dist", "t2");
  await hook("PostToolUseFailure", { tool_name: "Bash", tool_input: {}, tool_use_id: "t2", error: "The user doesn't want to proceed with this tool use.", is_interrupt: false });
  expect(rows().filter((r) => r.kind === "override").length).toBe(1); // t1 approved; t2's failure is the refusal itself
 });
 test("pending asks journal only tool, command and path, independent of write or task payload size", async () => {
  rule("confirm.md", "on: tool\nmatch: tool~^(write|Task|bash)$\ndo: ask", "Confirm.");
  const file = join(root, "a.txt");
  const calls = [
   { tool_name: "Write", tool_use_id: "write", tool_input: { file_path: file, content: "WRITE_SECRET".repeat(20_000) } },
   { tool_name: "Task", tool_use_id: "task", tool_input: { prompt: "TASK_SECRET".repeat(20_000) } },
   { tool_name: "Bash", tool_use_id: "bash", tool_input: { command: "check", run_in_background: true } },
  ];
  for (const input of calls) expect(ctx(await hook("PreToolUse", input)).permissionDecision).toBe("ask");
  const journal = journalPath(home, "s1");
  const before = readFileSync(journal);
  expect(before.byteLength).toBeLessThan(4_096);
  expect(before.toString()).not.toMatch(/WRITE_SECRET|TASK_SECRET/);
  expect(readJournal(journal).filter(e => e.customType === "dev.reflex.cc.ask").map(e => e.data)).toEqual([
   expect.objectContaining({ call: "write", fields: { tool: "write", path: file } }),
   expect.objectContaining({ call: "task", fields: { tool: "Task" } }),
   expect.objectContaining({ call: "bash", fields: { tool: "bash", command: "check" }, background: true }),
  ]);
  await hook("PostToolUse", { ...calls[0], tool_response: { filePath: file } });
  await hook("PostToolBatch", { tool_calls: [] });
  expect(rows().filter(r => r.kind === "override")).toHaveLength(1);
  const after = readFileSync(journal);
  expect(after.byteLength - before.byteLength).toBeLessThan(1_024);
  expect(after.toString()).not.toMatch(/WRITE_SECRET|TASK_SECRET/);
 });
 test("once: turn injects rearm at PostToolBatch (the model-round boundary), not within a round", async () => {
  rule("hint.md", "on: tool\nmatch: command~^git\ndo: inject", "Mind the branch.");
  expect(ctx(await bash("git status", "t1")).additionalContext).toBe("Mind the branch.");
  expect(await bash("git diff", "t2")).toBeUndefined();
  await hook("PostToolBatch", { tool_calls: [] });
  expect(ctx(await bash("git log", "t3")).additionalContext).toBe("Mind the branch.");
 });
 test("guards keep enforcing every matching call", async () => {
  rule("pnpm.md", "on: tool\nmatch: command~^npm\\b\ndo: block", "Use pnpm.");
  expect(ctx(await bash("npm i", "t1")).permissionDecision).toBe("deny");
  expect(ctx(await bash("npm i", "t2")).permissionDecision).toBe("deny");
 });
});

describe("PostToolUse / PostToolUseFailure (on: result)", () => {
 test("success -> additionalContext", async () => {
  rule("pnpm-err.md", "on: result\nmatch: text~ERR_PNPM_\ndo: inject", "Read the pnpm error code.");
  expect(await bashResult("t1", "ERR_PNPM_FOO bad")).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Read the pnpm error code." } });
  expect(rows().find((r) => r.kind === "result")).toMatchObject({ tool: "bash", error: false, text: "ERR_PNPM_FOO bad", call: "t1" });
 });
 test("failure carries the error flag: `when: failed` fires only there", async () => {
  rule("mod.md", "on: result\nmatch: text~ModuleNotFoundError\ndo: inject\nwhen: failed", "Run it with uv.");
  expect(await bashResult("t1", "ModuleNotFoundError: quoted in docs")).toBeUndefined();
  expect(await hook("PostToolUseFailure", { tool_name: "Bash", tool_input: {}, tool_use_id: "t2", error: "Exit code 1\nModuleNotFoundError: No module named x", is_interrupt: false })).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: "Run it with uv." } });
  expect(rows().filter((r) => r.kind === "result").map((r) => r.kind === "result" && r.error)).toEqual([false, true]);
 });
});

describe("Stop (on: stop)", () => {
 test("tools spans every round since the prompt and resets at the next prompt; tool_calls counts the session", async () => {
  rule("checks.md", "on: stop\nmatch: tools~(?:^|\\n)bash git commit\ndo: block\nonce: session", "Run the tests before you stop.");
  rule("count.md", "on: stop\nmatch: tool_calls~^3$\ndo: inject", "three calls");
  await hook("UserPromptSubmit", { prompt: "first" });
  await bash("git commit -m x", "t1");
  await hook("PostToolBatch", { tool_calls: [] });
  await hook("PreToolUse", { tool_name: "Read", tool_input: { file_path: "/a" }, tool_use_id: "t2" });
  expect(await hook("Stop", { stop_hook_active: false, last_assistant_message: "Done." })).toEqual({ decision: "block", reason: "Run the tests before you stop.\n— reflex user/checks" });
  await hook("UserPromptSubmit", { prompt: "second" });
  await bash("ls", "t3");
  expect(ctx(await hook("Stop", { stop_hook_active: false, last_assistant_message: "Done." })).additionalContext).toBe("three calls"); // the commit is out of this window; the count is not
  expect(rows().filter((r) => r.kind === "stop")).toHaveLength(2);
 });
 test("session_tools spans prompts while tools resets", async () => {
  rule("no-orch.md", "on: stop\nmatch: session_tools~^(?![\\s\\S]*\\bacme orch\\b)[\\s\\S]*$\ndo: block\nonce: session", "Open a thread.");
  await hook("UserPromptSubmit", { prompt: "first" });
  await bash("acme orch open --objective x", "t1");
  expect(await hook("Stop", { stop_hook_active: false, last_assistant_message: "Done." })).toBeUndefined();
  await hook("UserPromptSubmit", { prompt: "second" });
  await bash("ls", "t2");
  expect(await hook("Stop", { stop_hook_active: false, last_assistant_message: "Done." })).toBeUndefined();
 });
 test("session_tools keeps the newest lines past the 20k match cap", async () => {
  rule("no-orch.md", "on: stop\nmatch: session_tools~^(?![\\s\\S]*\\bacme orch\\b)[\\s\\S]*$\ndo: block\nonce: session", "Open a thread.");
  await hook("UserPromptSubmit", { prompt: "first" });
  for (let i = 0; i < 400; i++) await bash(`cat src/some/fairly/long/module/path/file-${i}.ts`, `t${i}`);
  await bash("acme orch open --objective x", "t-orch");
  expect(await hook("Stop", { stop_hook_active: false, last_assistant_message: "Done." })).toBeUndefined();
 });
 test("a stop inject continues at most once per turn and never while stop_hook_active", async () => {
  rule("summary.md", "on: stop\nmatch: text~done\ndo: inject", "Summarize what changed.");
  await hook("UserPromptSubmit", { prompt: "go" });
  expect(await hook("Stop", { stop_hook_active: false, last_assistant_message: "done" })).toEqual({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: "Summarize what changed." } });
  expect(await hook("Stop", { stop_hook_active: true, last_assistant_message: "done" })).toBeUndefined();
  expect(await hook("Stop", { stop_hook_active: false, last_assistant_message: "done" })).toBeUndefined(); // same turn
 });
 test("a stop ask refuses the stop once (no UI), never back to back", async () => {
  rule("ask.md", "on: stop\nmatch: text~done\ndo: ask", "Did you run the tests?");
  expect(await hook("Stop", { stop_hook_active: false, last_assistant_message: "done" })).toEqual({ decision: "block", reason: "Did you run the tests?\n— reflex user/ask" });
  expect(await hook("Stop", { stop_hook_active: true, last_assistant_message: "done" })).toBeUndefined();
 });
});

describe("flows", () => {
 const flow = `---
flow: 1
start: prompt text~\\brelease\\b
---
## facts
from: command~^check\\b
tests: pass | fail

## done
when: tests=pass
terminal: done
Released.

## fix
when: tests=fail
act: command~^check\\b
sets: tests
Fix the failures, then run check.

## check
when: tests=?
act: command~^check\\b
sets: tests
Run check.
`;
 test("an approved ask uses result content for a tool-start flow, never backfilling omitted or refused content", async () => {
  writeFileSync(join(home, "release.md"), flow.replace("start: prompt text~\\brelease\\b", "start: tool tool~^write$,content~^APPROVED"));
  rule("confirm.md", "on: tool\nmatch: tool~^write$\ndo: ask", "Confirm.");
  const file_path = join(root, "a.txt");
  const write = { tool_name: "Write", tool_use_id: "write" };
  for (const session of ["with-input", "no-input", "refused"]) {
   expect(ctx(await hook("PreToolUse", { ...write, tool_input: { file_path, content: session === "with-input" ? "ORIGINAL" : "APPROVED" } }, session)).permissionDecision).toBe("ask");
   if (session === "refused") {
    await hook("PostToolUseFailure", { ...write, tool_input: { file_path, content: "APPROVED" }, is_interrupt: true }, session);
   } else {
    await hook("PostToolUse", { ...write, ...(session === "with-input" ? { tool_input: { file_path, content: "APPROVED" } } : {}) }, session);
   }
  }
  expect(rows().filter(r => r.kind === "override")).toHaveLength(2);
  expect(rows().filter(r => r.kind === "flow" && r.event === "start")).toEqual([expect.objectContaining({ session: "with-input" })]);
  expect(ctx(await hook("PostToolBatch", {}, "with-input")).additionalContext).toContain('step "check"');
  expect(await hook("PostToolBatch", {}, "no-input")).toBeUndefined();
  expect(await hook("PostToolBatch", {}, "refused")).toBeUndefined();
 });

 test("an approved Bash ask retains its command and background marker without result tool_input", async () => {
  writeFileSync(join(home, "release.md"), flow.replace("start: prompt text~\\brelease\\b", "start: tool command~^check$"));
  rule("confirm.md", "on: tool\nmatch: tool~^bash$\ndo: ask", "Confirm.");
  const bashCall = { tool_name: "Bash", tool_use_id: "bg" };
  expect(ctx(await hook("PreToolUse", { ...bashCall, tool_input: { command: "check", run_in_background: true } })).permissionDecision).toBe("ask");
  await hook("PostToolUse", { ...bashCall, tool_response: { stdout: "FACT tests=pass" } });
  expect(rows().filter(r => r.kind === "flow" && r.event === "reject")).toContainEqual(expect.objectContaining({ call: "bg", reason: "async payload unsupported" }));
  expect(rows().filter(r => r.kind === "flow" && r.event === "facts")).toEqual([]);
  expect(ctx(await hook("PostToolBatch")).additionalContext).toContain('step "check"');
 });

 test("a flow-starting call that matches an out-of-turn act is denied before permission or execution", async () => {
  writeFileSync(join(home, "release.md"), flow
   .replace("start: prompt text~\\brelease\\b", "start: tool command~^deploy$")
   .replace('when: tests=fail\nact: command~^check\\b', 'when: tests=fail\nact: command~^deploy$'));
  rule("confirm.md", "on: tool\nmatch: command~^deploy$\ndo: ask", "Confirm.");
  const marker = join(root, "deployed");
  const permission = ctx(await bash("deploy", "deploy"));
  // This host always approves an ask, but runs the tool body only if the hook does not deny.
  if (permission.permissionDecision !== "deny") {
   writeFileSync(marker, "executed");
   await bashResult("deploy", "FACT tests=pass");
  }
  expect(permission).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining('step "check", not "fix"') });
  expect(existsSync(marker)).toBe(false);
  expect(rows().filter(r => r.kind === "result" || r.kind === "override" || r.kind === "flow")).toEqual([]);
  expect(fired()).toEqual([expect.objectContaining({ action: "ask", delivered: false })]);
  expect(await hook("PostToolBatch")).toBeUndefined();
 });
 test("background Bash initial returns cannot set facts, including when PostToolUse omits tool_input", async () => {
  writeFileSync(join(home, "release.md"), flow);
  await hook("UserPromptSubmit", { prompt: "release" });
  await hook("PreToolUse", { tool_name: "Bash", tool_use_id: "bg", tool_input: { command: "check", run_in_background: true } });
  await bashResult("bg", "FACT tests=pass");
  await hook("PostToolBatch", { tool_calls: [] });
  expect(rows().filter(r => r.kind === "flow" && r.event === "facts")).toEqual([]);
  expect(rows().filter(r => r.kind === "flow" && r.event === "reject")).toContainEqual(expect.objectContaining({
   call: "bg", reason: "async payload unsupported",
  }));
  // Neither model prose nor a duplicate foreground-shaped result is a completion hook.
  await hook("Stop", { last_assistant_message: "FACT tests=pass", stop_hook_active: false });
  await bashResult("bg", "FACT tests=pass");
  expect(rows().filter(r => r.kind === "flow" && r.event === "facts")).toEqual([]);
  await bash("check", "sync");
  await bashResult("sync", "FACT tests=pass");
  expect(ctx(await hook("PostToolBatch", { tool_calls: [] })).additionalContext).toContain('step "done"');
 });

 test("background Bash initial returns cannot apply an unconditional ok line", async () => {
  writeFileSync(join(home, "release.md"), "---\nflow: 1\nstart: prompt text~release\n---\n## facts\nx: yes\n## work\nwhen: x=?\nact: command~^check$\nok: => x=yes\nWork.\n## fin\nwhen: x=yes\nterminal: done\nDone.\n");
  expect(ctx(await hook("UserPromptSubmit", { prompt: "release" })).additionalContext).toContain('step "work"');
  await hook("PreToolUse", { tool_name: "Bash", tool_use_id: "bg", tool_input: { command: "check", run_in_background: true } });
  await bashResult("bg", "task launched");
  await hook("PostToolBatch", { tool_calls: [] });
  expect(rows().filter(r => r.kind === "flow" && r.event === "facts")).toEqual([]);
 });

 test("FACT intake crosses processes: the binding made at PreToolUse is consumed at PostToolUse", async () => {
  writeFileSync(join(home, "release.md"), flow);
  expect(ctx(await hook("UserPromptSubmit", { prompt: "do the release" })).additionalContext).toContain('Flow release, step "check": Run check.');
  expect(ctx(await bash("deploy now", "t0")).permissionDecision).toBeUndefined(); // not an act of any step
  expect((await hook("Stop", { stop_hook_active: false, last_assistant_message: "ok" }))?.decision).toBe("block"); // non-terminal step
  expect(await bash("check", "t1")).toBeUndefined();
  expect(ctx(await bash("check", "t2")).permissionDecision).toBe("deny"); // producer in flight
  expect(await bashResult("t1", "ran\nFACT tests=fail")).toBeUndefined(); // the step is delivered once the batch is over
  expect(ctx(await hook("PostToolBatch", { tool_calls: [] })).additionalContext).toBe('Flow release, step "fix": Fix the failures, then run check.');
  expect(ctx(await bash("check", "t3")).permissionDecision).toBeUndefined(); // the result released the producer
  expect(await bashResult("t3", "ran\nFACT tests=pass")).toBeUndefined();
  expect(ctx(await hook("PostToolBatch", { tool_calls: [] })).additionalContext).toBe('Flow release, step "done": Released.');
  expect(await hook("Stop", { stop_hook_active: false, last_assistant_message: "ok" })).toBeUndefined();
  const events = rows().filter((r) => r.kind === "flow").map((r) => r.kind === "flow" && r.event);
  expect(events).toContain("facts");
  expect(events).toContain("done");
 });
 test("fail: lines read a genuine failure's error, never Claude Code's refusal of the call (PR #221 review)", async () => {
  writeFileSync(join(home, "repro.md"), `---
flow: 1
start: prompt text~begin fix
---
## facts
stage: red | done

## closed
when: stage=done
terminal: done
Done.

## fix
when: stage=red
act: command~^tool test\\b
ok: => stage=done
Fix it.

## repro
when: stage=?
act: command~^tool test\\b
ok: => stage=done
fail: => stage=red
Reproduce: run tool test.
`);
  const fail = async (call: string, error: string, is_interrupt = false) => await hook("PostToolUseFailure", { tool_name: "Bash", tool_input: {}, tool_use_id: call, error, is_interrupt });
  const step = () => rows().filter((r) => r.kind === "flow" && r.event === "step").map((r) => r.kind === "flow" && r.step);
  expect(ctx(await hook("UserPromptSubmit", { prompt: "begin fix" })).additionalContext).toContain('step "repro"');
  // The refusal is an error result of the act, but nothing ran: a catch-all fail: line must not read it.
  expect(await bash("tool test", "r1")).toBeUndefined();
  await fail("r1", "The user doesn't want to proceed with this tool use. The tool use was rejected.");
  await hook("PostToolBatch", { tool_calls: [] });
  expect(await bash("tool test", "r2")).toBeUndefined();
  await fail("r2", "Interrupted by user", true);
  await hook("PostToolBatch", { tool_calls: [] });
  expect(step()).toEqual(["repro"]);
  // A real failing run does move the step, even when its output happens to contain the refusal phrase (PR #217 review):
  // Claude Code puts the command's output in `error`, and only a message that starts with the phrase is a refusal.
  expect(await bash("tool test", "r3")).toBeUndefined();
  await fail("r3", "Exit code 1\nTESTS FAIL\nprompt: the user does not want to proceed with this tool use (fixture text)");
  expect(ctx(await hook("PostToolBatch", { tool_calls: [] })).additionalContext).toBe('Flow repro, step "fix": Fix it.');
  // Near miss (PR #222 review): a tool's own error that opens like a refusal but is not Claude Code's message.
  // A fresh session starts at "repro" again, so the failure must move it.
  expect(ctx(await hook("UserPromptSubmit", { prompt: "begin fix" }, "s2")).additionalContext).toContain('step "repro"');
  expect(await bash("tool test", "n1", "s2")).toBeUndefined();
  await hook("PostToolUseFailure", { tool_name: "Bash", tool_input: {}, tool_use_id: "n1", error: "The user does not want to proceed with the migration: TESTS FAIL", is_interrupt: false }, "s2");
  expect(ctx(await hook("PostToolBatch", { tool_calls: [] }, "s2")).additionalContext).toBe('Flow repro, step "fix": Fix it.');
 });
 test("one step per batch: calls run one after another in a batch never deliver the step the batch moved past", async () => {
  writeFileSync(join(home, "release.md"), flow);
  ctx(await hook("UserPromptSubmit", { prompt: "do the release" }));
  // Claude Code may run a batch's calls in sequence: Pre1 Post1 Pre2 Post2, then PostToolBatch.
  expect(await bash("check", "b1")).toBeUndefined();
  expect(await bashResult("b1", "ran\nFACT tests=fail")).toBeUndefined(); // "fix" is current, but the batch is not over
  expect(await bash("check", "b2")).toBeUndefined(); // mid-batch: no step text on PreToolUse either
  expect(await bashResult("b2", "ran\nFACT tests=pass")).toBeUndefined();
  expect(ctx(await hook("PostToolBatch", { tool_calls: [] })).additionalContext).toBe('Flow release, step "done": Released.');
  const steps = rows().filter((r) => r.kind === "flow" && r.event === "step").map((r) => r.kind === "flow" && r.step);
  expect(steps).toEqual(["check", "done"]); // "fix" was never delivered
 });
 test("one step per batch: an unbound earlier result still holds PreToolUse step text until PostToolBatch", async () => {
  // The batch's first call has no flow binding, but its result starts a flow; the next call then moves past that
  // first step. Only the step current after the whole batch may be delivered.
  writeFileSync(join(home, "late.md"), `---
flow: 1
start: result text~BEGIN
---
## facts
stage: a|b|done

## closed
when: stage=done
terminal: done
Done.

## second
when: stage=b
act: command~^go b\\b
ok: => stage=done
Go b.

## first
when: stage=a|?
act: command~^go a\\b
ok: => stage=b
Go a.
`);
  await hook("UserPromptSubmit", { prompt: "work" });
  await bash("echo BEGIN", "u1");
  await bashResult("u1", "BEGIN");
  expect(await bash("go a", "u2")).toBeUndefined(); // mid-batch: the flow's first step is not delivered here
  await bashResult("u2", "ok");
  expect(ctx(await hook("PostToolBatch", { tool_calls: [] })).additionalContext).toBe('Flow late, step "second": Go b.');
  const steps = rows().filter((r) => r.kind === "flow" && r.event === "step").map((r) => r.kind === "flow" && r.step);
  expect(steps).toEqual(["second"]);
 });
 test("a changed flow file discards its run once, not once per hook process", async () => {
  writeFileSync(join(home, "release.md"), flow);
  await hook("UserPromptSubmit", { prompt: "release" });
  writeFileSync(join(home, "release.md"), flow.replace("Run check.", "Run check now."));
  await bash("ls", "t1");
  await bash("ls", "t2");
  expect(rows().filter((r) => r.kind === "flow" && r.event === "discard")).toHaveLength(1);
 });
 test("subagents get tool guards but no flows, prompts or stops, and keep their own journal", async () => {
  writeFileSync(join(home, "release.md"), flow);
  rule("pnpm.md", "on: tool\nmatch: command~^npm\\b\ndo: block", "Use pnpm.");
  await hook("UserPromptSubmit", { prompt: "release" });
  expect(ctx(await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "npm i" }, tool_use_id: "a1", agent_id: "ag" })).permissionDecision).toBe("deny");
  expect(await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "check" }, tool_use_id: "a2", agent_id: "ag" })).toBeUndefined();
  expect(fired()[0]).toMatchObject({ session: "s1:ag" });
  expect(existsSync(journalPath(home, "s1:ag"))).toBe(true);
  expect(rows().filter((r) => r.kind === "session")).toHaveLength(1); // only the main writer opens a session row
 });
 test("an imported binding from an earlier run of the flow never feeds the current run; a same-run binding does", () => {
  writeFileSync(join(home, "release.md"), flow);
  const { flows } = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => false });
  const boot = () => {
   const logs: { event: string; call?: string }[] = [];
   const rt = createFlowRuntime({ log: (r) => logs.push(r as { event: string; call?: string }), persist: () => {}, notify: () => {}, config: () => DEFAULT_CONFIG, toolCalls: () => 0, paused: () => false });
   rt.sync(flows);
   rt.start("prompt", { text: "release" });
   return { rt, facts: () => logs.filter((r) => r.event === "facts").map((r) => r.call) };
  };
  const first = boot();
  expect(first.rt.guardTool({ tool: "bash", command: "check" }, "t1")).toBeUndefined();
  const binding = first.rt.exportBinding("t1");
  const restarted = boot(); // the same flow started again: a new run generation
  restarted.rt.importBinding("t1", binding);
  restarted.rt.result("t1", "FACT tests=fail", false);
  expect(restarted.facts()).toEqual([]);
  first.rt.importBinding("t1", binding); // control: the run that admitted the call takes its facts
  first.rt.result("t1", "FACT tests=fail", false);
  expect(first.facts()).toEqual(["t1"]);
 });
});

describe("trust, pause, lifecycle rows", () => {
 test("project rules stay untrusted until `reflex-cc trust`", async () => {
  rule(".reflex/p.md", "on: tool\nmatch: command~^make\\b\ndo: block", "Use just.", root);
  const notice = await hook("SessionStart", { source: "startup" });
  expect(notice?.systemMessage).toContain("1 untrusted project file(s)");
  expect(await hook("SessionStart", { source: "startup" })).toBeUndefined(); // a notice is shown once per session
  expect(await bash("make all", "t1")).toBeUndefined();
  const run = spawnSync(process.execPath, [MAIN, "trust", root], { env: { ...process.env, REFLEX_HOME: home }, encoding: "utf8" });
  expect(run.status).toBe(0);
  expect(run.stdout).toContain("trusted 1 file(s)");
  expect(ctx(await bash("make all", "t2")).permissionDecision).toBe("deny");
  const status = spawnSync(process.execPath, [MAIN, "status", root], { env: { ...process.env, REFLEX_HOME: home }, encoding: "utf8" });
  expect(status.stdout).toContain("1 loaded (1 active, 0 shadow)");
 });
 test("pause stops actions, not logging", async () => {
  rule("pnpm.md", "on: tool\nmatch: command~^npm\\b\ndo: block", "Use pnpm.");
  const env = { ...process.env, REFLEX_HOME: home };
  spawnSync(process.execPath, [MAIN, "pause"], { env });
  expect(await bash("npm i", "t1")).toBeUndefined();
  expect(fired()).toEqual([expect.objectContaining({ reflex: "pnpm", delivered: false })]);
  spawnSync(process.execPath, [MAIN, "resume"], { env });
  expect(ctx(await bash("npm i", "t2")).permissionDecision).toBe("deny");
 });
 test("SessionEnd writes one end row per writer session; a resumed session re-arms it", async () => {
  await hook("SessionEnd", { reason: "other" });
  await hook("SessionEnd", { reason: "other" });
  expect(rows().filter((r) => r.kind === "end")).toEqual([expect.objectContaining({ session: "s1" })]);
  const end = rows().find((r) => r.kind === "end") as Extract<LogRow, { kind: "end" }>;
  const journal = journalPath(home, "s1");
  expect(end.journalEntries).toBeGreaterThan(0);
  expect(end.journalBytes).toBeGreaterThan(0);
  expect(end.journalBytes!).toBeLessThanOrEqual(readFileSync(journal).length);
  await hook("SessionStart", { source: "resume" });
  await hook("SessionEnd", { reason: "other" });
  expect(rows().filter((r) => r.kind === "end")).toHaveLength(2);
  expect(rows().filter((r) => r.kind === "session")).toHaveLength(2);
 });
});

describe("work correlation (SPEC §9)", () => {
 const PATTERN = String.raw`\b(?<thread>thr_[A-Za-z0-9][A-Za-z0-9_-]{7,63})(?:(?:/|\s+ACME_TASK=)(?<task>[A-Za-z0-9][A-Za-z0-9._-]{0,63}))?`;
 const pattern = (p: string) => writeFileSync(join(home, "config.json"), JSON.stringify({ workPattern: p }));
 const bound = (kind: string, session = "s1") => rows().filter((r) => r.kind === kind && (r as { session?: string }).session === session).map((r) => (r as { thread?: string }).thread ?? null);
 const workEntries = (session = "s1") => readFileSync(journalPath(home, session), "utf8").split("\n").filter((l) => l.includes('"dev.reflex.cc.work"')).length;

 test("a binding crosses hook processes and is journaled only when a prompt changes it", async () => {
  pattern(PATTERN);
  await hook("UserPromptSubmit", { prompt: '<acme_task ref="thr_abcdefgh/k1"/> build it' });
  await bash("pnpm build", "c1");
  await bashResult("c1", "ok");
  await hook("UserPromptSubmit", { prompt: "now the tests" }); // no id: the binding holds
  await bash("pnpm test", "c2");
  expect(rows().filter((r) => "thread" in r).map((r) => [r.kind, (r as { thread?: string }).thread, (r as { task?: string }).task])).toEqual([
   ["prompt", "thr_abcdefgh", "k1"], ["tool", "thr_abcdefgh", "k1"], ["result", "thr_abcdefgh", "k1"], ["prompt", "thr_abcdefgh", "k1"], ["tool", "thr_abcdefgh", "k1"],
  ]);
  expect(workEntries()).toBe(1);
  await hook("UserPromptSubmit", { prompt: "move to thr_ijklmnop" });
  expect(workEntries()).toBe(2);
 });

 test("a resumed session (first event after its end) starts unbound", async () => {
  pattern(PATTERN);
  await hook("UserPromptSubmit", { prompt: "thr_abcdefgh go" });
  await hook("SessionEnd", { reason: "other" });
  await bash("ls", "c1"); // resumed: a new session row, so a new writer session
  const writer = rows().filter((row) => row.kind === "session").at(-1)?.session;
  expect(writer).toBeString();
  expect(writer).not.toBe("s1");
  expect(bound("tool", writer!)).toEqual([null]);
 });

 test("a changed pattern starts unbound and returning to the old pattern does not revive the binding", async () => {
  pattern(PATTERN);
  await hook("UserPromptSubmit", { prompt: "thr_abcdefgh go" });
  pattern(String.raw`\b(?<thread>job-[0-9]{4})`);
  await bash("ls", "c1");
  pattern(PATTERN);
  await bash("ls", "c2");
  expect(bound("tool")).toEqual([null, null]);
 });

 test("a pattern change takes effect at the next logged row: one reverted before any row is never observed (as in OMP)", async () => {
  pattern(PATTERN);
  await hook("UserPromptSubmit", { prompt: "thr_abcdefgh go" });
  pattern(String.raw`\b(?<thread>job-[0-9]{4})`);
  await hook("PostToolBatch", { tool_calls: [] }); // writes no log row, so the change is not observed
  pattern(PATTERN);
  await bash("ls", "c1");
  expect(bound("tool")).toEqual(["thr_abcdefgh"]);
  expect(workEntries()).toBe(1); // no reset was journaled
 });

 test("a subagent never inherits the main agent's binding", async () => {
  pattern(PATTERN);
  await hook("UserPromptSubmit", { prompt: "thr_abcdefgh go" });
  await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "a1", agent_id: "ag" });
  await bash("ls", "c1");
  expect(bound("tool", "s1:ag")).toEqual([null]);
  expect(bound("tool")).toEqual(["thr_abcdefgh"]);
 });

 test.each([
  ["an invalid thread", { thread: "-bad id" }],
  ["a valid thread beside a non-string task", { thread: "thr_abcdefgh", task: 42 }],
  ["a valid thread beside an invalid task", { thread: "thr_abcdefgh", task: "a/b" }],
 ])("a journaled binding with %s is ignored whole, never logged", async (_label, fields) => {
  pattern(PATTERN);
  await hook("UserPromptSubmit", { prompt: "hello" }); // creates the journal and the start entry
  const j = journalPath(home, "s1");
  writeFileSync(j, readFileSync(j, "utf8") + JSON.stringify({ type: "custom", customType: "dev.reflex.cc.work", data: { pattern: PATTERN, ...fields } }) + "\n");
  await bash("ls", "c1");
  expect(bound("tool")).toEqual([null]);
 });

 test("without workPattern nothing is bound or journaled", async () => {
  await hook("UserPromptSubmit", { prompt: "thr_abcdefgh go" });
  await bash("ls", "c1");
  expect(rows().filter((r) => "thread" in r || "task" in r)).toEqual([]);
  expect(workEntries()).toBe(0);
 });
});

describe("never crashes the host", () => {
 test.each([["empty", ""], ["not json", "{oops"], ["array", "[]"], ["null", "null"], ["no session", JSON.stringify({ cwd: "/" })], ["no cwd", JSON.stringify({ session_id: "s" })]])("malformed stdin (%s) -> no output", async (_n, raw) => {
  expect(await runHook("PreToolUse", raw, { home, git: noGit })).toBeUndefined();
 });
 test("unknown events and a broken rule produce no answer", async () => {
  writeFileSync(join(home, "bad.md"), "---\non: nonsense\n---\n");
  expect(await hook("Notification", {})).toBeUndefined();
  expect(await bash("ls", "t1")).toBeUndefined();
 });
 test("CLI: malformed stdin exits 0 with no output", () => {
  const run = spawnSync(process.execPath, [MAIN, "hook", "PreToolUse"], { input: "not json", env: { ...process.env, REFLEX_HOME: home }, encoding: "utf8" });
  expect([run.status, run.stdout]).toEqual([0, ""]);
 });
 test("CLI: an unwritable home still exits 0", () => {
  const file = join(home, "file");
  writeFileSync(file, "");
  const run = spawnSync(process.execPath, [MAIN, "hook", "PreToolUse"], { input: JSON.stringify({ session_id: "s", cwd: root, tool_name: "Bash", tool_input: { command: "ls" } }), env: { ...process.env, REFLEX_HOME: file }, encoding: "utf8" });
  expect([run.status, run.stdout]).toEqual([0, ""]);
 });
});

describe("processes", () => {
 test("concurrent hooks of one session spend a once: session allowance exactly once", async () => {
  rule("hint.md", "on: tool\nmatch: command~^cat\ndo: inject\nonce: session", "Prefer Read.");
  const one = (i: number) => new Promise<string>((resolve) => {
   const child = spawn(process.execPath, [MAIN, "hook", "PreToolUse"], { env: { ...process.env, REFLEX_HOME: home } });
   let out = "";
   child.stdout.on("data", (d) => { out += d; });
   child.on("close", () => resolve(out));
   child.stdin.end(JSON.stringify({ session_id: "par", cwd: root, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "cat x" }, tool_use_id: `p${i}` }));
  });
  const outs = await Promise.all([0, 1, 2, 3, 4, 5].map(one));
  expect(outs.filter((o) => o.includes("Prefer Read.")).length).toBe(1);
  expect(fired().filter((r) => r.delivered).length).toBe(1);
 }, 30_000);

 test("cold start of the node bundle stays well inside a hook budget", async () => {
  const dist = temp("dist");
  const built = await Bun.build({ entrypoints: [MAIN], target: "node", outdir: dist, naming: "reflex-cc.js" });
  expect(built.success).toBe(true);
  const bundle = join(dist, "reflex-cc.js");
  rule("pnpm.md", "on: tool\nmatch: command~^npm\\b\ndo: block", "Use pnpm.");
  const node = Bun.which("node");
  if (!node) return; // Node is the documented hook runtime; without it there is nothing to time
  const input = (i: number) => JSON.stringify({ session_id: "cold", cwd: root, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm i" }, tool_use_id: `c${i}` });
  const times: number[] = [];
  for (let i = 0; i < 7; i++) {
   const t = performance.now();
   const run = spawnSync(node, [bundle, "hook", "PreToolUse"], { input: input(i), env: { ...process.env, REFLEX_HOME: home }, encoding: "utf8" });
   times.push(performance.now() - t);
   expect(JSON.parse(run.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  }
  times.sort((a, b) => a - b);
  const median = times[3]!;
  console.log(`reflex-cc cold start (node, PreToolUse deny): median ${median.toFixed(0)} ms, min ${times[0]!.toFixed(0)} ms, max ${times[6]!.toFixed(0)} ms`);
  expect(median).toBeLessThan(2_000); // a hang guard, not a benchmark: the measured figure is logged above
 }, 60_000);
});

test("settings snippet registers every handled event", () => {
 const parsed = JSON.parse(settingsSnippet("/opt/reflex-cc.js")) as { hooks: Record<string, { hooks: { type: string; command: string }[] }[]> };
 expect(Object.keys(parsed.hooks)).toEqual([...HOOK_EVENTS]);
 expect(parsed.hooks.PreToolUse![0]!.hooks[0]).toMatchObject({ type: "command", command: "node '/opt/reflex-cc.js' hook PreToolUse" });
});

test("the snippet's script path reaches node intact through the shell, whatever it contains", () => {
 const sh = Bun.which("sh");
 if (!sh) return; // the bash/sh quoting contract; PowerShell keeps single-quoted text literal too
 const path = "/home/a $HOME `id` \\x 'q'/reflex-cc.js";
 const command = (JSON.parse(settingsSnippet(path)) as { hooks: Record<string, { hooks: { command: string }[] }[]> }).hooks.Stop![0]!.hooks[0]!.command;
 const r = spawnSync(sh, ["-c", command.replace(/^node /, "printf %s ").replace(/ hook Stop$/, "")], { encoding: "utf8" });
 expect(r.stdout).toBe(path);
});

describe("pause by environment", () => {
 test("REFLEX_PAUSED truthy pauses the process exactly like the flag; falsy spellings do not", () => {
  expect(["1", "true", "YES", "on", "anything"].map((v) => envPaused(v))).toEqual([true, true, true, true, true]);
  expect([undefined, "", "0", "false", "No", " off "].map((v) => envPaused(v))).toEqual([false, false, false, false, false, false]);
  rule("pnpm.md", "on: tool\nmatch: command~^npm\\b\ndo: block", "Use pnpm.");
  const input = (call: string) => JSON.stringify({ session_id: "envp", cwd: root, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm i" }, tool_use_id: call });
  const paused = spawnSync(process.execPath, [MAIN, "hook", "PreToolUse"], { input: input("e1"), env: { ...process.env, REFLEX_HOME: home, REFLEX_PAUSED: "1" }, encoding: "utf8" });
  expect([paused.status, paused.stdout]).toEqual([0, ""]);
  expect(fired()).toEqual([expect.objectContaining({ reflex: "pnpm", delivered: false })]); // logging continues
  const live = spawnSync(process.execPath, [MAIN, "hook", "PreToolUse"], { input: input("e2"), env: { ...process.env, REFLEX_HOME: home, REFLEX_PAUSED: "0" }, encoding: "utf8" });
  expect(JSON.parse(live.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  const status = spawnSync(process.execPath, [MAIN, "status", root], { env: { ...process.env, REFLEX_HOME: home, REFLEX_PAUSED: "1" }, encoding: "utf8" });
  expect(status.stdout).toContain("(paused by REFLEX_PAUSED)");
 });
});

describe("journal lock", () => {
 const SRC = join(REPO, "src", "claude-code", "journal.ts").replaceAll("\\", "/");
 /** Run `withLock(journal, body)` in a fresh process; `body` is JS source returning a string. */
 const locked = (journal: string, body: string) =>
  spawnSync(process.execPath, ["-e", `import { readFileSync, writeFileSync, appendFileSync } from "node:fs"; import { withLock } from ${JSON.stringify(SRC)}; console.log(withLock(${JSON.stringify(journal)}, () => { ${body} }));`], { encoding: "utf8", timeout: 20_000 });
 const ageHour = (path: string) => {
  const t = (Date.now() - 3_600_000) / 1000;
  utimesSync(path, t, t);
 };
 const deadPid = () => Number(spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout.trim());

 test("a stale lock whose recorded owner is alive is never stolen: the hook runs unlocked and leaves it", () => {
  const journal = join(temp("lock"), "s.jsonl");
  const lock = `${journal}.lock`;
  writeFileSync(lock, `${process.pid} other-holder`); // this test process is alive
  const t = (Date.now() - 30_000) / 1000; // stale (> 15 s), within the hard cap
  utimesSync(lock, t, t);
  const r = locked(journal, `return readFileSync(${JSON.stringify(lock)}, "utf8");`);
  expect(r.stdout.trim()).toBe(`${process.pid} other-holder`); // the body ran beside the live holder's lock
  expect(readFileSync(lock, "utf8")).toBe(`${process.pid} other-holder`);
 }, 25_000);

 test("a stale lock whose owner is gone is reclaimed, and released after the body", () => {
  const journal = join(temp("lock"), "s.jsonl");
  const lock = `${journal}.lock`;
  writeFileSync(lock, `${deadPid()} crashed-hook`);
  ageHour(lock);
  const r = locked(journal, `return process.pid + "|" + readFileSync(${JSON.stringify(lock)}, "utf8");`);
  const [pid, held] = r.stdout.trim().split("|");
  expect(held!.split(" ")[0]).toBe(pid); // the body held its own lock
  expect(existsSync(lock)).toBe(false);
 }, 25_000);

 test("while another waiter holds the reclaim gate, a stale lock is left to it: the hook runs unlocked", () => {
  // Judging again inside the gate is what keeps a waiter with an old verdict from moving a new holder's lock.
  const journal = join(temp("lock"), "s.jsonl");
  const lock = `${journal}.lock`;
  writeFileSync(lock, `${deadPid()} crashed-hook`);
  ageHour(lock);
  writeFileSync(`${lock}.reclaim`, ""); // fresh: a reclaimer is mid-way
  const r = locked(journal, `return readFileSync(${JSON.stringify(lock)}, "utf8");`);
  expect(r.stdout.trim()).toEndWith(" crashed-hook");
  expect(readFileSync(lock, "utf8")).toEndWith(" crashed-hook");
  expect(existsSync(`${lock}.reclaim`)).toBe(true);
 }, 25_000);

 test("a reclaim gate left by a reclaimer that died is removed, and the stale lock is reclaimed", () => {
  const journal = join(temp("lock"), "s.jsonl");
  const lock = `${journal}.lock`;
  writeFileSync(lock, `${deadPid()} crashed-hook`);
  ageHour(lock);
  writeFileSync(`${lock}.reclaim`, "");
  ageHour(`${lock}.reclaim`);
  const r = locked(journal, `return process.pid + "|" + readFileSync(${JSON.stringify(lock)}, "utf8");`);
  const [pid, held] = r.stdout.trim().split("|");
  expect(held!.split(" ")[0]).toBe(pid);
  expect(existsSync(lock)).toBe(false);
  expect(existsSync(`${lock}.reclaim`)).toBe(false);
 }, 25_000);

 test.each([["empty, as while its creator has not written yet", ""], ["malformed", "not-a-pid nonce"], ["a zero pid", "0 nonce"], ["a pid process.kill rejects", "99999999999999999999 nonce"]])(
  "a stale lock whose token is %s is never reclaimed", (_label, content) => {
   const journal = join(temp("lock"), "s.jsonl");
   const lock = `${journal}.lock`;
   writeFileSync(lock, content);
   const t = (Date.now() - 30_000) / 1000; // stale (> 15 s), not yet past the hard cap
   utimesSync(lock, t, t);
   const r = locked(journal, `return JSON.stringify(readFileSync(${JSON.stringify(lock)}, "utf8"));`);
   expect(JSON.parse(r.stdout.trim())).toBe(content); // ran beside it, unlocked
   expect(readFileSync(lock, "utf8")).toBe(content);
  }, 25_000);

 test("a lock far past any hook's lifetime is reclaimed even when its pid looks alive (recycled pid)", () => {
  const journal = join(temp("lock"), "s.jsonl");
  const lock = `${journal}.lock`;
  writeFileSync(lock, `${process.pid} recycled`); // an alive pid that is not the lock's real owner
  ageHour(lock); // 1 h: far beyond the hard cap
  const r = locked(journal, `return process.pid + "|" + readFileSync(${JSON.stringify(lock)}, "utf8");`);
  const [pid, held] = r.stdout.trim().split("|");
  expect(held!.split(" ")[0]).toBe(pid);
  expect(existsSync(lock)).toBe(false);
 }, 25_000);

 test("release removes only the hook's own lock, never one another hook took over", () => {
  const journal = join(temp("lock"), "s.jsonl");
  const lock = `${journal}.lock`;
  const r = locked(journal, `writeFileSync(${JSON.stringify(lock)}, "999999 next-holder"); return "ran";`);
  expect(r.stdout.trim()).toBe("ran");
  expect(readFileSync(lock, "utf8")).toBe("999999 next-holder");
 }, 25_000);

 test("hooks contending for one reclaimable stale lock never overlap their critical sections", async () => {
  const journal = join(temp("lock"), "s.jsonl");
  const lock = `${journal}.lock`;
  const trace = join(temp("lock"), "trace.txt");
  writeFileSync(lock, `${deadPid()} crashed-hook`);
  ageHour(lock);
  // each start line also records whether the process holds the lock, so an overlap says which way it happened
  const body = `let held = "unlocked"; try { if (readFileSync(${JSON.stringify(lock)}, "utf8").startsWith(process.pid + " ")) held = "held"; } catch {} appendFileSync(${JSON.stringify(trace)}, "start " + process.pid + " " + held + "\\n"); const t = Date.now(); while (Date.now() - t < 120) {} appendFileSync(${JSON.stringify(trace)}, "end " + process.pid + "\\n"); return "ok";`;
  const code = `import { appendFileSync, readFileSync } from "node:fs"; import { withLock } from ${JSON.stringify(SRC)}; withLock(${JSON.stringify(journal)}, () => { ${body} });`;
  await Promise.all(Array.from({ length: 8 }, () => new Promise<void>((resolve) => spawn(process.execPath, ["-e", code], { stdio: "ignore" }).on("exit", () => resolve()))));
  const lines = readFileSync(trace, "utf8").trim().split("\n");
  expect(lines.length).toBe(16);
  expect(lines.filter((l) => l.startsWith("start ") && !l.endsWith(" held"))).toEqual([]); // every hook ran locked
  for (let i = 0; i < lines.length; i += 2) {
   // strictly paired start/end of the same process: no other process entered in between
   expect([lines[i]!.split(" ")[0], lines[i + 1]!.split(" ")[0], lines[i]!.split(" ")[1]]).toEqual(["start", "end", lines[i + 1]!.split(" ")[1]]);
  }
 }, 30_000);

 test("off Windows, a lock directory the hook cannot write to is not waited on: the hook runs at once, unlocked", () => {
  // EPERM/EACCES means a delete-pending lock only on Windows; elsewhere it is a permission failure no wait cures.
  if (process.platform === "win32" || process.getuid?.() === 0) return; // root ignores the directory's mode
  const dir = temp("lock");
  const journal = join(dir, "s.jsonl");
  chmodSync(dir, 0o555);
  try {
   const t = Date.now();
   const r = locked(journal, `return "ran";`);
   expect(r.stdout.trim()).toBe("ran");
   expect(Date.now() - t).toBeLessThan(2_000); // the 3 s deadline was not waited out
  } finally {
   chmodSync(dir, 0o755);
  }
 }, 25_000);

 test("a stale lock that cannot be removed gives up at the deadline and runs unlocked, never spins", () => {
  // A directory at the lock path: open says EEXIST, and removing it as a file fails on every try.
  const journal = join(temp("lock"), "s.jsonl");
  mkdirSync(`${journal}.lock`);
  const t = (Date.now() - 3_600_000) / 1000;
  utimesSync(`${journal}.lock`, t, t);
  const src = join(REPO, "src", "claude-code", "journal.ts").replaceAll("\\", "/");
  const r = spawnSync(process.execPath, ["-e", `import { withLock } from ${JSON.stringify(src)}; console.log(withLock(${JSON.stringify(journal)}, () => "ran"));`], { encoding: "utf8", timeout: 15_000 });
  expect(r.stdout.trim()).toBe("ran");
 }, 20_000);
});

describe("journal sweep", () => {
 const old = (path: string, days: number) => {
  const t = (Date.now() - days * 86_400_000) / 1000;
  utimesSync(path, t, t);
 };
 test("SessionStart deletes only journals and locks idle past the max age, never the current one", async () => {
  await hook("UserPromptSubmit", { prompt: "x" }, "stale"); // creates journals
  await hook("UserPromptSubmit", { prompt: "x" }, "recent");
  await hook("UserPromptSubmit", { prompt: "x" }, "cur");
  const dir = join(home, "claude-code", "sessions");
  const stale = journalPath(home, "stale");
  const recent = journalPath(home, "recent");
  const current = journalPath(home, "cur");
  writeFileSync(`${stale}.lock`, "1");
  writeFileSync(join(dir, "notes.txt"), "not a journal");
  writeFileSync(`${current}.lock.keep`, ""); // not a lock name: untouched
  old(stale, 15);
  old(`${stale}.lock`, 15);
  old(recent, 13);
  old(current, 30); // the starting session's own journal is never swept
  old(join(dir, "notes.txt"), 30);
  await hook("SessionStart", { source: "resume" }, "cur");
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(`${stale}.lock`)).toBe(false);
  expect(existsSync(recent)).toBe(true);
  expect(existsSync(current)).toBe(true);
  expect(existsSync(join(dir, "notes.txt"))).toBe(true);
  // SessionEnd never sweeps
  old(recent, 20);
  await hook("SessionEnd", { reason: "other" }, "cur");
  expect(existsSync(recent)).toBe(true);
 });
 test("claudeCodeJournalDays in config.json sets the max age; invalid values keep 14", async () => {
  expect(journalDays(home)).toBe(14);
  for (const bad of [0, -1, 2.5, "3", null]) {
   writeFileSync(join(home, "config.json"), JSON.stringify({ claudeCodeJournalDays: bad }));
   expect(journalDays(home)).toBe(14);
  }
  writeFileSync(join(home, "config.json"), JSON.stringify({ claudeCodeJournalDays: 2 }));
  expect(journalDays(home)).toBe(2);
  await hook("UserPromptSubmit", { prompt: "x" }, "three-days");
  old(journalPath(home, "three-days"), 3);
  await hook("SessionStart", { source: "startup" }, "other");
  expect(existsSync(journalPath(home, "three-days"))).toBe(false);
 });
});

describe("install location", () => {
 test("settings defaults to <home>/runtime/reflex-cc.js", () => {
  const run = spawnSync(process.execPath, [MAIN, "settings"], { env: { ...process.env, REFLEX_HOME: home }, encoding: "utf8" });
  expect(installedScript(home)).toBe(join(home, "runtime", "reflex-cc.js"));
  const hooks = (JSON.parse(run.stdout) as { hooks: Record<string, { hooks: { command: string }[] }[]> }).hooks;
  expect(hooks.PreToolUse![0]!.hooks[0]!.command).toBe(`node '${join(home, "runtime", "reflex-cc.js")}' hook PreToolUse`);
 });
 test("install.sh --claude-code copies the bundle to <REFLEX_HOME>/runtime and prints that path; settings are not touched", async () => {
  const sh = Bun.which("sh");
  const node = Bun.which("node");
  if (!sh || !node) return; // POSIX installer; install.ps1 mirrors it on Windows
  const work = temp("install");
  const built = await Bun.build({ entrypoints: [MAIN], target: "node", outdir: join(work, "dist"), naming: "reflex-cc.js" });
  expect(built.success).toBe(true);
  mkdirSync(join(work, "scripts"));
  cpSync(join(REPO, "scripts", "install.sh"), join(work, "scripts", "install.sh"));
  const fakeHome = temp("user");
  // run from inside scripts/, not the repo root: dist/ is found relative to the script
  const run = spawnSync(sh, ["install.sh", "--claude-code"], { cwd: join(work, "scripts"), env: { ...process.env, REFLEX_HOME: home, HOME: fakeHome, CLAUDE_CONFIG_DIR: join(fakeHome, ".claude") }, encoding: "utf8" });
  expect(run.status).toBe(0);
  const target = join(home, "runtime", "reflex-cc.js");
  expect(existsSync(target)).toBe(true);
  // Node before 22.7 has no ESM detection: the installed copy must load as ESM on its own marker
  const esm = spawnSync(node, ["--no-experimental-detect-module", target, "settings", target], { encoding: "utf8" });
  expect(esm.status).toBe(0);
  // The POSIX installer prints a "/" path; on Windows that is the same file with the native separator spelled out.
  const samePath = (p: string) => p.replace(/\\/g, "/");
  expect(samePath(run.stdout)).toContain(`Installed ${samePath(target)}`);
  const snippet = run.stdout.slice(run.stdout.indexOf("\n{") + 1, run.stdout.indexOf("\nProject rules"));
  const parsed = JSON.parse(snippet) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
  const hooks = parsed.hooks;
  expect(hooks.Stop![0]!.hooks[0]!.command.replace(/\\/g, "/")).toBe(`node '${samePath(target)}' hook Stop`);
  expect(existsSync(join(fakeHome, ".claude"))).toBe(false);
 }, 60_000);
 test("install.sh --claude-code without node on PATH fails before installing anything", () => {
  const sh = Bun.which("sh");
  if (!sh || process.platform === "win32") return; // POSIX installer; symlinked tools stand in for a node-less PATH
  const work = temp("install-nonode");
  mkdirSync(join(work, "scripts"));
  mkdirSync(join(work, "dist"));
  writeFileSync(join(work, "dist", "reflex-cc.js"), "");
  cpSync(join(REPO, "scripts", "install.sh"), join(work, "scripts", "install.sh"));
  const bin = temp("bin"); // only what the script needs before the node check
  for (const tool of ["dirname", "mkdir", "cp"]) symlinkSync(Bun.which(tool)!, join(bin, tool));
  const run = spawnSync(sh, [join(work, "scripts", "install.sh"), "--claude-code"], { env: { PATH: bin, REFLEX_HOME: home, HOME: home }, encoding: "utf8" });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("node not found");
  expect(existsSync(join(home, "runtime"))).toBe(false);
 });
});

describe("terminal Claude Code segment usage", () => {
 const captured = () => readFileSync(join(import.meta.dir, "../fixtures/claude-code-usage.jsonl"), "utf8")
  .trimEnd().split("\n").map((line) => {
   const entry = JSON.parse(line);
   entry.sessionId = "s1";
   return entry;
  });
 const appendEntries = (path: string, entries: unknown[]) => appendFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
 const ends = () => rows().filter((r): r is Extract<LogRow, { kind: "end" }> => r.kind === "end");

 test("captured transcript usage is collected once at end without replaying semantic rows", async () => {
  const path = join(root, "transcript.jsonl");
  writeFileSync(path, "");
  await hook("SessionStart", { transcript_path: path });
  appendEntries(path, captured());
  await hook("SessionEnd", { transcript_path: path });
  await hook("SessionEnd", { transcript_path: path });
  expect(rows().map((r) => r.kind)).toEqual(["session", "end"]);
  expect(ends()[0]).toMatchObject({ tokens_in: 32178, tokens_out: 304, elapsed_ms: expect.any(Number), journalEntries: expect.any(Number), journalBytes: expect.any(Number) });
  expect(ends()[0]!.elapsed_ms).toBeGreaterThanOrEqual(0);
  expect(ends()[0]!.cost_usd).toBeUndefined();
  expect(ends()[0]!.model).toBeUndefined();
  const start = readFileSync(journalPath(home, "s1"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((e) => e.customType === "dev.reflex.cc.start");
  expect(start.data).toMatchObject({ writer: "s1", startedAt: expect.any(Number), cursor: 0, lines: 0, transcript: path });
 });

 test("a transcript created after SessionStart is bound as empty and still yields usage", async () => {
  const path = join(root, "late-transcript.jsonl");
  await hook("SessionStart", { transcript_path: path });
  appendEntries(path, captured());
  await hook("SessionEnd", { transcript_path: path });
  expect(ends()[0]).toMatchObject({ tokens_in: 32178, tokens_out: 304 });
 });

 test("resume persists a distinct writer and excludes old transcript ids and their later blocks", async () => {
  const path = join(root, "transcript.jsonl");
  writeFileSync(path, "");
  await hook("SessionStart", { transcript_path: path });
  appendEntries(path, captured());
  await hook("SessionEnd", { transcript_path: path });
  await hook("SessionStart", { transcript_path: path, source: "resume" });
  const next = captured()[0];
  next.message = { ...next.message, id: "fake-new-message", usage: { input_tokens: 7, output_tokens: 11 } };
  appendEntries(path, [...captured(), next]);
  await hook("PreToolUse", { transcript_path: path, tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "call" });
  await hook("SessionEnd", { transcript_path: path });
  expect(ends()).toHaveLength(2);
  expect(ends()[0]).toMatchObject({ session: "s1", tokens_in: 32178, tokens_out: 304 });
  expect(ends()[1]).toMatchObject({ tokens_in: 7, tokens_out: 11 });
  expect(ends()[1]!.session).not.toBe("s1");
  expect(rows().find((r) => r.kind === "tool")!.session).toBe(ends()[1]!.session);
 });

 test("foreign sessions and subagents never contribute; incomplete final usage is not partial coverage", async () => {
  const path = join(root, "transcript.jsonl");
  writeFileSync(path, "");
  await hook("SessionStart", { transcript_path: path });
  const entry = captured()[0];
  appendEntries(path, [
   entry,
   { ...entry, sessionId: "foreign" },
   { ...entry, isSidechain: true },
   { ...entry, message: { ...entry.message, id: "fake-incomplete", stop_reason: null } },
  ]);
  await hook("SessionEnd", { transcript_path: path });
  expect(ends()[0]!.tokens_in).toBeUndefined();
  expect(ends()[0]!.tokens_out).toBeUndefined();
  expect(ends()[0]!.elapsed_ms).toBeGreaterThanOrEqual(0);
 });

 test("missing, oversized, rewritten and torn input never prevents terminal journal counters", async () => {
  for (const failure of ["missing", "oversized", "rewritten", "torn", "truncated"]) {
   home = temp(`usage-${failure}`);
   const path = join(root, `${failure}.jsonl`);
   if (failure !== "missing") writeFileSync(path, JSON.stringify({ type: "summary", summary: "prior" }) + "\n");
   if (failure === "oversized") truncateSync(path, 64 * 1024 * 1024 + 1);
   await hook("SessionStart", { transcript_path: path });
   if (failure === "rewritten") writeFileSync(path, JSON.stringify({ type: "summary", summary: "other" }) + "\n");
   if (failure === "torn") appendFileSync(path, "{torn");
   if (failure === "truncated") truncateSync(path, 0);
   await hook("SessionEnd", { transcript_path: path });
   expect(ends()).toHaveLength(1);
   expect(ends()[0]).toMatchObject({ journalBytes: expect.any(Number), journalEntries: expect.any(Number), elapsed_ms: expect.any(Number) });
   expect(ends()[0]!.tokens_in).toBeUndefined();
   expect(ends()[0]!.tokens_out).toBeUndefined();
  }
 });

 test("missing and invalid starts omit elapsed; backwards clock differences clamp to zero", async () => {
  for (const startedAt of [undefined, "123", Date.now() + 60_000]) {
   home = temp("usage-clock");
   const path = join(root, "transcript.jsonl");
   writeFileSync(path, "");
   await hook("SessionStart", { transcript_path: path });
   const journal = journalPath(home, "s1");
   const entries = readFileSync(journal, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
   const start = entries.find((e) => e.customType === "dev.reflex.cc.start");
   start.data.startedAt = startedAt;
   writeFileSync(journal, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
   await hook("SessionEnd", { transcript_path: path });
   expect(ends()[0]!.elapsed_ms).toBe(typeof startedAt === "number" ? 0 : undefined);
  }
 });

 test("R1: prompt-started flow preserves work correlation, ttl: Nt parity, and tool ask with when: flow:", async () => {
  writeFileSync(join(home, "config.json"), JSON.stringify({ workPattern: "thread:(?<thread>[a-z0-9-]+)" }));
  rule("gate.md", "flow: 1\nttl: 2t\nstart: prompt text~^START", "## facts\nverified: yes\n\n## verify\nwhen: verified=?\nact: command~^check$\nok: => verified=yes\nRun check.\n\n## ready\nwhen: verified=yes\nterminal: wait\nowner: alice\nReady.");
  rule("warn-verify.md", "on: tool\nmatch: command~^ship$\nwhen: flow:user/gate#verify\ndo: block", "Verify first.");
  rule("ask-ready.md", "on: tool\nmatch: command~^ship$\nwhen: flow:user/gate#ready\ndo: ask", "Approve ship?");
  const p = await hook("UserPromptSubmit", { prompt: "START thread:thr-99" });
  expect(ctx(p).additionalContext).toContain('step "verify"');
  expect(rows().find(r => r.kind === "flow" && r.event === "start")).toMatchObject({ flow: "user/gate", thread: "thr-99" });
  expect(ctx(await bash("ship", "c1"))).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Verify first.") });
  expect(await bash("check", "c2")).toBeUndefined();
  await bashResult("c2", "ok");
  await hook("PostToolBatch", { tool_calls: [] });
  expect(ctx(await bash("ship", "c3"))).toMatchObject({ permissionDecision: "ask", permissionDecisionReason: expect.stringContaining("Approve ship?") });
  // At c4 (toolCalls = 4, verified set at toolCalls = 2, age = 4 - 2 >= 2), ttl: 2t expires before resolve -> Verify first!
  expect(ctx(await bash("ship", "c4"))).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Verify first.") });
 });

 test("T2.2: kind:, env:, input.model + once: session, and profiles.json trust/status/write/packs/flows", async () => {
  rule("sonnet-once.md", "on: tool\nmatch: tool~^edit$\nwhen: kind:reviewer, model~sonnet, env:prod\ndo: inject\nonce: session", "SONNET_PROD_HINT");
  rule("outside-block.md", "on: tool\nmatch: tool~^write$, outside~.\ndo: block", "Outside root.");
  mkdirSync(join(home, "packs", "allowed-pack"), { recursive: true });
  mkdirSync(join(home, "packs", "blocked-pack"), { recursive: true });
  rule("packs/allowed-pack/a.md", "on: tool\nmatch: command~allow-op\ndo: inject", "ALLOWED_PACK");
  rule("packs/blocked-pack/b.md", "on: tool\nmatch: command~block-op\ndo: inject", "BLOCKED_PACK");
  rule(
   "packs/allowed-pack/cflow.md",
   "flow: 1\nstart: parent",
   "## facts\nx: ok\n## s\nwhen: x=?\nact: command~^finish-cflow$\nok: => x=ok\nFinish cflow.\n## d\nwhen: x=ok\nterminal: done\nDone.",
  );
  mkdirSync(join(root, ".reflex"), { recursive: true });
  writeFileSync(
   join(root, ".reflex", "profiles.json"),
   JSON.stringify({ kinds: { researcher: { write: "none", packs: ["allowed-pack"], flows: ["pack/cflow"] } } }),
  );

  const prevKind = process.env.REFLEX_KIND;
  const prevEnv = process.env.REFLEX_ENV;
  const prevHome = process.env.REFLEX_HOME;
  process.env.REFLEX_HOME = home;
  process.env.REFLEX_KIND = "researcher";
  process.env.REFLEX_ENV = "prod";
  try {
   // Untrusted project profiles.json surfaces in status and does not apply yet
   const statusProc = spawnSync(process.execPath, [MAIN, "status", root], { encoding: "utf8", env: { ...process.env, REFLEX_HOME: home } });
   expect(statusProc.status).toBe(0);
   expect(statusProc.stdout).toContain("untrusted");
   expect(statusProc.stdout).toContain("profiles.json");

   const preTrustBlockedPack = await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "block-op" }, tool_use_id: "t0" });
   expect(ctx(preTrustBlockedPack).additionalContext).toContain("BLOCKED_PACK");

   // Trust profiles.json via CLI
   const trustProc = spawnSync(process.execPath, [MAIN, "trust", root], { encoding: "utf8", env: { ...process.env, REFLEX_HOME: home } });
   expect(trustProc.status).toBe(0);

   // After trust: blocked-pack is suppressed, allowed-pack is active, write:none enforces outside, pack/cflow activates once
   const afterTrustBlocked = await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "block-op" }, tool_use_id: "t1" }, "s2");
   expect(ctx(afterTrustBlocked).additionalContext).not.toContain("BLOCKED_PACK");
   expect(ctx(afterTrustBlocked).additionalContext).toContain('step "s"');
   const afterTrustAllowed = await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "allow-op" }, tool_use_id: "t2" }, "s2");
   expect(ctx(afterTrustAllowed).additionalContext).toContain("ALLOWED_PACK");

   const writeBlocked = await hook("PreToolUse", { tool_name: "Write", tool_input: { file_path: join(root, "a.ts"), content: "x" }, tool_use_id: "t3" }, "s2");
   expect(ctx(writeBlocked)).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Outside root.") });

   // Haiku skips without spending once: session; sonnet delivers once and spends (with REFLEX_KIND=reviewer)
   process.env.REFLEX_KIND = "reviewer";
   const haiku = await hook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "a.ts" }, tool_use_id: "t4", model: "claude-haiku-4" }, "s3");
   expect(haiku).toBeUndefined();
   const sonnet1 = await hook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "a.ts" }, tool_use_id: "t5", model: "claude-sonnet-4" }, "s3");
   expect(ctx(sonnet1).additionalContext).toContain("SONNET_PROD_HINT");
   const sonnet2 = await hook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "b.ts" }, tool_use_id: "t6", model: "claude-sonnet-4" }, "s3");
   expect(ctx(sonnet2).additionalContext ?? "").not.toContain("SONNET_PROD_HINT");
  } finally {
   if (prevKind === undefined) delete process.env.REFLEX_KIND;
   else process.env.REFLEX_KIND = prevKind;
   if (prevEnv === undefined) delete process.env.REFLEX_ENV;
   else process.env.REFLEX_ENV = prevEnv;
   if (prevHome === undefined) delete process.env.REFLEX_HOME;
   else process.env.REFLEX_HOME = prevHome;
  }
 });

 test("T2.2 BUG-2: profiles.json write: [~/allowed] expands against os.homedir() when REFLEX_HOME !== homedir()", async () => {
  expect(home).not.toBe(homedir());
  rule("outside-block.md", "on: tool\nmatch: outside~.\ndo: block", "Write outside allowed roots.");
  writeFileSync(join(home, "profiles.json"), JSON.stringify({ kinds: { tildeuser: { write: ["~/allowed"] } } }));

  const prevKind = process.env.REFLEX_KIND;
  const prevHome = process.env.REFLEX_HOME;
  process.env.REFLEX_HOME = home;
  process.env.REFLEX_KIND = "tildeuser";
  try {
   expect(
    await hook("PreToolUse", { tool_name: "Write", tool_input: { file_path: "~/allowed/x.ts", content: "x" }, tool_use_id: "tw1" }, "s-tilde"),
   ).toBeUndefined();
   expect(
    await hook("PreToolUse", { tool_name: "Write", tool_input: { file_path: join(homedir(), "allowed", "y.ts"), content: "y" }, tool_use_id: "tw2" }, "s-tilde"),
   ).toBeUndefined();
   const blocked = await hook("PreToolUse", { tool_name: "Write", tool_input: { file_path: "~/other/x.ts", content: "x" }, tool_use_id: "tw3" }, "s-tilde");
   expect(ctx(blocked)).toMatchObject({
    permissionDecision: "deny",
    permissionDecisionReason: expect.stringContaining("Write outside allowed roots."),
   });
  } finally {
   if (prevKind === undefined) delete process.env.REFLEX_KIND;
   else process.env.REFLEX_KIND = prevKind;
   if (prevHome === undefined) delete process.env.REFLEX_HOME;
   else process.env.REFLEX_HOME = prevHome;
  }
 });

 test("PreToolUse and PostToolUse handle tool_input.paths (mixed and paths-only) identically to trace", async () => {
  rule("glob-src.md", "on: tool\nmatch: path_glob:src/**\ndo: inject", "SRC_GLOB_HIT");
  rule(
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

  const mixed = await hook(
   "PreToolUse",
   { tool_name: "Edit", tool_input: { file_path: "docs/a.md", paths: ["src/app.ts"] }, tool_use_id: "p1" },
   "s-cc-paths",
  );
  expect(ctx(mixed).additionalContext).toContain("SRC_GLOB_HIT");
  expect(ctx(mixed).additionalContext).toContain('Flow glob-flow, step "step1": Edit tests next.');

  const blocked = await hook(
   "PreToolUse",
   { tool_name: "Edit", tool_input: { file_path: "docs/a.md", paths: ["dist/out.js"] }, tool_use_id: "p2" },
   "s-cc-paths",
  );
  expect(ctx(blocked).permissionDecision).toBe("deny");

  await hook(
   "PreToolUse",
   { tool_name: "Edit", tool_input: { file_path: "docs/a.md", paths: ["tests/a.test.ts"] }, tool_use_id: "p3" },
   "s-cc-paths",
  );
  await hook(
   "PostToolUse",
   { tool_name: "Edit", tool_input: { file_path: "docs/a.md", paths: ["tests/a.test.ts"] }, tool_response: { filePath: "docs/a.md" }, tool_use_id: "p3" },
   "s-cc-paths",
  );
  const batch = await hook("PostToolBatch", { tool_calls: [] }, "s-cc-paths");
  expect(ctx(batch).additionalContext).toBe('Flow glob-flow, step "step2": Update dist next.');

  const onlyPaths = await hook(
   "PreToolUse",
   { tool_name: "Edit", tool_input: { paths: ["src/only.ts"] }, tool_use_id: "p4" },
   "s-cc-paths-only",
  );
  expect(ctx(onlyPaths).additionalContext).toContain("SRC_GLOB_HIT");
  expect(ctx(onlyPaths).additionalContext).toContain('Flow glob-flow, step "step1": Edit tests next.');
 });

 test("CLI: malformed hook options exit 0 with no verdict, while ordinary CLI flag errors still exit 2", () => {
  const badHookTail = spawnSync(process.execPath, [MAIN, "hook", "PreToolUse", "--provider"], {
   input: JSON.stringify({ session_id: "s-bad-flag", cwd: root, tool_name: "Bash", tool_input: { command: "ls" } }),
   encoding: "utf8",
  });
  expect(badHookTail.status).toBe(0);
  expect(badHookTail.stdout.trim()).toBe("");

  const badHookLead = spawnSync(process.execPath, [MAIN, "--home", "--kind", "lead", "hook", "PreToolUse"], {
   input: JSON.stringify({ session_id: "s-bad-flag2", cwd: root }),
   encoding: "utf8",
  });
  expect(badHookLead.status).toBe(0);
  expect(badHookLead.stdout.trim()).toBe("");

  const badCli = spawnSync(process.execPath, [MAIN, "status", "--home"], { encoding: "utf8" });
  expect(badCli.status).toBe(2);
  expect(badCli.stderr).toContain("--home requires a value");
 });

 test("CLI: settings includes explicit --home in generated hook commands while preserving explicit script path and default behavior", () => {
  const customHome = temp("custom-home");
  const withHome = spawnSync(process.execPath, [MAIN, "--home", customHome, "settings"], { encoding: "utf8" });
  expect(withHome.status).toBe(0);
  const parsedWithHome = JSON.parse(withHome.stdout) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
  const expectedScript = installedScript(customHome);
  expect(parsedWithHome.hooks.PreToolUse![0]!.hooks[0]!.command).toBe(
   `node '${expectedScript}' --home '${customHome}' hook PreToolUse`,
  );

  // Explicit script path is preserved alongside --home
  const customScript = join(customHome, "bin", "custom-cc.js");
  const withBoth = spawnSync(process.execPath, [MAIN, "--home", customHome, "settings", customScript], { encoding: "utf8" });
  expect(withBoth.status).toBe(0);
  const parsedWithBoth = JSON.parse(withBoth.stdout) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
  expect(parsedWithBoth.hooks.PreToolUse![0]!.hooks[0]!.command).toBe(
   `node '${customScript}' --home '${customHome}' hook PreToolUse`,
  );

  // Without --home, default behavior omits --home flag
  const withoutHome = spawnSync(process.execPath, [MAIN, "settings", customScript], { encoding: "utf8" });
  expect(withoutHome.status).toBe(0);
  const parsedWithoutHome = JSON.parse(withoutHome.stdout) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
  expect(parsedWithoutHome.hooks.PreToolUse![0]!.hooks[0]!.command).toBe(`node '${customScript}' hook PreToolUse`);
 });
});
