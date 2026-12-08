import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { checkFlow, loadReflexes, projectKey, sha256 } from "../../src/core/index.ts";
import { claudeCodeDialect } from "../../src/claude-code/adapter.ts";
import { main as hookCliMain } from "../../src/hooks/cli.ts";
import { reflexHome, resolveOsHome } from "../../src/hooks/constants.ts";
import { createTempSandbox, writeSharedFixture } from "../hosts/shared-fixture.ts";
import {
 ConfigFsError,
 assertSafeDir,
 assertSafeFile,
 atomicWriteBytes,
 checkNotSymlink,
 detectTextFormat,
 filesDiffer,
 formatUnifiedDiff,
 serializeJsonWithFormat,
 writeRawBackup,
} from "../../src/hooks/config-fs.ts";
import {
 HOOK_EVENTS,
 runHookEngine,
 runHookInput,
 type EngineHookEvent,
 type HookDialect,
 type HookOutcome,
 type HookProcessResult,
} from "../../src/hooks/engine.ts";
import { journalPath, journalTypes, readDeferredInjects, readJournal, withAsyncLock } from "../../src/hooks/journal.ts";
import { extractResultText, extractToolFields } from "../../src/hooks/tools.ts";
import type { HostProvider, LogRow } from "../../src/types.ts";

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

 test("runHookInput supports mapEvent, parseInput (undefined/throw fail-open), isResultError, and formatOutcome event 3rd arg", async () => {
  writeFileSync(join(home, "err-rule.md"), "---\non: result\nwhen: failed\nmatch: text~BOOM\ndo: inject\n---\nHandle BOOM error.\n");
  writeFileSync(join(home, "untrusted-check.md"), "---\non: prompt\nmatch: x\ndo: inject\n---\nUser notice check.\n");
  mkdirSync(join(root, ".reflex"), { recursive: true });
  writeFileSync(join(root, ".reflex", "untrusted.md"), "---\non: prompt\nmatch: foo\ndo: inject\n---\nUntrusted.\n");

  const observedEvents: Array<EngineHookEvent | undefined> = [];
  const customDialect: HookDialect = {
   ...makeNoBatchDialect(),
   events: ["start_evt", "post_tool", "prompt_evt"],
   mapEvent: (ev) => {
    if (ev === "start_evt") return "SessionStart";
    if (ev === "post_tool") return "PostToolUse";
    if (ev === "prompt_evt") return "UserPromptSubmit";
    return undefined;
   },
   parseInput: (raw, ev) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const r = raw as Record<string, unknown>;
    if (r.explode === true) throw new Error("parse boom");
    if (r.drop === true) return undefined;
    return {
     session_id: r.conversationId,
     cwd: r.workspaceDir,
     ...(ev === "PostToolUse"
      ? { tool_name: r.toolName, tool_use_id: r.callId, error: r.errorText, tool_response: r.output, status: r.status }
      : {}),
     ...(ev === "UserPromptSubmit" ? { prompt: r.userMessage } : {}),
    };
   },
   isResultError: (input) => input.status === "error",
   formatOutcome(outcome, takeNotices, event) {
    observedEvents.push(event);
    if (event === "PostToolUse") {
     // Observer-only: must not consume notices on PostToolUse
     return outcome.kind === "inject"
      ? { exitCode: 0, stdout: { deferredNote: outcome.text, outcomeEvent: outcome.event } }
      : { exitCode: 0 };
    }
    const fresh = takeNotices();
    return {
     exitCode: 0,
     ...(outcome.kind === "inject" || fresh.length > 0
      ? {
         stdout: {
          ...(outcome.kind === "inject" ? { text: outcome.text } : {}),
          ...(fresh.length > 0 ? { notices: fresh } : {}),
         },
        }
      : {}),
    };
   },
  };

  // parseInput returning undefined or throwing fails open with exitCode 0
  expect(await runHookInput(customDialect, "start_evt", { drop: true }, { home, git: noGit })).toEqual({ exitCode: 0 });
  expect(await runHookInput(customDialect, "start_evt", { explode: true }, { home, git: noGit })).toEqual({ exitCode: 0 });
  expect(await runHookInput(customDialect, "unknown_evt", { conversationId: "s", workspaceDir: root }, { home, git: noGit })).toEqual({ exitCode: 0 });

  // Trigger a notice in h.load() on every hook via invalid local judge config
  writeFileSync(join(home, "config.json"), JSON.stringify({ llmJudgeEnabled: true, llmJudgeLocalUrl: "", llmJudgeModel: "" }));

  // PostToolUse with status === "error" switches to PostToolUseFailure via isResultError and does NOT consume notices
  const postRes = await runHookInput(
   customDialect,
   "post_tool",
   { conversationId: "s-custom", workspaceDir: root, toolName: "bash", callId: "c1", status: "error", errorText: "BOOM" },
   { home, git: noGit },
  );
  expect(postRes).toEqual({
   exitCode: 0,
   stdout: { deferredNote: "Handle BOOM error.", outcomeEvent: "PostToolUseFailure" },
  });
  expect(observedEvents).toEqual(["PostToolUse"]);
  expect(readLogs().some((r) => r.kind === "result" && r.error === true)).toBe(true);

  // Notice was NOT consumed on PostToolUse and is delivered on prompt_evt
  const promptRes = await runHookInput(
   customDialect,
   "prompt_evt",
   { conversationId: "s-custom", workspaceDir: root, userMessage: "hello" },
   { home, git: noGit },
  );
  expect(promptRes.exitCode).toBe(0);
  expect(String((promptRes.stdout?.notices as string[])?.[0] ?? "")).toContain("local judge unavailable");

  // SessionStart also emits untrusted file notice once
  const startRes = await runHookInput(
   customDialect,
   "start_evt",
   { conversationId: "s-custom", workspaceDir: root },
   { home, git: noGit },
  );
  expect(startRes.exitCode).toBe(0);
  expect(String((startRes.stdout?.notices as string[])?.[0] ?? "")).toContain("untrusted project file(s)");
  expect(observedEvents).toEqual(["PostToolUse", "UserPromptSubmit", "SessionStart"]);
 });

 test("canInjectPrompt decoupled from canVetoPrompt suppresses prompt block/ask while delivering prompt inject and flows", async () => {
  writeFileSync(join(home, "p-block.md"), "---\non: prompt\nmatch: text~^forbid$\ndo: block\n---\nNo.\n");
  writeFileSync(join(home, "p-ask.md"), "---\non: prompt\nmatch: text~^askme$\ndo: ask\n---\nAsk.\n");
  writeFileSync(join(home, "p-inject.md"), "---\non: prompt\nmatch: text~^deploy\ndo: inject\n---\nCheck deploy.\n");
  writeFileSync(
   join(home, "p-flow.md"),
   [
    "---",
    "flow: 1",
    "start: prompt text~^forbid$",
    "---",
    "## facts",
    "ok: yes",
    "## step1",
    "when: ok=?",
    'act: cmd "echo ok"',
    "ok: => ok=yes",
    "Run echo ok.",
    "## fin",
    "when: ok=yes",
    "terminal: done",
    "Done.",
   ].join("\n") + "\n",
  );

  // Use hermes (promptVeto: "none") with canVetoPrompt: () => false, canInjectPrompt: (caps) => caps.promptVeto !== "unknown"
  const injectOnlyDialect: HookDialect = {
   ...makeNoBatchDialect(),
   host: "hermes",
   stateDir: "hermes",
   journalPrefix: "dev.reflex.hermes",
   canVetoPrompt: (caps) => caps.promptVeto === "hook-submit",
   canInjectPrompt: (caps) => caps.promptVeto !== "unknown",
   formatOutcome(outcome) {
    if (outcome.kind === "inject") return { exitCode: 0, stdout: { context: outcome.text } };
    if (outcome.kind === "block" || outcome.kind === "ask") return { exitCode: 2, stderr: outcome.reason };
    return { exitCode: 0 };
   },
  };

  // Block is suppressed (delivered: false) while flow still starts and injects
  const blk = await runHookInput(
   injectOnlyDialect,
   "UserPromptSubmit",
   { session_id: "s-inj-only", cwd: root, prompt: "forbid" },
   { home, git: noGit },
  );
  expect(blk.exitCode).toBe(0);
  expect(blk.stdout).toEqual({ context: 'Flow p-flow, step "step1": Run echo ok.' });

  // Ask is suppressed (delivered: false)
  const ask = await runHookInput(
   injectOnlyDialect,
   "UserPromptSubmit",
   { session_id: "s-inj-only", cwd: root, prompt: "askme" },
   { home, git: noGit },
  );
  expect(ask.exitCode).toBe(0);
  expect(ask.stdout).toBeUndefined();

  // Regular inject works
  const inj = await runHookInput(
   injectOnlyDialect,
   "UserPromptSubmit",
   { session_id: "s-inj-only", cwd: root, prompt: "deploy prod" },
   { home, git: noGit },
  );
  expect(inj).toEqual({ exitCode: 0, stdout: { context: "Check deploy." } });

  const fired = readLogs().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
  expect(fired.find((r) => r.reflex === "p-block")?.delivered).toBe(false);
  expect(fired.find((r) => r.reflex === "p-ask")?.delivered).toBe(false);
  expect(fired.find((r) => r.reflex === "p-inject")?.delivered).toBe(true);
 });

 test("deferToolInject buffers tool/result injects, flushes on PostInvocation or UserPromptSubmit, preserves across slash/block, and scopes by SessionEnd", async () => {
  writeFileSync(join(home, "tool-inj.md"), "---\non: tool\nmatch: tool~^edit$\ndo: inject\n---\nTool advice.\n");
  writeFileSync(join(home, "res-inj.md"), "---\non: result\nmatch: text~SAVED\ndo: inject\n---\nResult advice.\n");
  writeFileSync(join(home, "p-inj.md"), "---\non: prompt\nmatch: text~^next$\ndo: inject\n---\nPrompt advice.\n");
  writeFileSync(join(home, "p-blk.md"), "---\non: prompt\nmatch: text~^halt$\ndo: block\n---\nHalted.\n");

  const deferDialect: HookDialect = {
   ...makeNoBatchDialect(),
   host: "antigravity",
   stateDir: "antigravity",
   journalPrefix: "dev.reflex.antigravity",
   events: [...HOOK_EVENTS, "PostInvocation"],
   deferToolInject: true,
   canVetoPrompt: (caps) => caps.promptVeto === "hook-submit",
   canInjectPrompt: (caps) => caps.promptVeto === "hook-submit",
   formatOutcome(outcome) {
    if (outcome.kind === "inject") return { exitCode: 0, stdout: { event: outcome.event, text: outcome.text } };
    if (outcome.kind === "block") return { exitCode: 2, stderr: outcome.reason };
    return { exitCode: 0 };
   },
  };

  const types = journalTypes(deferDialect.journalPrefix);
  const call = (event: string, extra: Record<string, unknown>, session = "s-defer") =>
   runHookInput(deferDialect, event, { session_id: session, cwd: root, ...extra }, { home, git: noGit });

  // 1. PreToolUse + PostToolUse buffer deferInject and return noop
  expect(await call("PreToolUse", { tool_name: "replace_file_content", tool_input: { file_path: "a.ts" }, tool_use_id: "c1" })).toEqual({ exitCode: 0 });
  expect(await call("PostToolUse", { tool_name: "replace_file_content", tool_response: "SAVED", tool_use_id: "c1" })).toEqual({ exitCode: 0 });
  const jPath = journalPath(home, "s-defer", deferDialect.stateDir);
  expect(readDeferredInjects(readJournal(jPath), types)).toEqual(["Tool advice.", "Result advice."]);

  // 2. PostInvocation flushes deferred entries and writes deferFlush
  const postInv = await call("PostInvocation", {});
  expect(postInv).toEqual({
   exitCode: 0,
   stdout: { event: "PostInvocation", text: "Tool advice.\n\nResult advice." },
  });
  expect(readDeferredInjects(readJournal(jPath), types)).toEqual([]);
  expect(await call("PostInvocation", {})).toEqual({ exitCode: 0 });

  // 3. Slash command & blocked prompt preserve deferInject until next non-blocked non-slash prompt
  expect(await call("UserPromptSubmit", { prompt: "start turn 2" })).toEqual({ exitCode: 0 });
  expect(await call("PreToolUse", { tool_name: "replace_file_content", tool_input: { file_path: "b.ts" }, tool_use_id: "c2" })).toEqual({ exitCode: 0 });
  expect(await call("UserPromptSubmit", { prompt: "/help" })).toEqual({ exitCode: 0 });
  expect(readDeferredInjects(readJournal(jPath), types)).toEqual(["Tool advice."]);

  const blocked = await call("UserPromptSubmit", { prompt: "halt" });
  expect(blocked.exitCode).toBe(2);
  expect(readDeferredInjects(readJournal(jPath), types)).toEqual(["Tool advice."]);

  // UserPromptSubmit fallback flush prepends deferred before prompt inject
  const nextPrompt = await call("UserPromptSubmit", { prompt: "next" });
  expect(nextPrompt).toEqual({
   exitCode: 0,
   stdout: { event: "UserPromptSubmit", text: "Tool advice.\n\nPrompt advice." },
  });
  expect(readDeferredInjects(readJournal(jPath), types)).toEqual([]);

  // 4. SessionEnd scopes out unflushed deferInject from resumed segments
  expect(await call("PreToolUse", { tool_name: "replace_file_content", tool_input: { file_path: "c.ts" }, tool_use_id: "c3" })).toEqual({ exitCode: 0 });
  expect(readDeferredInjects(readJournal(jPath), types)).toEqual(["Tool advice."]);
  expect(await call("SessionEnd", {})).toEqual({ exitCode: 0 });
  expect(readDeferredInjects(readJournal(jPath), types)).toEqual([]);
  // Resumed session segment starts clean without leaking pre-SessionEnd deferred injects
  expect(await call("SessionStart", {})).toEqual({ exitCode: 0 });
  expect(await call("UserPromptSubmit", { prompt: "next" })).toEqual({
   exitCode: 0,
   stdout: { event: "UserPromptSubmit", text: "Prompt advice." },
  });
 });

 test("withAsyncLock serializes concurrent callers without blocking the event loop and recovers after throw", async () => {
  const lockTarget = join(home, "async-lock-test.jsonl");
  const events: string[] = [];
  let active = 0;
  let maxConcurrent = 0;

  const p1 = withAsyncLock(lockTarget, async () => {
   active++;
   maxConcurrent = Math.max(maxConcurrent, active);
   events.push("start-1");
   await new Promise((r) => setTimeout(r, 25));
   events.push("end-1");
   active--;
   return 1;
  });

  const p2 = withAsyncLock(lockTarget, async () => {
   active++;
   maxConcurrent = Math.max(maxConcurrent, active);
   events.push("start-2");
   await new Promise((r) => setTimeout(r, 10));
   events.push("end-2");
   active--;
   throw new Error("boom-2");
  });

  const p3 = withAsyncLock(lockTarget, async () => {
   active++;
   maxConcurrent = Math.max(maxConcurrent, active);
   events.push("start-3");
   await new Promise((r) => setTimeout(r, 5));
   events.push("end-3");
   active--;
   return 3;
  });

  const [r1, r2, r3] = await Promise.allSettled([p1, p2, p3]);
  expect(maxConcurrent).toBe(1);
  expect(events).toEqual(["start-1", "end-1", "start-2", "end-2", "start-3", "end-3"]);
  expect(r1).toEqual({ status: "fulfilled", value: 1 });
  expect(r2.status).toBe("rejected");
  expect(r3).toEqual({ status: "fulfilled", value: 3 });
 });

 test("src/hooks/config-fs.ts handles format detection, atomic writes, backups, and diffs including final-newline changes", () => {
  const rawCrlfBom = '\uFEFF{\r\n\t"a": 1\r\n}\r\n';
  const { body, fmt } = detectTextFormat(rawCrlfBom);
  expect(fmt).toEqual({ hasBom: true, eol: "\r\n", indent: "\t", trailingNewline: true });
  expect(JSON.parse(body)).toEqual({ a: 1 });
  expect(serializeJsonWithFormat({ a: 1 }, fmt)).toBe(rawCrlfBom);

  const dir = join(root, "cfg");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "test.json");
  assertSafeDir(dir);
  assertSafeFile(file);
  expect(checkNotSymlink(file)).toBeUndefined();

  atomicWriteBytes(file, Buffer.from('{"v":1}\n', "utf8"), 0o600);
  const bak = writeRawBackup(file, readFileSync(file), 0o600, () => 1_700_000_000_000);
  expect(existsSync(bak)).toBe(true);
  expect(filesDiffer(file, bak)).toBe(false);
  atomicWriteBytes(file, Buffer.from('{"v":2}\n', "utf8"), 0o600);
  expect(filesDiffer(file, bak)).toBe(true);
  expect(formatUnifiedDiff('{"v":1}\n', '{"v":2}\n', file)).toContain('-{"v":1}');

  // Final-newline changes are preserved and marked cleanly; identical inputs remain empty
  expect(formatUnifiedDiff("{}", "{}", file)).toBe("");
  const dropNl = formatUnifiedDiff("{}\n", "{}", file);
  expect(dropNl).toContain("-{}");
  expect(dropNl).toContain("+{}");
  expect(dropNl).toContain("\\ No newline at end of file");
  const addNl = formatUnifiedDiff("{}", "{}\n", file);
  expect(addNl).toContain("-{}\n\\ No newline at end of file\n+{}");
  const lineAndNoNl = formatUnifiedDiff("a\nb", "x\nb", file);
  expect(lineAndNoNl).toContain("-a\n+x\n b\n\\ No newline at end of file");
 });

 test("src/hooks/config-fs.ts refuses symlinked files", () => {
  const dir = join(root, "cfg-sym");
  mkdirSync(dir, { recursive: true });
  const outside = join(root, "outside.json");
  writeFileSync(outside, "{}", "utf8");
  const sym = join(dir, "sym.json");
  try {
   symlinkSync(outside, sym);
  } catch (err) {
   const code = (err as NodeJS.ErrnoException).code;
   if (code === "EPERM" || code === "EACCES" || code === "ENOSYS") return;
   throw err;
  }
  expect(() => assertSafeFile(sym)).toThrow(ConfigFsError);
  expect(checkNotSymlink(sym)?.code).toBe("SYMLINK_REFUSED");
 });

 test("src/hooks/cli.ts supports --host codex, rejects missing/unknown --host or bare hook, and tailors help per host", async () => {
  const origError = console.error;
  const stderrLines: string[] = [];
  console.error = (...args: unknown[]) => {
   stderrLines.push(args.map(String).join(" "));
  };
  try {
   expect(await hookCliMain(["--host", "codex", "--help"])).toBe(0);
   const codexHelp = stderrLines.at(-1) ?? "";
   expect(codexHelp).toContain("hooks-json");
   expect(codexHelp).toContain("plugin-json");

   expect(await hookCliMain(["--host", "hermes", "--help"])).toBe(0);
   const hermesHelp = stderrLines.at(-1) ?? "";
   expect(hermesHelp).not.toContain("hooks-json");
   expect(hermesHelp).not.toContain("plugin-json");

   expect(await hookCliMain(["--host=codex", "--help"])).toBe(0);
   expect(await hookCliMain(["--host"])).toBe(2);
   expect(await hookCliMain(["--host="])).toBe(2);
   expect(await hookCliMain(["--host", "--help"])).toBe(2);
   expect(await hookCliMain(["--host", "unknown-host", "status"])).toBe(2);
   expect(await hookCliMain(["--host", "codex", "unknown-subcmd"])).toBe(2);

   // Bare `hook` without an event name must exit 2 with usage before resolving providers
   expect(await hookCliMain(["--host", "codex", "hook"])).toBe(2);
   expect(await hookCliMain(["--host", "hermes", "hook"])).toBe(2);
  } finally {
   console.error = origError;
  }
 });

 test("test/hosts/shared-fixture.ts rules and flow load and pass E1-E7 checks with isolated env", () => {
  const sb = createTempSandbox("reflex-shared-fixture-");
  try {
   writeSharedFixture(sb.home);
   const loaded = loadReflexes({
    root: sb.repo,
    home: sb.home,
    userHome: sb.osHome,
    project: { key: projectKey(sb.repo), root: sb.repo },
    isTrusted: () => true,
   });
   expect(loaded.errors).toEqual([]);
   expect(loaded.reflexes).toHaveLength(7);
   expect(loaded.flows).toHaveLength(1);
   expect(checkFlow(loaded.flows[0]!).errors).toEqual([]);
   const env = sb.env();
   expect(env.ANTIGRAVITY_CONFIG_DIR).toBe(sb.antigravityDir);
   expect(env.HERMES_HOME).toBe(sb.hermesDir);
   expect(env.OPENCLAW_STATE_DIR).toBe(sb.openclawDir);
   expect(env.OPENCLAW_HOME).toBe(sb.osHome);
   expect(env.GEMINI_CONFIG).toBe(sb.antigravityDir);
   expect(env.GEMINI_CONFIG_DIR).toBe(sb.antigravityDir);
  } finally {
   sb.cleanup();
  }
 });

 test("reflexHome and resolveOsHome respect env.HOME/USERPROFILE and preserve whitespace in explicit REFLEX_HOME", () => {
  const customHome = join(root, "custom-os-home");
  const expectedOsHome = resolve(customHome);
  expect(resolveOsHome({ HOME: customHome, USERPROFILE: customHome })).toBe(expectedOsHome);
  expect(reflexHome({ HOME: customHome, USERPROFILE: customHome })).toBe(join(expectedOsHome, ".reflex"));
  const explicitReflex = join(root, "explicit-reflex");
  expect(reflexHome({ HOME: customHome, REFLEX_HOME: explicitReflex })).toBe(resolve(explicitReflex));
  const trailingSpaceReflex = join(root, "reflex data ");
  expect(reflexHome({ HOME: customHome, REFLEX_HOME: trailingSpaceReflex })).toBe(resolve(trailingSpaceReflex));
  expect(reflexHome({ HOME: customHome, REFLEX_HOME: "   " })).toBe(join(expectedOsHome, ".reflex"));
 });

 test("noticesOnPromptOnly defers stopped/untrusted/invalid notices from SessionStart to first UserPromptSubmit once", async () => {
  mkdirSync(join(root, ".reflex"), { recursive: true });
  writeFileSync(join(root, ".reflex", "untrusted.md"), "---\non: prompt\nmatch: foo\ndo: inject\n---\nUntrusted.\n");
  // Place invalid rule in project scope (separate budget from home) so invalid count is deterministic
  // across filesystems regardless of opendirSync order: 1 parse error + 1 home aggregate-bytes cap error.
  writeFileSync(join(root, ".reflex", "bad.md"), "---\non: invalid-event\nmatch: x\ndo: inject\n---\nInvalid.\n");
  // Trigger rule loading cap (`stopped: ["home"]`) by exceeding 4 MiB total read bytes in home
  const pad = "x".repeat(64 * 1024 - 128);
  for (let i = 0; i < 66; i++) {
   writeFileSync(
    join(home, `r-${String(i).padStart(2, "0")}.md`),
    `---\non: tool\nmatch: command~^never-${i}$\ndo: inject\n---\n${pad}\n`,
   );
  }

  const promptOnlyDialect: HookDialect = {
   ...makeNoBatchDialect(),
   host: "hermes",
   stateDir: "hermes",
   journalPrefix: "dev.reflex.hermes",
   noticesOnPromptOnly: true,
   canVetoPrompt: () => false,
   canInjectPrompt: (caps) => caps.promptVeto !== "unknown",
   formatOutcome(outcome, takeNotices, event) {
    if (event !== "UserPromptSubmit") return { exitCode: 0 };
    const fresh = takeNotices();
    const parts = [...fresh, ...(outcome.kind === "inject" ? [outcome.text] : [])];
    return parts.length > 0 ? { exitCode: 0, stdout: { context: parts.join("\n\n") } } : { exitCode: 0 };
   },
  };

  // SessionStart must not emit notices on observer-only host
  const startRes = await runHookInput(
   promptOnlyDialect,
   "SessionStart",
   { session_id: "s-notices-prompt", cwd: root },
   { home, git: noGit },
  );
  expect(startRes).toEqual({ exitCode: 0 });

  // First UserPromptSubmit surfaces stopped + untrusted + invalid notices once
  const firstPrompt = await runHookInput(
   promptOnlyDialect,
   "UserPromptSubmit",
   { session_id: "s-notices-prompt", cwd: root, prompt: "hello" },
   { home, git: noGit },
  );
  expect(firstPrompt.exitCode).toBe(0);
  const ctx = String(firstPrompt.stdout?.context ?? "");
  expect(ctx).toContain("rule loading stopped at a cap (home)");
  expect(ctx).toContain("1 untrusted project file(s)");
  expect(ctx).toContain("2 invalid rule file(s)");

  // Second UserPromptSubmit does not repeat already-seen notices
  const secondPrompt = await runHookInput(
   promptOnlyDialect,
   "UserPromptSubmit",
   { session_id: "s-notices-prompt", cwd: root, prompt: "hello again" },
   { home, git: noGit },
  );
  expect(secondPrompt).toEqual({ exitCode: 0 });
 });

 test("veto-only prompt host does not mark flow step delivered before an injectable event", async () => {
  writeFileSync(
   join(home, "p-flow.md"),
   [
    "---",
    "flow: 1",
    "start: prompt text~^go$",
    "---",
    "## facts",
    "ok: yes",
    "## step1",
    "when: ok=?",
    'act: cmd "echo ok"',
    "ok: => ok=yes",
    "Run echo ok.",
    "## fin",
    "when: ok=yes",
    "terminal: done",
    "Done.",
   ].join("\n") + "\n",
  );
  const vetoOnlyPromptDialect: HookDialect = {
   ...makeNoBatchDialect(),
   canVetoPrompt: () => true,
   canInjectPrompt: () => false,
   formatOutcome(outcome) {
    if (outcome.kind === "inject") return { exitCode: 0, stdout: { event: outcome.event, text: outcome.text } };
    if (outcome.kind === "block") return { exitCode: 2, stderr: outcome.reason };
    return { exitCode: 0 };
   },
  };
  const promptRes = await runHookInput(
   vetoOnlyPromptDialect,
   "UserPromptSubmit",
   { session_id: "s-veto-only", cwd: root, prompt: "go" },
   { home, git: noGit },
  );
  expect(promptRes).toEqual({ exitCode: 0 });

  // Later injectable PreToolUse must still receive the flow step text
  const toolRes = await runHookInput(
   vetoOnlyPromptDialect,
   "PreToolUse",
   { session_id: "s-veto-only", cwd: root, tool_name: "bash", tool_input: { command: "echo hi" }, tool_use_id: "t1" },
   { home, git: noGit },
  );
  expect(toolRes).toEqual({
   exitCode: 0,
   stdout: { event: "PreToolUse", text: 'Flow p-flow, step "step1": Run echo ok.' },
  });
 });

 test("inject-only host keeps independent prompt injections when a non-enforceable block or ask also matches", async () => {
  writeFileSync(join(home, "p-block.md"), "---\non: prompt\nmatch: text~^deploy\ndo: block\n---\nNo deploy.\n");
  writeFileSync(join(home, "p-ask.md"), "---\non: prompt\nmatch: text~^release\ndo: ask\n---\nConfirm release.\n");
  writeFileSync(join(home, "p-inj.md"), "---\non: prompt\nmatch: text~^(?:deploy|release)\ndo: inject\n---\nChecklist first.\n");
  const injectOnlyDialect: HookDialect = {
   ...makeNoBatchDialect(),
   host: "hermes",
   stateDir: "hermes",
   journalPrefix: "dev.reflex.hermes",
   canVetoPrompt: () => false,
   canInjectPrompt: () => true,
   formatOutcome(outcome) {
    if (outcome.kind === "inject") return { exitCode: 0, stdout: { context: outcome.text } };
    return { exitCode: 0 };
   },
  };

  const withBlock = await runHookInput(
   injectOnlyDialect,
   "UserPromptSubmit",
   { session_id: "s-inj-coexist", cwd: root, prompt: "deploy prod" },
   { home, git: noGit },
  );
  expect(withBlock).toEqual({ exitCode: 0, stdout: { context: "Checklist first." } });

  const withAsk = await runHookInput(
   injectOnlyDialect,
   "UserPromptSubmit",
   { session_id: "s-inj-coexist", cwd: root, prompt: "release prod" },
   { home, git: noGit },
  );
  expect(withAsk).toEqual({ exitCode: 0, stdout: { context: "Checklist first." } });

  const fired = readLogs().filter((r): r is Extract<LogRow, { kind: "fired" }> => r.kind === "fired");
  expect(fired.find((r) => r.reflex === "p-block")?.delivered).toBe(false);
  expect(fired.find((r) => r.reflex === "p-ask")?.delivered).toBe(false);
  expect(fired.filter((r) => r.reflex === "p-inj" && r.delivered)).toHaveLength(2);
 });

 test("beforeBlock runs on provider-marked blocks selected after a static block is exempted", async () => {
  writeFileSync(join(home, "a-static.md"), "---\non: tool\nmatch: command~^cp a b$\ndo: block\n---\nStatic block A.\n");
  writeFileSync(join(home, "b-provider.md"), "---\non: tool\nmatch: command~^never-match$\ndo: block\n---\nProvider block B.\n");
  const dialect = makeNoBatchDialect();

  // Case 1: both A and provider-marked B are exempted -> call proceeds
  const checked1: string[] = [];
  const provExemptBoth: HostProvider = {
   id: "exempt-both",
   blockForTool(rule, signal) {
    return rule.id === "b-provider" && signal.fields.command === "cp a b";
   },
   async beforeBlock(rule) {
    checked1.push(rule.id);
    return true;
   },
  };
  const res1 = await runHookInput(
   dialect,
   "PreToolUse",
   { session_id: "s-chain-1", cwd: root, tool_name: "bash", tool_input: { command: "cp a b" }, tool_use_id: "c1" },
   { home, git: noGit, providers: [provExemptBoth] },
  );
  expect(res1).toEqual({ exitCode: 0 });
  expect(checked1).toEqual(["a-static", "b-provider"]);

  // Case 2: A is exempted, provider-marked B is NOT exempted -> refused by B only
  const checked2: string[] = [];
  const provRefuseB: HostProvider = {
   id: "refuse-b",
   blockForTool(rule, signal) {
    return rule.id === "b-provider" && signal.fields.command === "cp a b";
   },
   async beforeBlock(rule) {
    checked2.push(rule.id);
    return rule.id === "a-static";
   },
  };
  const res2 = await runHookInput(
   dialect,
   "PreToolUse",
   { session_id: "s-chain-2", cwd: root, tool_name: "bash", tool_input: { command: "cp a b" }, tool_use_id: "c2" },
   { home, git: noGit, providers: [provRefuseB] },
  );
  expect(res2.exitCode).toBe(2);
  expect(String(res2.stderr ?? "")).toContain("Provider block B.");
  expect(String(res2.stderr ?? "")).not.toContain("Static block A.");
  expect(checked2).toEqual(["a-static", "b-provider"]);
 });

 test("provider-selected blockForTool honors runtime kind, model, and env metadata", async () => {
  writeFileSync(
   join(home, "scoped-block.md"),
   "---\non: tool\nwhen: kind:worker, model~^claude, env:ci\nmatch: command~^never-match$\ndo: block\n---\nScoped provider block.\n",
  );
  const dialect = makeNoBatchDialect();
  const provider: HostProvider = {
   id: "scoped-prov",
   blockForTool: () => true,
  };
  const prevEnv = process.env.REFLEX_ENV;
  process.env.REFLEX_ENV = "ci";
  try {
   const blocked = await runHookInput(
    dialect,
    "PreToolUse",
    { session_id: "s-meta-match", cwd: root, model: "claude-sonnet-4", tool_name: "bash", tool_input: { command: "echo hi" }, tool_use_id: "m1" },
    { home, git: noGit, kind: "worker", providers: [provider] },
   );
   expect(blocked.exitCode).toBe(2);
   expect(String(blocked.stderr ?? "")).toContain("Scoped provider block.");

   const mismatch = await runHookInput(
    dialect,
    "PreToolUse",
    { session_id: "s-meta-miss", cwd: root, model: "gpt-5", tool_name: "bash", tool_input: { command: "echo hi" }, tool_use_id: "m2" },
    { home, git: noGit, kind: "worker", providers: [provider] },
   );
   expect(mismatch).toEqual({ exitCode: 0 });
  } finally {
   if (prevEnv === undefined) delete process.env.REFLEX_ENV;
   else process.env.REFLEX_ENV = prevEnv;
  }
 });

 test("deferred flush commits only after formatOutcome succeeds and records delivery/spend only on emit", async () => {
  writeFileSync(join(home, "once-tool.md"), "---\non: tool\nmatch: tool~^edit$\ndo: inject\nonce: session\n---\nOnce tool advice.\n");
  writeFileSync(join(home, "once-res.md"), "---\non: result\nmatch: text~DONE\ndo: inject\nonce: session\n---\nOnce result advice.\n");

  let failFormat = false;
  const deferDialect: HookDialect = {
   ...makeNoBatchDialect(),
   host: "antigravity",
   stateDir: "antigravity",
   journalPrefix: "dev.reflex.antigravity",
   events: [...HOOK_EVENTS, "PostInvocation"],
   deferToolInject: true,
   canVetoPrompt: (caps) => caps.promptVeto === "hook-submit",
   canInjectPrompt: (caps) => caps.promptVeto === "hook-submit",
   formatOutcome(outcome) {
    if (outcome.kind === "inject" && failFormat) throw new Error("formatter boom");
    if (outcome.kind === "inject") return { exitCode: 0, stdout: { event: outcome.event, text: outcome.text } };
    return { exitCode: 0 };
   },
  };
  const types = journalTypes(deferDialect.journalPrefix);

  // Session 1: queued injects dropped at SessionEnd must NOT record delivered: true or spend once:session
  await runHookInput(deferDialect, "PreToolUse", { session_id: "s-unflushed", cwd: root, tool_name: "replace_file_content", tool_input: { file_path: "a.ts" }, tool_use_id: "u1" }, { home, git: noGit });
  // Second call while queued must not queue a duplicate (once:session reserved while pending)
  await runHookInput(deferDialect, "PreToolUse", { session_id: "s-unflushed", cwd: root, tool_name: "replace_file_content", tool_input: { file_path: "b.ts" }, tool_use_id: "u2" }, { home, git: noGit });
  await runHookInput(deferDialect, "PostToolUse", { session_id: "s-unflushed", cwd: root, tool_name: "replace_file_content", tool_response: "DONE", tool_use_id: "u1" }, { home, git: noGit });
  const jUnflushed = journalPath(home, "s-unflushed", deferDialect.stateDir);
  expect(readDeferredInjects(readJournal(jUnflushed), types)).toEqual(["Once tool advice.", "Once result advice."]);
  expect(readJournal(jUnflushed).some((e) => e.customType === "dev.reflex.spent")).toBe(false);
  expect(readLogs().some((r) => r.kind === "fired" && r.delivered === true)).toBe(false);
  await runHookInput(deferDialect, "SessionEnd", { session_id: "s-unflushed", cwd: root }, { home, git: noGit });
  expect(readLogs().some((r) => r.kind === "fired" && r.delivered === true)).toBe(false);
  expect(readJournal(jUnflushed).some((e) => e.customType === "dev.reflex.spent")).toBe(false);

  // Session 2: formatOutcome throw on PostInvocation & UserPromptSubmit must preserve queue until formatting succeeds
  await runHookInput(deferDialect, "PreToolUse", { session_id: "s-retry-flush", cwd: root, tool_name: "replace_file_content", tool_input: { file_path: "c.ts" }, tool_use_id: "f1" }, { home, git: noGit });
  const jRetry = journalPath(home, "s-retry-flush", deferDialect.stateDir);
  failFormat = true;
  expect(await runHookInput(deferDialect, "PostInvocation", { session_id: "s-retry-flush", cwd: root }, { home, git: noGit })).toEqual({ exitCode: 0 });
  expect(readDeferredInjects(readJournal(jRetry), types)).toEqual(["Once tool advice."]);
  expect(await runHookInput(deferDialect, "UserPromptSubmit", { session_id: "s-retry-flush", cwd: root, prompt: "hello" }, { home, git: noGit })).toEqual({ exitCode: 0 });
  expect(readDeferredInjects(readJournal(jRetry), types)).toEqual(["Once tool advice."]);
  expect(readJournal(jRetry).some((e) => e.customType === "dev.reflex.spent")).toBe(false);

  failFormat = false;
  const emitted = await runHookInput(deferDialect, "PostInvocation", { session_id: "s-retry-flush", cwd: root }, { home, git: noGit });
  expect(emitted).toEqual({ exitCode: 0, stdout: { event: "PostInvocation", text: "Once tool advice." } });
  expect(readDeferredInjects(readJournal(jRetry), types)).toEqual([]);
  expect(readJournal(jRetry).some((e) => e.customType === "dev.reflex.spent")).toBe(true);
  expect(readLogs().filter((r) => r.kind === "fired" && r.reflex === "once-tool" && r.delivered)).toHaveLength(1);
 });

 test("aborting signal during observeExternalFlows cancels prompt and stop without mutating state", async () => {
  writeFileSync(
   join(home, "ext-flow.md"),
   [
    "---",
    "flow: 1",
    "start: prompt text~^start$",
    "---",
    "## facts",
    "done: yes",
    "## work",
    "when: done=?",
    'act: cmd "echo work"',
    "ok: => done=yes",
    "Do the work.",
    "## fin",
    "when: done=yes",
    "terminal: done",
    "Done.",
   ].join("\n") + "\n",
  );
  const dialect = makeNoBatchDialect();

  // Prompt cancellation during observeExternalFlows must not render/mark stepText
  const ac1 = new AbortController();
  const abortingProvider: HostProvider = {
   id: "abort-obs",
   async observeExternalFlow() {
    ac1.abort();
    return undefined;
   },
  };
  const abortedPrompt = await runHookInput(
   dialect,
   "UserPromptSubmit",
   { session_id: "s-abort-prompt", cwd: root, prompt: "start" },
   { home, git: noGit, signal: ac1.signal, providers: [abortingProvider] },
  );
  expect(abortedPrompt).toEqual({ exitCode: 0 });
  // Because stepText() was not called after abort, a subsequent un-aborted event still sees step1 un-injected
  const nextTool = await runHookInput(
   dialect,
   "PreToolUse",
   { session_id: "s-abort-prompt", cwd: root, tool_name: "bash", tool_input: { command: "echo hi" }, tool_use_id: "a1" },
   { home, git: noGit },
  );
  expect(String((nextTool.stdout?.hookSpecificOutput as Record<string, unknown>)?.additionalContext ?? "")).toContain('Flow ext-flow, step "work": Do the work.');

  // Stop cancellation during observeExternalFlows must not spend a stop refusal attempt
  const ac2 = new AbortController();
  const abortStopProvider: HostProvider = {
   id: "abort-stop",
   async observeExternalFlow() {
    ac2.abort();
    return undefined;
   },
  };
  const abortedStop = await runHookInput(
   dialect,
   "Stop",
   { session_id: "s-abort-prompt", cwd: root, last_assistant_message: "stopping" },
   { home, git: noGit, signal: ac2.signal, providers: [abortStopProvider] },
  );
  expect(abortedStop).toEqual({ exitCode: 0 });
  const snapBefore = readJournal(journalPath(home, "s-abort-prompt", dialect.stateDir))
   .filter((e) => e.customType === "dev.reflex.flowstop");
  expect(snapBefore).toHaveLength(0);
 });

 test("SubagentStop blocks on first stop_hook_active=false and returns noop when stop_hook_active=true", async () => {
  writeFileSync(
   join(home, "sub-stop-a.md"),
   "---\non: stop\nmatch: text~finish\ndo: block\nonce: session\n---\nComplete checklist A first.\n",
  );
  writeFileSync(
   join(home, "sub-stop-b.md"),
   "---\non: stop\nmatch: text~finish\ndo: block\nonce: session\n---\nComplete checklist B first.\n",
  );
  const first = await runHookInput(
   claudeCodeDialect,
   "SubagentStop",
   { session_id: "s-sub-active", agent_id: "ag-1", cwd: root, last_assistant_message: "finish now", stop_hook_active: false },
   { home, git: noGit },
  );
  expect(first.stdout?.decision).toBe("block");

  const repeated = await runHookInput(
   claudeCodeDialect,
   "SubagentStop",
   { session_id: "s-sub-active", agent_id: "ag-1", cwd: root, last_assistant_message: "finish now", stop_hook_active: true },
   { home, git: noGit },
  );
  expect(repeated.exitCode).toBe(0);
  expect(repeated.stdout).toBeUndefined();
 });
});
