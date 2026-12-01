import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { sha256 } from "../../src/core/index.ts";
import {
 HOOK_EVENTS,
 runHookEngine,
 type HookDialect,
 type HookOutcome,
 type HookProcessResult,
} from "../../src/hooks/engine.ts";
import { journalPath, journalTypes, readJournal } from "../../src/hooks/journal.ts";
import { extractResultText, extractToolFields } from "../../src/hooks/tools.ts";
import type { LogRow } from "../../src/types.ts";

let home = "";
let root = "";

beforeEach(() => {
 home = mkdtempSync(join(tmpdir(), "reflex-hooks-home-"));
 root = mkdtempSync(join(tmpdir(), "reflex-hooks-root-"));
});

afterEach(() => {
 rmSync(home, { recursive: true, force: true });
 rmSync(root, { recursive: true, force: true });
});

const noGit = () => undefined;

const makeNoBatchDialect = (opts: { swallowNoticesOnBlock?: boolean } = {}): HookDialect => ({
 host: "codex",
 stateDir: "codex",
 journalPrefix: "dev.reflex.codex",
 journalDaysConfigKey: "codexJournalDays",
 commandName: "reflex",
 events: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"],
 supportsPostToolBatch: false,
 supportsToolAsk: false,
 toolInputOptions: {
  commandKeys: ["command", "cmd"],
  contentKeys: ["content", "new_string", "new_source", "patch"],
 },
 canVetoPrompt: (caps) => caps.promptVeto === "hook-exit2",
 canParseErrors: (caps) => caps.errorFlags === "hook-result",
 canEnforceStop: (caps) => caps.stopTiming === "main-final",
 formatOutcome(outcome: HookOutcome, takeNotices: () => string[]): HookProcessResult {
  if (outcome.kind === "block" || outcome.kind === "ask") {
   if (!opts.swallowNoticesOnBlock) {
    // intentionally omit takeNotices() when exiting 2 with stderr only
   }
   return { exitCode: 2, stderr: outcome.reason };
  }
  const fresh = takeNotices();
  if (outcome.kind === "inject") {
   return {
    exitCode: 0,
    stdout: {
     hookSpecificOutput: { hookEventName: outcome.event, additionalContext: outcome.text },
     ...(fresh.length > 0 ? { systemMessage: fresh.join("\n") } : {}),
    },
   };
  }
  return {
   exitCode: 0,
   ...(fresh.length > 0 ? { stdout: { systemMessage: fresh.join("\n") } } : {}),
  };
 },
});

const readLogs = (): LogRow[] => {
 const dir = join(home, "log");
 if (!existsSync(dir)) return [];
 return readdirSync(dir).flatMap((n) =>
  readFileSync(join(dir, n), "utf8")
   .split(/\r?\n/)
   .filter(Boolean)
   .map((l) => JSON.parse(l) as LogRow),
 );
};

describe("src/hooks journal & tools", () => {
 test("readJournal tolerates CRLF line endings and skips torn lines", () => {
  const path = journalPath(home, "crlf-session", "codex");
  mkdirSync(join(path, ".."), { recursive: true });
  const content = [
   JSON.stringify({ type: "custom", customType: "dev.reflex.codex.start", data: { writer: "crlf-session" } }),
   "{broken-torn-line",
   JSON.stringify({ type: "custom", customType: "dev.reflex.codex.call", data: { line: "bash ls" } }),
   "",
  ].join("\r\n");
  writeFileSync(path, content, "utf8");
  const entries = readJournal(path);
  expect(entries).toHaveLength(2);
  expect(entries[0]?.customType).toBe("dev.reflex.codex.start");
  expect(entries[1]?.customType).toBe("dev.reflex.codex.call");
 });

 test("journalPath hashes Windows reserved device names and lossy ids", () => {
  for (const reserved of ["con", "prn", "aux", "nul", "com1", "lpt9", "CON", "COM1", "LPT1", "bad/id"]) {
   const path = journalPath(home, reserved, "codex");
   expect(basename(path)).toBe(`session.${sha256(reserved)}.jsonl`);
  }
  expect(basename(journalPath(home, "simple_session-1", "codex"))).toBe("simple_session-1.jsonl");
 });

 test("toolInputOptions extracts custom commandKeys and contentKeys and aliases bash result", () => {
  const fields = extractToolFields("codex", "exec_command", { cmd: "pnpm test" }, {
   commandKeys: ["command", "cmd"],
   contentKeys: ["content", "patch"],
  });
  expect(fields).toEqual({ tool: "bash", command: "pnpm test" });

  const editFields = extractToolFields("codex", "apply_patch", { file_path: "src/a.ts", patch: "+x" }, {
   commandKeys: ["command", "cmd"],
   contentKeys: ["content", "patch"],
  });
  expect(editFields).toEqual({ tool: "edit", path: "src/a.ts", content: "+x" });

  expect(extractResultText("codex", "shell", { stdout: "ok", stderr: "warn" })).toEqual({
   text: "ok\nwarn",
   flowText: "ok",
  });
 });

 test("firstStr prefers non-empty values when earlier alias key is empty and preserves single-key empty strings", () => {
  expect(
   extractToolFields("codex", "exec_command", { command: "", cmd: "rm -rf x" }, { commandKeys: ["command", "cmd"] }),
  ).toEqual({ tool: "bash", command: "rm -rf x" });

  expect(
   extractToolFields("claude-code", "Edit", { file_path: "", path: "src/b.ts", content: "", new_string: "ok" }),
  ).toEqual({ tool: "edit", path: "src/b.ts", content: "ok" });

  expect(
   extractToolFields(
    "codex",
    "exec_command",
    { command: "echo ok", cmd: "rm -rf x" },
    { commandKeys: ["command", "cmd"] },
   ),
  ).toEqual({ tool: "bash", command: "echo ok" });

  expect(extractToolFields("claude-code", "Write", { file_path: "empty.txt", content: "" })).toEqual({
   tool: "write",
   path: "empty.txt",
   content: "",
  });

  expect(extractToolFields("claude-code", "Task", { content: "", prompt: "search repo" })).toEqual({
   tool: "Task",
   content: "search repo",
  });
 });
});

describe("src/hooks/engine", () => {
 test("supportsToolAsk: false fails closed on PreToolUse without persisting ask", async () => {
  writeFileSync(join(home, "ask-tool.md"), "---\non: tool\nmatch: command~^rm\\b\ndo: ask\n---\nConfirm delete.\n");
  const dialect = makeNoBatchDialect();
  const res = await runHookEngine(
   dialect,
   "PreToolUse",
   JSON.stringify({ session_id: "s-ask", cwd: root, tool_name: "exec_command", tool_input: { cmd: "rm -rf build" }, tool_use_id: "c1" }),
   { home, git: noGit },
  );
  expect(res.exitCode).toBe(2);
  expect(res.stdout).toBeUndefined();
  expect(res.stderr).toBe("Confirm delete.\n(needs confirmation, no UI)\n— reflex user/ask-tool");

  const types = journalTypes(dialect.journalPrefix);
  const entries = readJournal(journalPath(home, "s-ask", "codex"));
  expect(entries.some((e) => e.customType === types.ask)).toBe(false);
  expect(readLogs().filter((r) => r.kind === "fired")).toEqual([
   expect.objectContaining({ reflex: "ask-tool", delivered: false }),
  ]);
 });

 test("supportsPostToolBatch: false delivers stepText on PostToolUse and never writes resulted", async () => {
  writeFileSync(
   join(home, "flow.md"),
   [
    "---",
    "flow: 1",
    "start: prompt text~^ship$",
    "---",
    "## facts",
    "tested: yes",
    "## run-tests",
    "when: tested=?",
    "act: command~^pnpm test$",
    "ok: => tested=yes",
    "Run pnpm test first.",
    "## done",
    "when: tested=yes",
    "terminal: done",
    "All checks passed.",
   ].join("\n") + "\n",
  );
  const dialect = makeNoBatchDialect();
  const invoke = (event: string, extra: Record<string, unknown> = {}) =>
   runHookEngine(dialect, event, JSON.stringify({ session_id: "s-flow", cwd: root, ...extra }), { home, git: noGit });

  const p = await invoke("UserPromptSubmit", { prompt: "ship" });
  expect(p.exitCode).toBe(0);
  expect((p.stdout?.hookSpecificOutput as Record<string, unknown>)?.additionalContext).toBe(
   'Flow flow, step "run-tests": Run pnpm test first.',
  );

  const pre = await invoke("PreToolUse", { tool_name: "exec_command", tool_input: { cmd: "pnpm test" }, tool_use_id: "c1" });
  expect(pre.exitCode).toBe(0);

  const post = await invoke("PostToolUse", { tool_name: "exec_command", tool_use_id: "c1", tool_response: { stdout: "ok" } });
  expect(post.exitCode).toBe(0);
  expect((post.stdout?.hookSpecificOutput as Record<string, unknown>)?.additionalContext).toBe(
   'Flow flow, step "done": All checks passed.',
  );

  const types = journalTypes(dialect.journalPrefix);
  const entries = readJournal(journalPath(home, "s-flow", "codex"));
  expect(entries.some((e) => e.customType === types.resulted)).toBe(false);
 });

 test("deferred takeNotices() does not mark notices seen when formatOutcome withholds them", async () => {
  mkdirSync(join(root, ".reflex"), { recursive: true });
  writeFileSync(join(root, ".reflex", "untrusted.md"), "---\non: prompt\nmatch: foo\ndo: inject\n---\nUntrusted.\n");
  writeFileSync(join(home, "block.md"), "---\non: prompt\nmatch: blockme\ndo: block\n---\nBlocked.\n");

  const dialect = makeNoBatchDialect();
  const types = journalTypes(dialect.journalPrefix);

  const blocked = await runHookEngine(
   dialect,
   "UserPromptSubmit",
   JSON.stringify({ session_id: "s-notice", cwd: root, prompt: "blockme" }),
   { home, git: noGit },
  );
  expect(blocked.exitCode).toBe(2);
  expect(blocked.stdout).toBeUndefined();
  // Since formatOutcome returned exit 2 without calling takeNotices(), no notice entry was persisted.
  const afterBlock = readJournal(journalPath(home, "s-notice", "codex"));
  expect(afterBlock.some((e) => e.customType === types.notice)).toBe(false);

  // Subsequent SessionStart emits stdout JSON and consumes takeNotices().
  const started = await runHookEngine(
   dialect,
   "SessionStart",
   JSON.stringify({ session_id: "s-notice", cwd: root }),
   { home, git: noGit },
  );
  expect(started.exitCode).toBe(0);
  expect(String(started.stdout?.systemMessage ?? "")).toContain("untrusted project file(s)");
  const afterStart = readJournal(journalPath(home, "s-notice", "codex"));
  expect(afterStart.some((e) => e.customType === types.notice)).toBe(true);
 });

 test("runHookEngine never throws even if dialect throws", async () => {
  const broken: HookDialect = {
   ...makeNoBatchDialect(),
   events: HOOK_EVENTS,
   formatOutcome() {
    throw new Error("boom");
   },
  };
  const res = await runHookEngine(broken, "SessionStart", JSON.stringify({ session_id: "s-err", cwd: root }), { home, git: noGit });
  expect(res).toEqual({ exitCode: 0 });
 });

 test("PreToolUse blocks when earlier command key is empty string and alias key carries blocked command", async () => {
  writeFileSync(join(home, "block-rm.md"), "---\non: tool\nmatch: command~^rm\\b\ndo: block\n---\nBlocked rm.\n");
  const dialect = makeNoBatchDialect();
  const res = await runHookEngine(
   dialect,
   "PreToolUse",
   JSON.stringify({
    session_id: "s-empty-shadow",
    cwd: root,
    tool_name: "exec_command",
    tool_input: { command: "", cmd: "rm -rf build" },
    tool_use_id: "c-empty-shadow",
   }),
   { home, git: noGit },
  );
  expect(res.exitCode).toBe(2);
  expect(res.stdout).toBeUndefined();
  expect(res.stderr).toBe("Blocked rm.\n— reflex user/block-rm");
 });

 test("PreToolUse and PostToolUse honor tool_input.paths and dedupe targets across rules, flows, and post-ask settlement", async () => {
  writeFileSync(
   join(home, "glob-rule.md"),
   "---\non: tool\nmatch: path_glob:src/**\ndo: inject\n---\nGlob src hit.\n",
  );
  writeFileSync(
   join(home, "glob-flow.md"),
   [
    "---",
    "flow: 1",
    "start: tool tool~^edit$,path_glob:src/**",
    "---",
    "## facts",
    "edited: yes",
    "built: yes",
    "## step1",
    "when: edited=?",
    "act: tool~^edit$,path_glob:tests/**",
    "ok: path~^tests/ => edited=yes",
    "Edit tests next.",
    "## step2",
    "when: edited=yes, built=?",
    "act: tool~^edit$,path_glob:dist/**",
    "ok: path~^dist/ => built=yes",
    "Update dist next.",
    "## done",
    "when: edited=yes, built=yes",
    "terminal: done",
    "All done.",
   ].join("\n") + "\n",
  );
  const dialect = makeNoBatchDialect();
  const invoke = (event: string, extra: Record<string, unknown>, session: string) =>
   runHookEngine(dialect, event, JSON.stringify({ session_id: session, cwd: root, ...extra }), { home, git: noGit });

  // 1. Mixed file_path + paths: 2nd path matches path_glob:src/** rule & flow start
  const preMixed = await invoke(
   "PreToolUse",
   { tool_name: "apply_patch", tool_input: { file_path: "docs/a.md", paths: ["src/app.ts"] }, tool_use_id: "c1" },
   "s-paths-1",
  );
  expect(preMixed.exitCode).toBe(0);
  const mixedCtx = String((preMixed.stdout?.hookSpecificOutput as Record<string, unknown>)?.additionalContext ?? "");
  expect(mixedCtx).toContain("Glob src hit.");
  expect(mixedCtx).toContain('Flow glob-flow, step "step1": Edit tests next.');

  // Out-of-turn call via 2nd path blocks (dist/** belongs to step2, not step1)
  const preBlk = await invoke(
   "PreToolUse",
   { tool_name: "apply_patch", tool_input: { file_path: "docs/a.md", paths: ["dist/out.js"] }, tool_use_id: "c2" },
   "s-paths-1",
  );
  expect(preBlk.exitCode).toBe(2);
  expect(preBlk.stderr).toContain('Flow glob-flow is at step "step1", not "step2"');

  // Matching act via 2nd path + ok: path~^tests/ advances on PostToolUse
  const preOk = await invoke(
   "PreToolUse",
   { tool_name: "apply_patch", tool_input: { file_path: "docs/a.md", paths: ["tests/app.test.ts"] }, tool_use_id: "c3" },
   "s-paths-1",
  );
  expect(preOk.exitCode).toBe(0);
  const postOk = await invoke(
   "PostToolUse",
   { tool_name: "apply_patch", tool_input: { file_path: "docs/a.md", paths: ["tests/app.test.ts"] }, tool_response: { type: "update" }, tool_use_id: "c3" },
   "s-paths-1",
  );
  expect(postOk.exitCode).toBe(0);
  expect(String((postOk.stdout?.hookSpecificOutput as Record<string, unknown>)?.additionalContext ?? "")).toContain(
   'Flow glob-flow, step "step2": Update dist next.',
  );

  // 2. paths-only payload { paths: ["src/only.ts"] } fills baseFields.path and matches path_glob:src/**
  const preOnly = await invoke(
   "PreToolUse",
   { tool_name: "apply_patch", tool_input: { paths: ["src/only.ts"] }, tool_use_id: "c4" },
   "s-paths-2",
  );
  expect(preOnly.exitCode).toBe(0);
  const onlyCtx = String((preOnly.stdout?.hookSpecificOutput as Record<string, unknown>)?.additionalContext ?? "");
  expect(onlyCtx).toContain("Glob src hit.");
  expect(onlyCtx).toContain('Flow glob-flow, step "step1": Edit tests next.');

  // 3. Post-ask settlement preserves paths and fills path from tool_input.paths
  writeFileSync(join(home, "ask-edit.md"), "---\non: tool\nmatch: tool~^edit$\ndo: ask\n---\nConfirm edit.\n");
  writeFileSync(
   join(home, "ask-flow.md"),
   [
    "---",
    "flow: 1",
    "start: tool tool~^edit$,path_glob:src/**",
    "---",
    "## facts",
    "done: yes",
    "## step1",
    "when: done=?",
    "act: tool~^edit$,path_glob:src/**",
    "ok: path~^src/ => done=yes",
    "Apply src edit.",
    "## fin",
    "when: done=yes",
    "terminal: done",
    "Ask flow done.",
   ].join("\n") + "\n",
  );
  const askDialect: HookDialect = {
   ...makeNoBatchDialect(),
   supportsToolAsk: true,
   formatOutcome(outcome: HookOutcome): HookProcessResult {
    if (outcome.kind === "ask") return { exitCode: 0, stdout: { decision: "ask", reason: outcome.reason } };
    if (outcome.kind === "block") return { exitCode: 2, stderr: outcome.reason };
    if (outcome.kind === "inject") {
     return { exitCode: 0, stdout: { hookSpecificOutput: { hookEventName: outcome.event, additionalContext: outcome.text } } };
    }
    return { exitCode: 0 };
   },
  };
  const preAsk = await runHookEngine(
   askDialect,
   "PreToolUse",
   JSON.stringify({ session_id: "s-ask-paths", cwd: root, tool_name: "apply_patch", tool_input: { file_path: "docs/a.md", paths: ["src/app.ts"] }, tool_use_id: "ca1" }),
   { home, git: noGit },
  );
  expect(preAsk.stdout).toEqual(expect.objectContaining({ decision: "ask" }));
  const postAsk = await runHookEngine(
   askDialect,
   "PostToolUse",
   JSON.stringify({ session_id: "s-ask-paths", cwd: root, tool_name: "apply_patch", tool_input: { file_path: "docs/a.md", paths: ["src/app.ts"] }, tool_response: { type: "update" }, tool_use_id: "ca1" }),
   { home, git: noGit },
  );
  expect(postAsk.exitCode).toBe(0);
  expect(String((postAsk.stdout?.hookSpecificOutput as Record<string, unknown>)?.additionalContext ?? "")).toContain(
   'Flow ask-flow, step "fin": Ask flow done.',
  );
 });
});
