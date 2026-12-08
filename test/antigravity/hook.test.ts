import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ANTIGRAVITY_HOOK_EVENTS,
  ANTIGRAVITY_TOOL_INPUT_OPTIONS,
  antigravityDialect,
  antigravityHome,
  antigravityHooksJson,
  antigravityHooksPath,
  antigravityLocalPluginDir,
  antigravityPluginDir,
  antigravityPluginManifest,
  antigravityPluginManifestPath,
  formatAntigravityHookCommand,
  HOST,
  installAntigravityPlugin,
  installedAntigravityScript,
  installedScript,
  journalDays,
  pausedFlag,
  runAntigravityHook,
  runAntigravityInput,
  sweepJournals,
  uninstallAntigravityPlugin,
} from "../../src/antigravity/index.ts";
import { hostProfile } from "../../src/core/hosts.ts";
import { journalPath, journalTypes, readJournal } from "../../src/hooks/journal.ts";
import { extractResultText, extractToolFields } from "../../src/hooks/tools.ts";
import { trustHashes } from "../../src/loop/index.ts";
import { sha256 } from "../../src/core/index.ts";
import type { LogRow } from "../../src/types.ts";
import { createTempSandbox, writeSharedFixture, type TempSandbox } from "../hosts/shared-fixture.ts";

const sandboxes: TempSandbox[] = [];
const realEnv = { ...process.env };

let canLinkDir = false;
{
  const probe = mkdtempSync(join(tmpdir(), "reflex-ag-dirprobe-"));
  try {
    symlinkSync(probe, `${probe}-link`, process.platform === "win32" ? "junction" : "dir");
    canLinkDir = true;
  } catch {
    // directory symlinks unavailable on this platform/privilege level
  } finally {
    rmSync(`${probe}-link`, { recursive: true, force: true });
    rmSync(probe, { recursive: true, force: true });
  }
}

let canLinkFile = false;
{
  const probe = mkdtempSync(join(tmpdir(), "reflex-ag-fileprobe-"));
  try {
    const f = join(probe, "f");
    writeFileSync(f, "x");
    symlinkSync(f, `${f}-link`);
    canLinkFile = true;
  } catch {
    // file symlinks unavailable without Developer Mode / elevation on Windows
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

function snapshotPath(p: string): { exists: boolean; mtimeMs?: number; entries?: string[] } {
  if (!existsSync(p)) return { exists: false };
  const st = statSync(p);
  return {
    exists: true,
    mtimeMs: st.mtimeMs,
    entries: st.isDirectory() ? readdirSync(p).sort() : undefined,
  };
}

const sentinel = createTempSandbox("reflex-antigravity-sentinel-");
sandboxes.push(sentinel);
const sentinelGeminiPluginPath = join(sentinel.osHome, ".gemini", "config", "plugins", "reflex");
const sentinelReflexHomePath = sentinel.home;
const initialSentinelGeminiSnapshot = snapshotPath(sentinelGeminiPluginPath);
const initialSentinelReflexSnapshot = snapshotPath(sentinelReflexHomePath);

let sb: TempSandbox;
let home = "";
let repo = "";

beforeEach(() => {
  sb = createTempSandbox("reflex-antigravity-test-");
  sandboxes.push(sb);
  home = sb.home;
  repo = sb.repo;
  const isolated = sb.env({
    GEMINI_CONFIG: sb.antigravityDir,
    GEMINI_CONFIG_DIR: sb.antigravityDir,
  });
  for (const k of Object.keys(isolated)) {
    process.env[k] = isolated[k];
  }
});

afterAll(() => {
  for (const k of Object.keys(realEnv)) {
    process.env[k] = realEnv[k];
  }
  for (const k of Object.keys(process.env)) {
    if (!(k in realEnv)) delete process.env[k];
  }
  expect(snapshotPath(sentinelGeminiPluginPath)).toEqual(initialSentinelGeminiSnapshot);
  expect(snapshotPath(sentinelReflexHomePath)).toEqual(initialSentinelReflexSnapshot);
  for (const s of sandboxes) s.cleanup();
});

const noGit = () => undefined;

const writeRule = (rel: string, front: string, body: string, dir = home): string => {
  const p = join(dir, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  const text = `---\n${front}\n---\n${body}\n`;
  writeFileSync(p, text, "utf8");
  return text;
};

const invoke = (
  event: string,
  extra: Record<string, unknown> = {},
  conversationId = "ag-s1",
) =>
  runAntigravityHook(
    event,
    JSON.stringify({ conversationId, workspacePaths: [repo], ...extra }),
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

describe("antigravity tool aliases & protojson normalization", () => {
  test("maps all canonical Antigravity tool aliases and camelCase protojson args", () => {
    const opts = antigravityDialect.toolInputOptions;
    expect(opts).toEqual(ANTIGRAVITY_TOOL_INPUT_OPTIONS);

    expect(extractToolFields(HOST, "run_command", { CommandLine: "pnpm test" }, opts)).toEqual({
      tool: "bash",
      command: "pnpm test",
    });
    expect(extractToolFields(HOST, "view_file", { AbsolutePath: "src/index.ts" }, opts)).toEqual({
      tool: "read",
      path: "src/index.ts",
    });
    expect(extractToolFields(HOST, "read_file", { Path: "src/index.ts" }, opts)).toEqual({
      tool: "read",
      path: "src/index.ts",
    });
    expect(
      extractToolFields(HOST, "write_to_file", { TargetFile: "src/a.ts", CodeContent: "export const a = 1;" }, opts),
    ).toEqual({
      tool: "write",
      path: "src/a.ts",
      content: "export const a = 1;",
    });
    expect(
      extractToolFields(HOST, "write_file", { Path: "src/a.ts", Content: "export const a = 1;", Overwrite: true }, opts),
    ).toEqual({
      tool: "write",
      path: "src/a.ts",
      content: "export const a = 1;",
    });
    expect(
      extractToolFields(
        HOST,
        "replace_file_content",
        { TargetFile: "src/a.ts", ReplacementContent: "export const a = 2;" },
        opts,
      ),
    ).toEqual({
      tool: "edit",
      path: "src/a.ts",
      content: "export const a = 2;",
    });
    expect(
      extractToolFields(
        HOST,
        "edit_file",
        { Path: "src/a.ts", Target: "old", Replacement: "export const a = 2;" },
        opts,
      ),
    ).toEqual({
      tool: "edit",
      path: "src/a.ts",
      content: "export const a = 2;",
    });
    expect(
      extractToolFields(HOST, "multi_replace_file_content", { TargetFile: "src/b.ts" }, opts),
    ).toEqual({
      tool: "edit",
      path: "src/b.ts",
    });
    expect(extractToolFields(HOST, "list_dir", { DirectoryPath: "src" }, opts)).toEqual({
      tool: "read",
      path: "src",
    });
    expect(extractToolFields(HOST, "find_by_name", { SearchDirectory: "test" }, opts)).toEqual({
      tool: "find",
      path: "test",
    });
    expect(extractToolFields(HOST, "grep_search", { SearchPath: "src" }, opts)).toEqual({
      tool: "grep",
      path: "src",
    });
    expect(extractToolFields(HOST, "invoke_subagent", { Prompt: "verify tests" }, opts)).toEqual({
      tool: "task",
      content: "verify tests",
    });
    expect(extractToolFields(HOST, "__proto__", { CommandLine: "x" }, opts)).toEqual({
      tool: "__proto__",
      command: "x",
    });
  });

  test("extractResultText handles empty PostToolUse omitted stdout safely", () => {
    expect(extractResultText(HOST, "run_command", {})).toEqual({ text: "{}", flowText: "{}" });
    expect(extractResultText(HOST, "replace_file_content", {})).toEqual({ text: "{}", flowText: "{}" });
  });
});

describe("antigravity shared-fixture contract suite", () => {
  test("shared fixture: all 7 rules and verify.md flow across all 6 Antigravity events", async () => {
    writeSharedFixture(home);

    // 1. PreInvocation: prompt-inject + prompt-block + slash bypass
    const pInject = await invoke("PreInvocation", {
      lastUserInput: "deploy production",
      model: "gemini-2.5-pro",
      transcriptPath: "/tmp/ag-transcript.json",
    });
    expect(pInject).toEqual({
      exitCode: 0,
      stdout: { injectSteps: [{ ephemeralMessage: "Check release checklist before deploying." }] },
    });

    const pSlash = await invoke("PreInvocation", { lastUserInput: "/forbid-prompt" });
    expect(pSlash).toEqual({ exitCode: 0 });

    const pBlock = await invoke("PreInvocation", { lastUserInput: "forbid-prompt" });
    expect(pBlock).toEqual({
      exitCode: 0,
      stdout: {
        injectSteps: [{ errorMessage: { userMessage: "This prompt is forbidden.\n— reflex user/prompt-block" } }],
        terminationBehavior: "terminate",
      },
    });

    // 2. PreToolUse: block-npm (with unless exception)
    const npmBlock = await invoke("PreToolUse", {
      toolCall: { name: "run_command", args: { CommandLine: "npm install left-pad" } },
      stepIdx: 0,
    });
    expect(npmBlock).toEqual({
      exitCode: 0,
      stdout: { decision: "deny", reason: "Use pnpm instead of npm or npx.\n— reflex user/block-npm" },
    });

    const npmVersion = await invoke("PreToolUse", {
      toolCall: { name: "run_command", args: { CommandLine: "npm --version" } },
      stepIdx: 1,
    });
    expect(npmVersion).toEqual({ exitCode: 0 });

    // 3. PreToolUse: ask-rm + PostToolUse rejection (no override) vs approval (override)
    const ask1 = await invoke("PreToolUse", {
      toolCall: { name: "run_command", args: { CommandLine: "rm -rf dist" } },
      stepIdx: 2,
    });
    expect(ask1).toEqual({
      exitCode: 0,
      stdout: { decision: "ask", reason: "Confirm recursive deletion.\n— reflex user/ask-rm" },
    });
    const rej = await invoke("PostToolUse", {
      toolCall: { name: "run_command", args: { CommandLine: "rm -rf dist" } },
      stepIdx: 2,
      rejected: true,
    });
    expect(rej).toEqual({ exitCode: 0 });
    expect(readLogs().filter((r) => r.kind === "override")).toHaveLength(0);

    const ask2 = await invoke("PreToolUse", {
      toolCall: { name: "run_command", args: { CommandLine: "rm -rf build" } },
      stepIdx: 3,
    });
    expect(ask2).toEqual({
      exitCode: 0,
      stdout: { decision: "ask", reason: "Confirm recursive deletion.\n— reflex user/ask-rm" },
    });
    const approved = await invoke("PostToolUse", {
      toolCall: { name: "run_command", args: { CommandLine: "rm -rf build" } },
      stepIdx: 3,
    });
    expect(approved).toEqual({ exitCode: 0 });
    expect(readLogs().filter((r) => r.kind === "override")).toHaveLength(1);

    // 4. PreToolUse: inject-edit + verify.md flow deferred to PostInvocation
    const editPre = await invoke("PreToolUse", {
      toolCall: { name: "replace_file_content", args: { TargetFile: "src/app.ts" } },
      stepIdx: 4,
    });
    expect(editPre).toEqual({ exitCode: 0 });
    const editPost = await invoke("PostToolUse", {
      toolCall: { name: "replace_file_content", args: { TargetFile: "src/app.ts" } },
      stepIdx: 4,
    });
    expect(editPost).toEqual({ exitCode: 0 });

    const flush1 = await invoke("PostInvocation", {});
    expect(flush1).toEqual({
      exitCode: 0,
      stdout: {
        injectSteps: [
          {
            ephemeralMessage:
              'Keep edits minimal and covered by tests.\n\nFlow verify, step "run-tests": Run pnpm test after editing src/.',
          },
        ],
      },
    });
    // Second PostInvocation has nothing left to flush.
    expect(await invoke("PostInvocation", {})).toEqual({ exitCode: 0 });

    // 5. Stop: blocked by both stop-block.md and active verify flow
    const stop1 = await invoke("Stop", {
      lastAssistantMessage: "Work is UNFINISHED",
      stopHookActive: false,
    });
    expect(stop1).toEqual({
      exitCode: 0,
      stdout: { decision: "continue", reason: "Finish pending work before stopping.\n— reflex user/stop-block" },
    });

    // Next Stop has stop-block spent (once: session), so verify flow blocks Stop.
    const stop2 = await invoke("Stop", {
      lastAssistantMessage: "Work is UNFINISHED",
      stopHookActive: false,
    });
    expect(stop2.exitCode).toBe(0);
    expect(stop2.stdout?.decision).toBe("continue");
    expect(String(stop2.stdout?.reason ?? "")).toContain('Flow verify is at step "run-tests"');

    // 6. PostToolUse error flag triggers result-err.md (omitted stdout, buffered to PostInvocation)
    const errPost = await invoke("PostToolUse", {
      toolCall: { name: "view_file", args: { AbsolutePath: "src/missing.ts" } },
      stepIdx: 5,
      error: "ENOENT: file does not exist",
    });
    expect(errPost).toEqual({ exitCode: 0 });
    const flushErr = await invoke("PostInvocation", {});
    expect(flushErr).toEqual({
      exitCode: 0,
      stdout: {
        injectSteps: [{ ephemeralMessage: "Verify the file path exists before retrying." }],
      },
    });

    // 7. Complete verify flow via pnpm test (PostToolUse has empty stdout, ok: => tested=yes still settles!)
    expect(
      await invoke("PreToolUse", {
        toolCall: { name: "run_command", args: { CommandLine: "pnpm test" } },
        stepIdx: 6,
      }),
    ).toEqual({ exitCode: 0 });
    expect(
      await invoke("PostToolUse", {
        toolCall: { name: "run_command", args: { CommandLine: "pnpm test" } },
        stepIdx: 6,
      }),
    ).toEqual({ exitCode: 0 });
    expect(await invoke("PostInvocation", {})).toEqual({
      exitCode: 0,
      stdout: {
        injectSteps: [{ ephemeralMessage: 'Flow verify, step "done": Verified with pnpm test.' }],
      },
    });
    expect(await invoke("Stop", { lastAssistantMessage: "All tests pass.", stopHookActive: false })).toEqual({
      exitCode: 0,
    });
  });

  test("deferred PreToolUse injects fall back to next non-slash PreInvocation if PostInvocation did not run", async () => {
    writeSharedFixture(home, { includeFlows: false, ruleIds: ["inject-edit.md", "prompt-inject.md", "prompt-block.md"] });

    expect(
      await invoke("PreToolUse", {
        toolCall: { name: "replace_file_content", args: { TargetFile: "src/util.ts" } },
        stepIdx: 0,
      }),
    ).toEqual({ exitCode: 0 });

    // Slash command does not consume deferred injects.
    expect(await invoke("PreInvocation", { lastUserInput: "/status" })).toEqual({ exitCode: 0 });

    // Blocked PreInvocation terminates without flushing deferred injects.
    const blocked = await invoke("PreInvocation", { lastUserInput: "forbid-prompt" });
    expect(blocked.stdout?.terminationBehavior).toBe("terminate");

    // Next normal PreInvocation flushes deferred inject prepended before prompt inject.
    expect(await invoke("PreInvocation", { lastUserInput: "deploy now" })).toEqual({
      exitCode: 0,
      stdout: {
        injectSteps: [
          {
            ephemeralMessage:
              "Keep edits minimal and covered by tests.\n\nCheck release checklist before deploying.",
          },
        ],
      },
    });
  });
});

describe("antigravity notices, lifecycle, subagents & edge-case matrix (SPEC §7.3)", () => {
  test("SessionStart notices, sweepJournals, and notice consumption rules", async () => {
    writeRule("untrusted.md", "on: prompt\nmatch: never\ndo: inject", "Untrusted.", join(repo, ".reflex"));
    writeRule("bad.md", "on: invalid_ev\nmatch: x\ndo: inject", "Bad.");

    const stale = journalPath(home, "stale-ag", "antigravity");
    mkdirSync(join(stale, ".."), { recursive: true });
    writeFileSync(stale, '{"type":"custom","customType":"dev.reflex.antigravity.start"}\n');
    const oldTime = new Date(Date.now() - 20 * 86_400_000);
    utimesSync(stale, oldTime, oldTime);
    writeFileSync(join(home, "config.json"), JSON.stringify({ antigravityJournalDays: 5 }));
    expect(journalDays(home)).toBe(5);

    const first = await invoke("SessionStart", { model: "gemini-2.5-pro" });
    expect(first.exitCode).toBe(0);
    const msg = String(
      (first.stdout?.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }>)?.[0]?.systemMessage
        ?.systemMessage ?? "",
    );
    expect(msg).toContain("1 untrusted project file(s)");
    expect(msg).toContain("reflex trust");
    expect(msg).toContain("1 invalid rule file(s)");
    expect(existsSync(stale)).toBe(false);

    // Second SessionStart does not repeat already-seen notices.
    expect(await invoke("SessionStart", {})).toEqual({ exitCode: 0 });
    expect(sweepJournals(home, journalPath(home, "ag-s1", "antigravity"), 5)).toEqual([]);

    const sessRow = readLogs().find((r): r is Extract<LogRow, { kind: "session" }> => r.kind === "session");
    expect(sessRow?.host).toBe("antigravity");

    // PreToolUse / PostToolUse / Stop / PreInvocation terminate never consume unseen notices.
    const home2 = createTempSandbox("reflex-ag-notices-");
    sandboxes.push(home2);
    writeFileSync(join(home2.home, "config.json"), JSON.stringify({ llmJudgeEnabled: true }));
    writeFileSync(
      join(home2.home, "blk.md"),
      "---\non: prompt\nmatch: text~^halt$\ndo: block\n---\nHalted.\n",
    );
    const opts2 = { home: home2.home, git: noGit };
    const pre = await runAntigravityHook(
      "PreToolUse",
      JSON.stringify({ conversationId: "n1", workspacePaths: [home2.repo], toolCall: { name: "view_file", args: {} }, stepIdx: 0 }),
      opts2,
    );
    expect(pre).toEqual({ exitCode: 0 });
    const term = await runAntigravityHook(
      "PreInvocation",
      JSON.stringify({ conversationId: "n1", workspacePaths: [home2.repo], lastUserInput: "halt" }),
      opts2,
    );
    expect(term.stdout?.terminationBehavior).toBe("terminate");
    const stopRes = await runAntigravityHook(
      "Stop",
      JSON.stringify({ conversationId: "n1", workspacePaths: [home2.repo], lastAssistantMessage: "ok" }),
      opts2,
    );
    expect(stopRes).toEqual({ exitCode: 0 });
    const types = journalTypes(antigravityDialect.journalPrefix);
    expect(readJournal(journalPath(home2.home, "n1", "antigravity")).some((e) => e.customType === types.notice)).toBe(false);

    const postInv = await runAntigravityHook(
      "PostInvocation",
      JSON.stringify({ conversationId: "n1", workspacePaths: [home2.repo] }),
      opts2,
    );
    expect(postInv.exitCode).toBe(0);
    expect(
      (postInv.stdout?.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }>)?.[0]?.systemMessage
        ?.systemMessage,
    ).toContain("local judge unavailable");
  });

  test("subagent isolation vs main agent object and Stop inject/stopHookActive", async () => {
    writeRule("sub-only.md", "on: tool\nwhen: sub\nmatch: tool~^bash$\ndo: block", "No subagent bash.");
    writeRule("stop-inj.md", "on: stop\nmatch: text~CHECK\ndo: inject", "Check diff before final.");

    // agent: { kind: "main" } does NOT trigger when: sub
    const mainRes = await invoke("PreToolUse", {
      agent: { kind: "main", id: "main-1" },
      toolCall: { name: "run_command", args: { CommandLine: "ls" } },
      stepIdx: 0,
    }, "ag-main");
    expect(mainRes).toEqual({ exitCode: 0 });
    expect(existsSync(journalPath(home, "ag-main", "antigravity"))).toBe(true);
    expect(existsSync(journalPath(home, "ag-main:main-1", "antigravity"))).toBe(false);

    // agent: { kind: "sub", id: "worker-1" } isolates journal & activates when: sub
    const subRes = await invoke("PreToolUse", {
      agent: { kind: "sub", id: "worker-1" },
      toolCall: { name: "run_command", args: { CommandLine: "ls" } },
      stepIdx: 1,
    }, "ag-main");
    expect(subRes).toEqual({
      exitCode: 0,
      stdout: { decision: "deny", reason: "No subagent bash.\n— reflex user/sub-only" },
    });
    expect(existsSync(journalPath(home, "ag-main:worker-1", "antigravity"))).toBe(true);

    // Stop inject -> decision: "continue", suppressed on stopHookActive: true or continuationActive: true
    const stopInj = await invoke("Stop", { lastAssistantMessage: "CHECK", stopHookActive: false }, "ag-stop");
    expect(stopInj).toEqual({
      exitCode: 0,
      stdout: { decision: "continue", reason: "Check diff before final." },
    });
    await invoke("PreInvocation", { lastUserInput: "next" }, "ag-stop");
    const stopActive = await invoke("Stop", { lastAssistantMessage: "CHECK", stopHookActive: true }, "ag-stop");
    expect(stopActive).toEqual({ exitCode: 0 });
    await invoke("PreInvocation", { lastUserInput: "next2" }, "ag-stop");
    const stopCont = await invoke("Stop", { lastAssistantMessage: "CHECK", continuationActive: true }, "ag-stop");
    expect(stopCont).toEqual({ exitCode: 0 });

    // modelName and toolCall.id fallback match live Antigravity CLI payloads
    writeRule("model-write.md", "on: tool\nwhen: model~gemini-4\nmatch: tool~^write$,path_glob:src/**,content~hello\ndo: block", "No gemini-4 write.");
    const mwRes = await invoke(
      "PreToolUse",
      {
        modelName: "gemini-4-neon-high",
        toolCall: { id: "call_w1", name: "write_file", args: { Path: "src/hi.ts", Content: "hello" } },
      },
      "ag-model",
    );
    expect(mwRes).toEqual({
      exitCode: 0,
      stdout: { decision: "deny", reason: "No gemini-4 write.\n— reflex user/model-write" },
    });
    expect(readLogs().some((r) => r.kind === "tool" && r.tool === "write" && r.call === "call_w1")).toBe(true);
  });

  test("uninitialized/untrusted projects, malformed events, oversized payloads, version skew & unknown events", async () => {
    // Uninitialized project (no .reflex dir, no home rules) never blocks or errors.
    expect(
      await invoke("PreToolUse", {
        toolCall: { name: "run_command", args: { CommandLine: "echo ok" } },
        stepIdx: 0,
      }, "uninit"),
    ).toEqual({ exitCode: 0 });

    // Untrusted project rule never blocks (only SessionStart notices).
    const untrustedBody = writeRule("pblk.md", "on: tool\nmatch: tool~^bash$\ndo: block", "Untrusted block.", join(repo, ".reflex"));
    expect(
      await invoke("PreToolUse", {
        toolCall: { name: "run_command", args: { CommandLine: "echo ok" } },
        stepIdx: 0,
      }, "untrusted-s"),
    ).toEqual({ exitCode: 0 });

    // Once trusted, it blocks.
    trustHashes(home, [sha256(untrustedBody)]);
    expect(
      await invoke("PreToolUse", {
        toolCall: { name: "run_command", args: { CommandLine: "echo ok" } },
        stepIdx: 1,
      }, "trusted-s"),
    ).toEqual({
      exitCode: 0,
      stdout: { decision: "deny", reason: "Untrusted block.\n— reflex project/pblk" },
    });

    // Unknown/future events and extra keys fail open cleanly.
    for (const ev of ["FutureAntigravityEvent", "SessionEnd", "PostToolBatch"]) {
      expect(
        await runAntigravityHook(
          ev,
          JSON.stringify({ conversationId: "u1", workspacePaths: [repo], futureField: { nested: true } }),
          { home, git: noGit },
        ),
      ).toEqual({ exitCode: 0 });
    }

    // Malformed JSON, missing fields, wrong field types, and oversized payloads (>20k) never throw.
    for (const bad of [
      "",
      "{bad",
      "[]",
      "{}",
      JSON.stringify({ conversationId: "u1" }),
      JSON.stringify({ workspacePaths: [repo] }),
      JSON.stringify({ conversationId: "u1", workspacePaths: [123, ""] }),
    ]) {
      expect(await runAntigravityHook("PreToolUse", bad, { home, git: noGit })).toEqual({ exitCode: 0 });
    }

    // Wrong field types, oversized payloads (>20k), and missing optional fields never throw.
    const cleanSb = createTempSandbox("reflex-ag-malformed-");
    sandboxes.push(cleanSb);
    writeRule("cmd-only.md", "on: tool\nmatch: tool~^bash$,command~needle\ndo: block", "Matched needle.", cleanSb.home);

    expect(
      await runAntigravityInput(
        "PreToolUse",
        {
          conversationId: "bad-types",
          workspacePaths: [cleanSb.repo],
          toolCall: { name: "run_command", args: "not-an-object" },
        },
        { home: cleanSb.home, git: noGit },
      ),
    ).toEqual({ exitCode: 0 });

    const hugeCommand = "echo " + "x".repeat(30_000) + " needle";
    expect(
      await runAntigravityHook(
        "PreToolUse",
        JSON.stringify({
          conversationId: "oversized",
          workspacePaths: [cleanSb.repo],
          toolCall: { name: "run_command", args: { CommandLine: hugeCommand } },
          stepIdx: 0,
        }),
        { home: cleanSb.home, git: noGit },
      ),
    ).toEqual({ exitCode: 0 });

    // Missing optional fields degrade cleanly across all events.
    expect(await runAntigravityHook("SessionStart", JSON.stringify({ conversationId: "opt", workspacePaths: [cleanSb.repo] }), { home: cleanSb.home, git: noGit })).toEqual({ exitCode: 0 });
    expect(await runAntigravityHook("PreInvocation", JSON.stringify({ conversationId: "opt", workspacePaths: [cleanSb.repo] }), { home: cleanSb.home, git: noGit })).toEqual({ exitCode: 0 });
    expect(await runAntigravityHook("PostToolUse", JSON.stringify({ conversationId: "opt", workspacePaths: [cleanSb.repo] }), { home: cleanSb.home, git: noGit })).toEqual({ exitCode: 0 });
    expect(await runAntigravityHook("PostInvocation", JSON.stringify({ conversationId: "opt", workspacePaths: [cleanSb.repo] }), { home: cleanSb.home, git: noGit })).toEqual({ exitCode: 0 });
    expect(await runAntigravityHook("Stop", JSON.stringify({ conversationId: "opt", workspacePaths: [cleanSb.repo] }), { home: cleanSb.home, git: noGit })).toEqual({ exitCode: 0 });

    // Version skew: REFLEX_HOST_VERSION older/newer/malformed still resolves "*" contract cleanly.
    const prevVer = process.env.REFLEX_HOST_VERSION;
    try {
      for (const ver of ["0.0.1", "99.0.0", "v1-dev"]) {
        process.env.REFLEX_HOST_VERSION = ver;
        const caps = hostProfile(HOST);
        expect(caps.promptVeto).toBe("hook-submit");
        expect(caps.errorFlags).toBe("hook-result");
        expect(caps.stopTiming).toBe("main-final");
        expect(
          await invoke("PreToolUse", { toolCall: { name: "run_command", args: { CommandLine: "echo skewed" } }, stepIdx: 99 }, `skew-${ver}`),
        ).toEqual({
          exitCode: 0,
          stdout: { decision: "deny", reason: "Untrusted block.\n— reflex project/pblk" },
        });
      }
    } finally {
      if (prevVer === undefined) delete process.env.REFLEX_HOST_VERSION;
      else process.env.REFLEX_HOST_VERSION = prevVer;
    }

    // Pause flag & REFLEX_PAUSED suppress enforcement.
    const prevPaused = process.env.REFLEX_PAUSED;
    try {
      process.env.REFLEX_PAUSED = "1";
      expect(
        await invoke("PreToolUse", { toolCall: { name: "run_command", args: { CommandLine: "echo env-paused" } } }, "paused-env"),
      ).toEqual({ exitCode: 0 });
    } finally {
      if (prevPaused === undefined) delete process.env.REFLEX_PAUSED;
      else process.env.REFLEX_PAUSED = prevPaused;
    }

    mkdirSync(join(pausedFlag(home), ".."), { recursive: true });
    writeFileSync(pausedFlag(home), "");
    expect(
      await invoke("PreToolUse", { toolCall: { name: "run_command", args: { CommandLine: "echo paused" } } }, "paused-s"),
    ).toEqual({ exitCode: 0 });
  });
});

describe("antigravity settings.ts installer & uninstaller", () => {
  test("antigravityHome uses env override and HOME/USERPROFILE safely, and formats POSIX/win32 hooks", () => {
    expect(antigravityHome({ ANTIGRAVITY_CONFIG_DIR: join(repo, "custom-ag") })).toBe(resolve(repo, "custom-ag"));
    expect(antigravityHome({ HOME: sb.osHome, USERPROFILE: sb.osHome })).toBe(
      join(resolve(sb.osHome), ".gemini", "config"),
    );
    expect(antigravityPluginDir(sb.antigravityDir)).toBe(join(resolve(sb.antigravityDir), "plugins", "reflex"));
    expect(antigravityLocalPluginDir(repo)).toBe(join(resolve(repo), ".agents", "plugins", "reflex"));
    expect(installedAntigravityScript(home)).toBe(installedScript(home));

    const posixCmd = formatAntigravityHookCommand("/opt/reflex/reflex-hook.js", "PreToolUse", "linux");
    expect(posixCmd).toBe("node '/opt/reflex/reflex-hook.js' --host antigravity hook PreToolUse");
    const posixDollarCmd = formatAntigravityHookCommand("/opt/$Archive/reflex-hook.js", "PreToolUse", "linux");
    expect(posixDollarCmd).toBe("node '/opt/$Archive/reflex-hook.js' --host antigravity hook PreToolUse");
    if (process.platform !== "win32") {
      // Verify POSIX /bin/sh delivers literal `$Archive` without shell variable expansion.
      const argProbe = spawnSync(
        "/bin/sh",
        ["-c", posixDollarCmd.replace(/^node /, `printf '%s\\n' `)],
        { encoding: "utf8", env: { ...process.env, Archive: "EXPANDED" } },
      );
      expect(argProbe.status).toBe(0);
      expect(argProbe.stdout.split("\n")[0]).toBe("/opt/$Archive/reflex-hook.js");
    }
    const winCmd = formatAntigravityHookCommand('C:\\Users\\a b\\reflex-hook.js', "PreToolUse", "win32");
    expect(winCmd).toBe('node "C:\\Users\\a b\\reflex-hook.js" --host antigravity hook PreToolUse');
    const winDollarCmd = formatAntigravityHookCommand('C:\\Users\\$Archive\\reflex-hook.js', "PreToolUse", "win32");
    expect(winDollarCmd).toBe('node "C:\\Users\\$Archive\\reflex-hook.js" --host antigravity hook PreToolUse');

    const parsedHooks = JSON.parse(antigravityHooksJson("/opt/reflex-hook.js", "linux")) as {
      reflex: Record<string, unknown[]>;
    };
    expect(Object.keys(parsedHooks.reflex)).toEqual([...ANTIGRAVITY_HOOK_EVENTS]);
    expect(parsedHooks.reflex.SessionStart).toEqual([
      { type: "command", command: "node '/opt/reflex-hook.js' --host antigravity hook SessionStart", timeout: 10 },
    ]);
    expect(parsedHooks.reflex.PreToolUse).toEqual([
      {
        matcher: "*",
        hooks: [
          { type: "command", command: "node '/opt/reflex-hook.js' --host antigravity hook PreToolUse", timeout: 10 },
        ],
      },
    ]);
    expect(parsedHooks.reflex.PostToolUse).toEqual([
      {
        matcher: "*",
        hooks: [
          { type: "command", command: "node '/opt/reflex-hook.js' --host antigravity hook PostToolUse", timeout: 10 },
        ],
      },
    ]);
  });

  test("global, local, and standalone installs are idempotent, preserve non-reflex keys & CRLF/BOM, and clean up on uninstall", () => {
    const script = join(home, "runtime", "reflex-hook.js");
    const fixedNow = () => new Date("2026-12-01T10:00:00.000Z");

    // 1. Dry run creates nothing.
    const dry = installAntigravityPlugin({ configDir: sb.antigravityDir, script, dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.changed).toBe(true);
    expect(dry.diff).toContain("--- /dev/null");
    expect(existsSync(antigravityPluginDir(sb.antigravityDir))).toBe(false);

    // 2. Global install (~/.gemini/config/plugins/reflex/) + idempotency.
    const g1 = installAntigravityPlugin({ configDir: sb.antigravityDir, script });
    expect(g1.ok).toBe(true);
    expect(g1.changed).toBe(true);
    const gDir = antigravityPluginDir(sb.antigravityDir);
    expect(JSON.parse(readFileSync(antigravityPluginManifestPath(gDir), "utf8"))).toEqual(antigravityPluginManifest());
    expect(existsSync(antigravityHooksPath(gDir))).toBe(true);
    expect(existsSync(join(gDir, "skills", "reflex", "SKILL.md"))).toBe(true);

    const g2 = installAntigravityPlugin({ configDir: sb.antigravityDir, script });
    expect(g2.ok).toBe(true);
    expect(g2.changed).toBe(false);
    expect(g2.eventsAffected).toEqual([]);

    // 3. Idempotent uninstall removes Reflex artifacts & empty dirs.
    const u1 = uninstallAntigravityPlugin({ configDir: sb.antigravityDir });
    expect(u1.ok).toBe(true);
    expect(u1.changed).toBe(true);
    expect(existsSync(gDir)).toBe(false);

    const u2 = uninstallAntigravityPlugin({ configDir: sb.antigravityDir });
    expect(u2.ok).toBe(true);
    expect(u2.changed).toBe(false);

    // 4. Local install (.agents/plugins/reflex/) preserves unrelated plugin & non-reflex hooks.json key + CRLF/BOM.
    const otherPlugin = join(repo, ".agents", "plugins", "other", "plugin.json");
    mkdirSync(join(otherPlugin, ".."), { recursive: true });
    writeFileSync(otherPlugin, '{"name":"other"}\n');

    const localDir = antigravityLocalPluginDir(repo);
    mkdirSync(localDir, { recursive: true });
    const existingHooks = '\uFEFF{\r\n  "other-plugin": {\r\n    "Stop": []\r\n  }\r\n}\r\n';
    writeFileSync(antigravityHooksPath(localDir), existingHooks, "utf8");

    const l1 = installAntigravityPlugin({ local: true, dir: repo, script, now: fixedNow });
    expect(l1.ok).toBe(true);
    expect(l1.changed).toBe(true);
    expect(l1.hooksBackupPath).toBe(join(localDir, "hooks.json.bak-2026-12-01T10-00-00-000Z"));
    const mergedHooksText = readFileSync(antigravityHooksPath(localDir), "utf8");
    expect(mergedHooksText.startsWith("\uFEFF")).toBe(true);
    expect(mergedHooksText).toContain("\r\n");

    const lu = uninstallAntigravityPlugin({ local: true, dir: repo, now: fixedNow });
    expect(lu.ok).toBe(true);
    expect(lu.changed).toBe(true);
    expect(existsSync(antigravityPluginManifestPath(localDir))).toBe(false);
    expect(existsSync(join(localDir, "skills"))).toBe(false);
    expect(JSON.parse(readFileSync(antigravityHooksPath(localDir), "utf8").replace(/^\uFEFF/, ""))).toEqual({
      "other-plugin": { Stop: [] },
    });
    expect(readFileSync(otherPlugin, "utf8")).toBe('{"name":"other"}\n');

    // 5. Standalone `--plugin --dir <out>` output passes `antigravity plugin validate --strict` if CLI exists.
    const standalone = installAntigravityPlugin({ dir: sb.out, script });
    expect(standalone.ok).toBe(true);
    expect(standalone.pluginDir).toBe(resolve(sb.out));
    expect(existsSync(join(sb.out, "plugin.json"))).toBe(true);
    expect(existsSync(join(sb.out, "hooks.json"))).toBe(true);

    const agEnv = sb.env({ GEMINI_CONFIG: sb.antigravityDir, GEMINI_CONFIG_DIR: sb.antigravityDir });
    const hasCli = spawnSync("antigravity", ["--version"], { encoding: "utf8", env: agEnv, timeout: 10_000 });
    if ((hasCli.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
      throw new Error("antigravity --version timed out after 10000ms");
    }
    if (hasCli.status === 0) {
      const val = spawnSync("antigravity", ["plugin", "validate", sb.out, "--strict", "--json"], {
        encoding: "utf8",
        env: agEnv,
        timeout: 15_000,
      });
      if ((val.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
        throw new Error("antigravity plugin validate timed out after 15000ms");
      }
      expect(val.status).toBe(0);
      const report = JSON.parse(val.stdout) as { components: { hooks: number; skills: number }; findings: Array<{ severity: string }> };
      expect(report.components.hooks).toBe(1);
      expect(report.components.skills).toBe(1);
      expect(report.findings.some((f) => f.severity === "error" || f.severity === "warning")).toBe(false);
    }
  });

  test("refuses symlinks (SYMLINK_REFUSED) and malformed existing JSON without backup or mutation", () => {
    const script = join(home, "runtime", "reflex-hook.js");

    if (canLinkFile) {
      // 1. Symlinked hooks.json fails closed without overwriting symlink target.
      const symOut = join(repo, "sym-hooks-out");
      mkdirSync(symOut, { recursive: true });
      const target = join(repo, "outside-target.json");
      writeFileSync(target, '{"keep":true}\n', "utf8");
      const symHooks = join(symOut, "hooks.json");
      symlinkSync(target, symHooks);

      const symRes = installAntigravityPlugin({ dir: symOut, script });
      expect(symRes.ok).toBe(false);
      expect(symRes.code).toBe("SYMLINK_REFUSED");
      expect(symRes.path).toBe(symHooks);
      expect(lstatSync(symHooks).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe('{"keep":true}\n');
      expect(existsSync(join(symOut, "plugin.json"))).toBe(false);

      const symUn = uninstallAntigravityPlugin({ dir: symOut });
      expect(symUn.ok).toBe(false);
      expect(symUn.code).toBe("SYMLINK_REFUSED");
      expect(symUn.path).toBe(symHooks);

      // 1b. Symlinked plugin.json reports plugin.json (not hooks.json) as the failing path.
      const symPluginOut = join(repo, "sym-plugin-out");
      mkdirSync(symPluginOut, { recursive: true });
      const symPlugin = join(symPluginOut, "plugin.json");
      symlinkSync(target, symPlugin);

      const symPluginIns = installAntigravityPlugin({ dir: symPluginOut, script });
      expect(symPluginIns.ok).toBe(false);
      expect(symPluginIns.code).toBe("SYMLINK_REFUSED");
      expect(symPluginIns.path).toBe(symPlugin);

      const symPluginUn = uninstallAntigravityPlugin({ dir: symPluginOut });
      expect(symPluginUn.ok).toBe(false);
      expect(symPluginUn.code).toBe("SYMLINK_REFUSED");
      expect(symPluginUn.path).toBe(symPlugin);
    }

    if (canLinkDir) {
      // 2. Symlinked plugin dir fails closed.
      const symDirParent = join(repo, "sym-dir-parent");
      const outsideDir = join(repo, "outside-dir");
      mkdirSync(join(symDirParent, "plugins"), { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      symlinkSync(outsideDir, join(symDirParent, "plugins", "reflex"), process.platform === "win32" ? "junction" : "dir");
      const symDirRes = installAntigravityPlugin({ configDir: symDirParent, script });
      expect(symDirRes.ok).toBe(false);
      expect(symDirRes.code).toBe("SYMLINK_REFUSED");
      expect(symDirRes.path).toBe(join(symDirParent, "plugins", "reflex"));
      expect(existsSync(join(outsideDir, "plugin.json"))).toBe(false);

      // 2b. Standalone --dir / pluginDir below a symlinked parent refuses both install and uninstall.
      const outsideRoot = join(repo, "outside-ancestry");
      mkdirSync(join(outsideRoot, "child"), { recursive: true });
      const symAncestor = join(repo, "sym-ancestor");
      symlinkSync(outsideRoot, symAncestor, process.platform === "win32" ? "junction" : "dir");
      const nestedUnderSym = join(symAncestor, "child");

      for (const opts of [{ dir: nestedUnderSym, script }, { pluginDir: nestedUnderSym, script }]) {
        const insAnc = installAntigravityPlugin(opts);
        expect(insAnc.ok).toBe(false);
        expect(insAnc.code).toBe("SYMLINK_REFUSED");
        expect(insAnc.path).toBe(symAncestor);

        const unAnc = uninstallAntigravityPlugin(opts);
        expect(unAnc.ok).toBe(false);
        expect(unAnc.code).toBe("SYMLINK_REFUSED");
        expect(unAnc.path).toBe(symAncestor);
      }
      expect(existsSync(join(outsideRoot, "child", "plugin.json"))).toBe(false);
    }

    // 3. Malformed plugin.json and hooks.json fail closed without backup or mutation.
    const badDir = join(repo, "malformed");
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, "plugin.json"), "{broken", "utf8");
    const badPlugin = installAntigravityPlugin({ dir: badDir, script });
    expect(badPlugin.ok).toBe(false);
    expect(badPlugin.code).toBe("MALFORMED_JSON");
    expect(badPlugin.path).toBe(join(badDir, "plugin.json"));
    expect(readFileSync(join(badDir, "plugin.json"), "utf8")).toBe("{broken");
    expect(readdirSync(badDir).filter((n) => n.includes(".bak-"))).toEqual([]);

    const badHooksDir = join(repo, "malformed-hooks");
    mkdirSync(badHooksDir, { recursive: true });
    writeFileSync(join(badHooksDir, "hooks.json"), '{"reflex":[]}', "utf8");
    const badHooks = installAntigravityPlugin({ dir: badHooksDir, script });
    expect(badHooks.ok).toBe(false);
    expect(badHooks.code).toBe("INVALID_HOOKS");
    expect(existsSync(join(badHooksDir, "plugin.json"))).toBe(false);

    const badUn = uninstallAntigravityPlugin({ dir: badHooksDir });
    expect(badUn.ok).toBe(false);
    expect(badUn.code).toBe("INVALID_HOOKS");
  });

  test("refuses overwriting another plugin's manifest, rolls back committed writes on partial failure, and returns READ_ERROR for unreadable SKILL.md", () => {
    const script = join(home, "runtime", "reflex-hook.js");

    // 1. Refuse overwriting another plugin's manifest during --plugin --dir preflight and real install.
    const otherPluginDir = join(repo, "team-tools-plugin");
    mkdirSync(otherPluginDir, { recursive: true });
    const otherManifest = JSON.stringify({ name: "team-tools", version: "1.2.3" }, null, 2) + "\n";
    writeFileSync(join(otherPluginDir, "plugin.json"), otherManifest, "utf8");

    const conflictDry = installAntigravityPlugin({ dir: otherPluginDir, script, dryRun: true });
    expect(conflictDry.ok).toBe(false);
    expect(conflictDry.code).toBe("PLUGIN_ERROR");
    expect(conflictDry.path).toBe(join(otherPluginDir, "plugin.json"));

    const conflictReal = installAntigravityPlugin({ dir: otherPluginDir, script });
    expect(conflictReal.ok).toBe(false);
    expect(conflictReal.code).toBe("PLUGIN_ERROR");
    expect(readFileSync(join(otherPluginDir, "plugin.json"), "utf8")).toBe(otherManifest);
    expect(existsSync(join(otherPluginDir, "hooks.json"))).toBe(false);
    expect(readdirSync(otherPluginDir).filter((f) => f.includes(".bak-"))).toEqual([]);

    // Upgrading an existing Reflex plugin manifest succeeds.
    const reflexUpgradeDir = join(repo, "reflex-upgrade");
    mkdirSync(reflexUpgradeDir, { recursive: true });
    writeFileSync(join(reflexUpgradeDir, "plugin.json"), '{"name":"reflex","version":"0.1.0"}\n', "utf8");
    const upgraded = installAntigravityPlugin({ dir: reflexUpgradeDir, script });
    expect(upgraded.ok).toBe(true);
    expect(upgraded.changed).toBe(true);
    expect(JSON.parse(readFileSync(join(reflexUpgradeDir, "plugin.json"), "utf8")).version).toBe("0.3.0");

    // 2. Partial write failure restores committed manifest/hooks (or keeps backups) instead of losing originals.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const partialDir = join(repo, "partial-write-fail");
      mkdirSync(join(partialDir, "skills"), { recursive: true });
      const origPlugin = '{"name":"reflex","version":"0.1.0"}\n';
      const origHooks = '{"other":{"Stop":[]}}\n';
      writeFileSync(join(partialDir, "plugin.json"), origPlugin, "utf8");
      writeFileSync(join(partialDir, "hooks.json"), origHooks, "utf8");
      const roSkillsDir = join(partialDir, "skills");
      chmodSync(roSkillsDir, 0o555);
      try {
        const failed = installAntigravityPlugin({ dir: partialDir, script });
        expect(failed.ok).toBe(false);
        expect(failed.code).toBe("WRITE_ERROR");
        // Committed manifest & hooks were rolled back cleanly to their original contents.
        expect(readFileSync(join(partialDir, "plugin.json"), "utf8")).toBe(origPlugin);
        expect(readFileSync(join(partialDir, "hooks.json"), "utf8")).toBe(origHooks);
      } finally {
        chmodSync(roSkillsDir, 0o755);
      }

      // 3. Unreadable SKILL.md returns structured READ_ERROR with skill path before removing any files.
      const unreadableDir = join(repo, "unreadable-skill");
      const insOk = installAntigravityPlugin({ dir: unreadableDir, script });
      expect(insOk.ok).toBe(true);
      const skillFile = join(unreadableDir, "skills", "reflex", "SKILL.md");
      chmodSync(skillFile, 0o000);
      try {
        const dryFail = uninstallAntigravityPlugin({ dir: unreadableDir, dryRun: true });
        expect(dryFail.ok).toBe(false);
        expect(dryFail.code).toBe("READ_ERROR");
        expect(dryFail.path).toBe(skillFile);

        const realFail = uninstallAntigravityPlugin({ dir: unreadableDir });
        expect(realFail.ok).toBe(false);
        expect(realFail.code).toBe("READ_ERROR");
        expect(realFail.path).toBe(skillFile);
        expect(existsSync(join(unreadableDir, "plugin.json"))).toBe(true);
        expect(existsSync(join(unreadableDir, "hooks.json"))).toBe(true);
      } finally {
        chmodSync(skillFile, 0o644);
      }
    }
  });

  test("env-only install/uninstall respects GEMINI_CONFIG, HOME/USERPROFILE, and REFLEX_HOME without touching sentinel home", () => {
    const beforeGemini = snapshotPath(sentinelGeminiPluginPath);
    const beforeReflex = snapshotPath(sentinelReflexHomePath);

    // (b) antigravityHome resolves via env.HOME (never fallback sentinel) and honors precedence
    expect(antigravityHome({ HOME: sb.osHome })).toBe(join(resolve(sb.osHome), ".gemini", "config"));
    expect(antigravityHome({ HOME: sb.osHome })).not.toBe(join(resolve(sentinel.osHome), ".gemini", "config"));
    expect(antigravityHome({ HOME: sb.osHome, GEMINI_CONFIG: join(repo, "gem-cfg") })).toBe(resolve(repo, "gem-cfg"));
    expect(
      antigravityHome({
        HOME: sb.osHome,
        GEMINI_CONFIG: join(repo, "gem-cfg"),
        GEMINI_CONFIG_DIR: join(repo, "gem-cfg-dir"),
      }),
    ).toBe(resolve(repo, "gem-cfg"));
    expect(
      antigravityHome({
        HOME: sb.osHome,
        GEMINI_CONFIG_DIR: join(repo, "gem-cfg-dir"),
      }),
    ).toBe(resolve(repo, "gem-cfg-dir"));

    // (a) env-only installAntigravityPlugin / uninstallAntigravityPlugin (no explicit configDir/dir/pluginDir/script)
    const geminiTmp = join(repo, "gemini-tmp");
    const envOnly: NodeJS.ProcessEnv = {
      HOME: sb.osHome,
      USERPROFILE: sb.osHome,
      GEMINI_CONFIG: geminiTmp,
      REFLEX_HOME: sb.home,
    };

    const installed = installAntigravityPlugin({ env: envOnly });
    expect(installed.ok).toBe(true);
    expect(installed.changed).toBe(true);
    const expectedPluginDir = join(resolve(geminiTmp), "plugins", "reflex");
    expect(installed.pluginDir).toBe(expectedPluginDir);
    expect(existsSync(join(expectedPluginDir, "plugin.json"))).toBe(true);
    expect(existsSync(join(expectedPluginDir, "hooks.json"))).toBe(true);

    const hooksDoc = JSON.parse(readFileSync(join(expectedPluginDir, "hooks.json"), "utf8")) as {
      reflex: { SessionStart: Array<{ command: string }> };
    };
    const expectedScript = join(resolve(sb.home), "runtime", "reflex-hook.js");
    expect(hooksDoc.reflex.SessionStart[0]?.command).toContain(expectedScript);

    const uninstalled = uninstallAntigravityPlugin({ env: envOnly });
    expect(uninstalled.ok).toBe(true);
    expect(uninstalled.changed).toBe(true);
    expect(existsSync(expectedPluginDir)).toBe(false);

    // Also verify HOME-only fallback (no GEMINI_CONFIG / REFLEX_HOME) stays inside sb.osHome
    const homeOnlyEnv: NodeJS.ProcessEnv = { HOME: sb.osHome, USERPROFILE: sb.osHome };
    const homeOnlyIns = installAntigravityPlugin({ env: homeOnlyEnv });
    expect(homeOnlyIns.ok).toBe(true);
    expect(homeOnlyIns.pluginDir).toBe(join(resolve(sb.osHome), ".gemini", "config", "plugins", "reflex"));
    const homeOnlyHooks = JSON.parse(readFileSync(homeOnlyIns.hooksPath, "utf8")) as {
      reflex: { SessionStart: Array<{ command: string }> };
    };
    expect(homeOnlyHooks.reflex.SessionStart[0]?.command).toContain(
      join(resolve(sb.osHome), ".reflex", "runtime", "reflex-hook.js"),
    );
    expect(uninstallAntigravityPlugin({ env: homeOnlyEnv }).ok).toBe(true);

    // (c) Protected sentinel home paths remain completely untouched
    expect(snapshotPath(sentinelGeminiPluginPath)).toEqual(beforeGemini);
    expect(snapshotPath(sentinelReflexHomePath)).toEqual(beforeReflex);
  });
});
