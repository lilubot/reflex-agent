import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  HERMES_HOOK_EVENTS,
  hermesDialect,
  hermesHome,
  hermesPluginDir,
  hermesPluginPython,
  hermesPluginYaml,
  HOST,
  installHermesPlugin,
  installedHermesScript,
  installedScript,
  journalDays,
  pausedFlag,
  runHermesHook,
  sweepJournals,
  uninstallHermesPlugin,
} from "../../src/hermes/index.ts";
import { HERMES_BRIDGE_TIMEOUT_SECONDS } from "../../src/hermes/settings.ts";
import { MAX_PROVIDER_TIMEOUT_MS } from "../../src/hooks/providers.ts";
import { journalPath, journalTypes, readDeferredInjects, readJournal } from "../../src/hooks/journal.ts";
import { extractResultText, extractToolFields } from "../../src/hooks/tools.ts";
import type { LogRow } from "../../src/types.ts";
import { createTempSandbox, writeSharedFixture, type TempSandbox } from "../hosts/shared-fixture.ts";

const REPO = join(import.meta.dir, "..", "..");

const realEnv = { ...process.env };
let sentinel: TempSandbox;
let sb: TempSandbox;
let home = "";
let root = "";

beforeAll(() => {
  sentinel = createTempSandbox("reflex-hermes-sentinel-");
  process.env.HOME = sentinel.osHome;
  process.env.USERPROFILE = sentinel.osHome;
  process.env.REFLEX_HOME = sentinel.home;
  process.env.HERMES_HOME = sentinel.hermesDir;
  delete process.env.REFLEX_PAUSED;
});

afterAll(() => {
  for (const k of [
    "HOME",
    "USERPROFILE",
    "REFLEX_HOME",
    "HERMES_HOME",
    "REFLEX_PAUSED",
    "REFLEX_KIND",
    "REFLEX_ENV",
    "REFLEX_MODEL",
    "REFLEX_HOST_VERSION",
  ] as const) {
    if (realEnv[k] === undefined) delete process.env[k];
    else process.env[k] = realEnv[k];
  }
  sentinel.cleanup();
});

beforeEach(() => {
  sb = createTempSandbox("reflex-hermes-test-");
  home = sb.home;
  root = sb.repo;
});

afterEach(() => {
  sb.cleanup();
});

const noGit = () => undefined;

const invoke = (event: string, extra: Record<string, unknown> = {}, session = "hm-1") =>
  runHermesHook(event, JSON.stringify({ session_id: session, cwd: root, ...extra }), { home, git: noGit });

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

function findPython(): string | undefined {
  for (const cmd of ["python3", "python"]) {
    const res = spawnSync(cmd, ["--version"], { encoding: "utf8", timeout: 5_000 });
    if (res.status === 0 && /Python 3\./.test(`${res.stdout}${res.stderr}`)) {
      return cmd;
    }
  }
  return undefined;
}

describe("hermes tool aliasing and result normalization", () => {
  test("aliases terminal, read_file, write_file, patch, search_files, delegate_task and canonical input keys", () => {
    const opts = hermesDialect.toolInputOptions;
    expect(extractToolFields(HOST, "terminal", { command: "ls -la" }, opts)).toEqual({
      tool: "bash",
      command: "ls -la",
    });
    expect(extractToolFields(HOST, "terminal", { cmd: "pnpm test" }, opts)).toEqual({
      tool: "bash",
      command: "pnpm test",
    });
    expect(extractToolFields(HOST, "read_file", { file_path: "src/a.ts" }, opts)).toEqual({
      tool: "read",
      path: "src/a.ts",
    });
    expect(extractToolFields(HOST, "write_file", { path: "src/b.ts", content: "hi" }, opts)).toEqual({
      tool: "write",
      path: "src/b.ts",
      content: "hi",
    });
    expect(extractToolFields(HOST, "patch", { target: "src/c.ts", patch: "+x" }, opts)).toEqual({
      tool: "edit",
      path: "src/c.ts",
      content: "+x",
    });
    expect(extractToolFields(HOST, "patch", { path: "src/d.ts", new_string: "y" }, opts)).toEqual({
      tool: "edit",
      path: "src/d.ts",
      content: "y",
    });
    expect(extractToolFields(HOST, "search_files", { path: "src" }, opts)).toEqual({
      tool: "grep",
      path: "src",
    });
    expect(extractToolFields(HOST, "delegate_task", { prompt: "audit repo" }, opts)).toEqual({
      tool: "task",
      content: "audit repo",
    });
    expect(extractToolFields(HOST, "toString", null, opts)).toEqual({ tool: "toString" });
    expect(extractToolFields(HOST, "__proto__", { cmd: "x" }, opts)).toEqual({ tool: "__proto__", command: "x" });
  });

  test("extractResultText separates stdout/stderr for terminal and strips write/patch bodies", () => {
    expect(extractResultText(HOST, "terminal", { stdout: "ok", stderr: "warn" })).toEqual({
      text: "ok\nwarn",
      flowText: "ok",
    });
    const patchRes = extractResultText(HOST, "patch", {
      filePath: "src/a.ts",
      type: "update",
      content: "SECRET_CONTENT",
      patch: "SECRET_PATCH",
    });
    expect(patchRes.text).toBe('{"filePath":"src/a.ts","type":"update"}');
    expect(patchRes.text).not.toContain("SECRET_");
  });
});

describe("hermes contract suite over shared-fixture.ts", () => {
  test("on_session_start logs host: hermes, sweeps stale journals, and never consumes notices", async () => {
    writeSharedFixture(home);
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ llmJudgeEnabled: true, llmJudgeLocalUrl: "", llmJudgeModel: "", hermesJournalDays: 5 }),
    );
    expect(journalDays(home)).toBe(5);

    const stale = journalPath(home, "stale-hm", "hermes");
    mkdirSync(join(stale, ".."), { recursive: true });
    writeFileSync(stale, '{"type":"custom","customType":"dev.reflex.hermes.start"}\n');
    const oldTime = new Date(Date.now() - 10 * 86_400_000);
    utimesSync(stale, oldTime, oldTime);

    const start = await invoke("on_session_start", { model: "claude-sonnet-4" });
    expect(start).toEqual({ exitCode: 0 });
    expect(existsSync(stale)).toBe(false);
    expect(sweepJournals(home, journalPath(home, "hm-1", "hermes"), 5)).toEqual([]);

    const sessRow = readLogs().find((r): r is Extract<LogRow, { kind: "session" }> => r.kind === "session");
    expect(sessRow?.host).toBe("hermes");

    const types = journalTypes(hermesDialect.journalPrefix);
    const entriesAfterStart = readJournal(journalPath(home, "hm-1", "hermes"));
    expect(entriesAfterStart.some((e) => e.customType === types.notice)).toBe(false);

    // Notices surface once on pre_llm_call via { context }
    const prompt1 = await invoke("pre_llm_call", { user_message: "hello" });
    expect(prompt1.exitCode).toBe(0);
    expect(String(prompt1.stdout?.context ?? "")).toContain("local judge unavailable");

    const prompt2 = await invoke("pre_llm_call", { user_message: "hello again" });
    expect(prompt2).toEqual({ exitCode: 0 });
  });

  test("pre_llm_call is inject-only (suppresses block/ask), handles slash bypass, and flushes deferred injects", async () => {
    writeSharedFixture(home);

    // prompt-block.md is suppressed (promptVeto: "none") and logged with delivered: false
    const blkSuppressed = await invoke("pre_llm_call", { user_message: "forbid-prompt" });
    expect(blkSuppressed).toEqual({ exitCode: 0 });
    expect(readLogs().filter((r) => r.kind === "fired" && r.reflex === "prompt-block")).toEqual([
      expect.objectContaining({ delivered: false, action: "block" }),
    ]);

    // prompt-inject.md delivers via { context }
    const inj = await invoke("pre_llm_call", { user_message: "deploy prod" });
    expect(inj).toEqual({
      exitCode: 0,
      stdout: { context: "Check release checklist before deploying." },
    });

    // pre_tool_call inject-edit.md + verify.md flow start defer to next pre_llm_call
    const toolInj = await invoke("pre_tool_call", {
      tool_name: "patch",
      args: { target: "src/app.ts", patch: "+1" },
      tool_call_id: "tc-edit-1",
    });
    expect(toolInj).toEqual({ exitCode: 0 });

    const types = journalTypes(hermesDialect.journalPrefix);
    expect(readDeferredInjects(readJournal(journalPath(home, "hm-1", "hermes")), types)).toEqual([
      'Keep edits minimal and covered by tests.\n\nFlow verify, step "run-tests": Run pnpm test after editing src/.',
    ]);

    // Slash command preserves deferred injects without flushing
    const slash = await invoke("pre_llm_call", { user_message: "/deploy prod" });
    expect(slash).toEqual({ exitCode: 0 });
    expect(readDeferredInjects(readJournal(journalPath(home, "hm-1", "hermes")), types)).toHaveLength(1);

    // Next non-slash pre_llm_call flushes deferred injects combined with prompt inject
    const flushed = await invoke("pre_llm_call", { user_message: "deploy next" });
    expect(flushed).toEqual({
      exitCode: 0,
      stdout: {
        context:
          'Keep edits minimal and covered by tests.\n\nFlow verify, step "run-tests": Run pnpm test after editing src/.\n\nCheck release checklist before deploying.',
      },
    });
    expect(readDeferredInjects(readJournal(journalPath(home, "hm-1", "hermes")), types)).toEqual([]);
  });

  test("pre_tool_call blocks npm, allows unless npm --version, and fails closed on ask without persisting ask", async () => {
    writeSharedFixture(home);

    const blocked = await invoke("pre_tool_call", {
      tool_name: "terminal",
      args: { command: "npm install left-pad" },
      tool_call_id: "tc-npm",
    });
    expect(blocked).toEqual({
      exitCode: 0,
      stdout: {
        action: "block",
        message: "Use pnpm instead of npm or npx.\n— reflex user/block-npm",
      },
    });

    const allowed = await invoke("pre_tool_call", {
      tool_name: "terminal",
      args: { cmd: "npm --version" },
      tool_call_id: "tc-ver",
    });
    expect(allowed).toEqual({ exitCode: 0 });

    const ask = await invoke("pre_tool_call", {
      tool_name: "terminal",
      args: { command: "rm -rf build" },
      tool_call_id: "tc-rm",
    });
    expect(ask).toEqual({
      exitCode: 0,
      stdout: {
        action: "block",
        message: "Confirm recursive deletion.\n(needs confirmation, no UI)\n— reflex user/ask-rm",
      },
    });

    const types = journalTypes(hermesDialect.journalPrefix);
    const entries = readJournal(journalPath(home, "hm-1", "hermes"));
    expect(entries.some((e) => e.customType === types.ask)).toBe(false);
    expect(readLogs().filter((r) => r.kind === "fired" && r.reflex === "ask-rm")).toEqual([
      expect.objectContaining({ delivered: false, action: "ask" }),
    ]);
  });

  test("post_tool_call is observer-only, parses error flags, advances verify flow, and never consumes notices", async () => {
    writeSharedFixture(home);
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ llmJudgeEnabled: true, llmJudgeLocalUrl: "", llmJudgeModel: "" }),
    );

    // Trigger verify.md flow on src/a.ts edit
    expect(
      await invoke("pre_tool_call", {
        tool_name: "patch",
        args: { file_path: "src/a.ts", patch: "+x" },
        tool_call_id: "tc-1",
      }),
    ).toEqual({ exitCode: 0 });
    expect(
      await invoke("post_tool_call", {
        tool_name: "patch",
        args: { file_path: "src/a.ts" },
        status: "ok",
        result: { filePath: "src/a.ts", type: "update" },
        tool_call_id: "tc-1",
      }),
    ).toEqual({ exitCode: 0 });

    // Error on post_tool_call fires result-err.md (when: failed) and defers inject without emitting stdout or consuming notices
    const errPost = await invoke("post_tool_call", {
      tool_name: "terminal",
      args: { command: "cat missing.txt" },
      status: "error",
      error_type: "FileNotFoundError",
      error_message: "ENOENT: missing.txt",
      tool_call_id: "tc-2",
    });
    expect(errPost).toEqual({ exitCode: 0 });
    expect(readLogs().some((r) => r.kind === "result" && r.error === true)).toBe(true);

    // Complete verify.md flow with pnpm test
    expect(
      await invoke("pre_tool_call", {
        tool_name: "terminal",
        args: { command: "pnpm test" },
        tool_call_id: "tc-3",
      }),
    ).toEqual({ exitCode: 0 });
    expect(
      await invoke("post_tool_call", {
        tool_name: "terminal",
        args: { command: "pnpm test" },
        status: "ok",
        result: { stdout: "all green" },
        tool_call_id: "tc-3",
      }),
    ).toEqual({ exitCode: 0 });

    // Notices were NOT consumed on post_tool_call and surface on pre_llm_call along with deferred injects
    const flushed = await invoke("pre_llm_call", { user_message: "summary" });
    expect(flushed.exitCode).toBe(0);
    const ctx = String(flushed.stdout?.context ?? "");
    expect(ctx).toContain("local judge unavailable");
    expect(ctx).toContain("Verify the file path exists before retrying.");
    expect(ctx).toContain('Flow verify, step "done": Verified with pnpm test.');
  });

  test("post_llm_call is observer-only (stopTiming: none) and on_session_end scopes deferred injects", async () => {
    writeSharedFixture(home);

    // stop-block.md does not block because stopTiming is "none"
    const stopRes = await invoke("post_llm_call", { response: "UNFINISHED task" });
    expect(stopRes).toEqual({ exitCode: 0 });
    expect(readLogs().some((r) => r.kind === "stop" && r.text === "UNFINISHED task")).toBe(true);

    // Real Hermes 0.19.0 post_llm_call passes `assistant_response` (preferred over `response`), plus `text` fallback
    expect(
      await invoke("post_llm_call", {
        assistant_response: "Hermes 0.19 final answer",
        response: "fallback ignored",
      }),
    ).toEqual({ exitCode: 0 });
    expect(await invoke("post_llm_call", { text: "Generic stop text" })).toEqual({ exitCode: 0 });
    const stopTexts = readLogs()
      .filter((r): r is Extract<LogRow, { kind: "stop" }> => r.kind === "stop")
      .map((r) => r.text);
    expect(stopTexts).toContain("Hermes 0.19 final answer");
    expect(stopTexts).toContain("Generic stop text");

    // Buffer a deferred tool inject, then end session
    expect(
      await invoke("pre_tool_call", {
        tool_name: "patch",
        args: { path: "src/index.ts" },
        tool_call_id: "tc-end",
      }),
    ).toEqual({ exitCode: 0 });
    const types = journalTypes(hermesDialect.journalPrefix);
    expect(readDeferredInjects(readJournal(journalPath(home, "hm-1", "hermes")), types)).toHaveLength(1);

    expect(await invoke("on_session_end", {})).toEqual({ exitCode: 0 });
    expect(readDeferredInjects(readJournal(journalPath(home, "hm-1", "hermes")), types)).toEqual([]);

    // Resumed session segment does not leak pre-SessionEnd deferred injects
    expect(await invoke("on_session_start", {})).toEqual({ exitCode: 0 });
    expect(await invoke("pre_llm_call", { user_message: "new session turn" })).toEqual({ exitCode: 0 });
  });

  test("parent_session_id isolates subagent journal and skips subagent pre_llm_call", async () => {
    writeSharedFixture(home);

    const subBlock = await invoke(
      "pre_tool_call",
      {
        parent_session_id: "hm-parent",
        tool_name: "terminal",
        args: { command: "npm install" },
        tool_call_id: "sub-1",
      },
      "hm-child",
    );
    expect(subBlock).toEqual({
      exitCode: 0,
      stdout: {
        action: "block",
        message: "Use pnpm instead of npm or npx.\n— reflex user/block-npm",
      },
    });
    expect(existsSync(journalPath(home, "hm-child:hm-child", "hermes"))).toBe(true);
    expect(existsSync(journalPath(home, "hm-parent", "hermes"))).toBe(false);

    // Subagent pre_llm_call is ignored (isSub)
    const subPrompt = await invoke(
      "pre_llm_call",
      { parent_session_id: "hm-parent", user_message: "deploy prod" },
      "hm-child",
    );
    expect(subPrompt).toEqual({ exitCode: 0 });

    // Main session still receives prompt inject
    const mainPrompt = await invoke("pre_llm_call", { user_message: "deploy prod" }, "hm-parent");
    expect(mainPrompt).toEqual({
      exitCode: 0,
      stdout: { context: "Check release checklist before deploying." },
    });
  });
});

describe("hermes settings.ts (plugin.yaml & __init__.py)", () => {
  test("path helpers honor HERMES_HOME and HOME/USERPROFILE without bare os.homedir()", () => {
    const customEnv = sb.env();
    expect(hermesHome(customEnv)).toBe(resolve(sb.hermesDir));
    expect(hermesHome({ HOME: sb.osHome, USERPROFILE: sb.osHome })).toBe(join(resolve(sb.osHome), ".hermes"));
    expect(hermesPluginDir(sb.hermesDir)).toBe(join(resolve(sb.hermesDir), "plugins", "reflex"));
    expect(installedHermesScript(home)).toBe(installedScript(home));
  });

  test("hermesPluginYaml & hermesPluginPython render Manifest v2 YAML and ~100 LOC stdlib-only bridge", () => {
    const yaml = hermesPluginYaml();
    expect(yaml).toContain('name: "reflex"\n');
    expect(yaml).toContain('version: "0.3.0"\n');
    expect(yaml).toContain("manifest_version: 2\n");
    expect(yaml).toContain('kind: "standalone"\n');
    expect(yaml).toContain('license: "MIT"\n');
    expect(yaml).toContain("provides_hooks:\n");
    for (const ev of HERMES_HOOK_EVENTS) {
      expect(yaml).toContain(`  - ${ev}\n`);
    }

    // YAML 1.2 Core-schema scalar safety: boolean/numeric-looking values remain quoted strings.
    const typedYaml = hermesPluginYaml({ name: "true", version: "123", license: "null" });
    expect(typedYaml).toContain('name: "true"\n');
    expect(typedYaml).toContain('version: "123"\n');
    expect(typedYaml).toContain('license: "null"\n');
    expect(typedYaml).toContain("manifest_version: 2\n");

    const py = hermesPluginPython(join(home, "runtime", "reflex-hook.js"));
    const lines = py.trimEnd().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(40);
    expect(lines.length).toBeLessThanOrEqual(120);

    // Bridge timeout derives from MAX_PROVIDER_TIMEOUT_MS + Node startup allowance so blocks within budget reach Hermes.
    expect(HERMES_BRIDGE_TIMEOUT_SECONDS).toBeGreaterThan(MAX_PROVIDER_TIMEOUT_MS / 1000);
    expect(py).toContain(`_TIMEOUT_SECONDS = ${HERMES_BRIDGE_TIMEOUT_SECONDS}`);

    // Only stdlib imports: json, os, shutil, subprocess
    const imports = lines
      .filter((l) => /^\s*(import|from)\s+/.test(l))
      .map((l) => l.trim());
    expect(imports).toEqual(["import json", "import os", "import shutil", "import subprocess"]);
    expect(py).not.toContain("shell=True");
    expect(py).toContain('"--host", "hermes", "hook", event');
    expect(py).toContain("def register(ctx):");

    // Windows backslash path escaping check (allowlisted placeholder user with spaced subdir)
    const winPy = hermesPluginPython("C:\\Users\\alice\\my folder\\reflex\\reflex-hook.js");
    expect(winPy).toContain('_DEFAULT_SCRIPT = "C:\\\\Users\\\\alice\\\\my folder\\\\reflex\\\\reflex-hook.js"');
  });

  test("installHermesPlugin & uninstallHermesPlugin support global, local, standalone, dryRun, idempotency, backups, and symlink refusal", () => {
    const script = join(home, "runtime", "reflex-hook.js");
    const fixedNow = () => new Date("2026-12-01T12:00:00.000Z");

    // 1. Global install dryRun -> creates nothing
    const dryGlobal = installHermesPlugin({ env: sb.env(), script, dryRun: true });
    expect(dryGlobal.ok).toBe(true);
    expect(dryGlobal.changed).toBe(true);
    expect(dryGlobal.dryRun).toBe(true);
    expect(dryGlobal.yamlPath).toBe(join(sb.hermesDir, "plugins", "reflex", "plugin.yaml"));
    expect(dryGlobal.pyPath).toBe(join(sb.hermesDir, "plugins", "reflex", "__init__.py"));
    expect(dryGlobal.diff).toContain("--- /dev/null");
    expect(existsSync(join(sb.hermesDir, "plugins"))).toBe(false);

    // 2. Global install -> creates plugin.yaml + __init__.py
    const insGlobal = installHermesPlugin({ env: sb.env(), script });
    expect(insGlobal.ok).toBe(true);
    expect(insGlobal.changed).toBe(true);
    expect(existsSync(insGlobal.yamlPath)).toBe(true);
    expect(existsSync(insGlobal.pyPath)).toBe(true);

    // 3. Idempotent re-install -> changed: false, no backup files
    const againGlobal = installHermesPlugin({ env: sb.env(), script });
    expect(againGlobal.ok).toBe(true);
    expect(againGlobal.changed).toBe(false);
    expect(readdirSync(insGlobal.pluginDir).sort()).toEqual(["__init__.py", "plugin.yaml"]);

    // 4. Overwrite modified file creates backup and restores canonical content
    writeFileSync(insGlobal.pyPath, "# old bridge\n", "utf8");
    const updated = installHermesPlugin({ env: sb.env(), script, now: fixedNow });
    expect(updated.ok).toBe(true);
    expect(updated.changed).toBe(true);
    expect(updated.pyBackupPath).toBe(`${insGlobal.pyPath}.bak-2026-12-01T12-00-00-000Z`);
    expect(readFileSync(updated.pyBackupPath!, "utf8")).toBe("# old bridge\n");
    rmSync(updated.pyBackupPath!, { force: true });

    // 5. Unrelated sibling plugin & unrelated file are preserved across uninstall
    const siblingDir = join(sb.hermesDir, "plugins", "other-plugin");
    mkdirSync(siblingDir, { recursive: true });
    writeFileSync(join(siblingDir, "plugin.yaml"), "name: other\n", "utf8");
    const userExtra = join(insGlobal.pluginDir, "notes.txt");
    writeFileSync(userExtra, "keep me\n", "utf8");

    const un1 = uninstallHermesPlugin({ env: sb.env() });
    expect(un1.ok).toBe(true);
    expect(un1.changed).toBe(true);
    expect(existsSync(insGlobal.yamlPath)).toBe(false);
    expect(existsSync(insGlobal.pyPath)).toBe(false);
    expect(readFileSync(userExtra, "utf8")).toBe("keep me\n");
    expect(readFileSync(join(siblingDir, "plugin.yaml"), "utf8")).toBe("name: other\n");

    // 6. Second uninstall is idempotent no-op
    const un2 = uninstallHermesPlugin({ env: sb.env() });
    expect(un2.ok).toBe(true);
    expect(un2.changed).toBe(false);

    // 7. Local install (.hermes/plugins/reflex/) & clean empty-dir removal
    const localBase = join(root, ".hermes");
    const insLocal = installHermesPlugin({ hermesDir: localBase, script });
    expect(insLocal.ok).toBe(true);
    expect(insLocal.pluginDir).toBe(join(root, ".hermes", "plugins", "reflex"));
    const unLocal = uninstallHermesPlugin({ hermesDir: localBase });
    expect(unLocal.ok).toBe(true);
    expect(unLocal.changed).toBe(true);
    expect(existsSync(insLocal.pluginDir)).toBe(false);

    // 8. Standalone --plugin --dir <out>
    const standalone = installHermesPlugin({ pluginDir: sb.out, script });
    expect(standalone.ok).toBe(true);
    expect(standalone.yamlPath).toBe(join(sb.out, "plugin.yaml"));
    expect(standalone.pyPath).toBe(join(sb.out, "__init__.py"));

    // 9. Symlink refusal (symlinked file and symlinked dir)
    const outsideFile = join(sb.root, "outside.yaml");
    writeFileSync(outsideFile, "keep: true\n", "utf8");
    const symBase = join(sb.root, "sym-hermes");
    const symPluginDir = hermesPluginDir(symBase);
    mkdirSync(symPluginDir, { recursive: true });
    symlinkSync(outsideFile, join(symPluginDir, "plugin.yaml"));

    const symIns = installHermesPlugin({ hermesDir: symBase, script });
    expect(symIns.ok).toBe(false);
    expect(symIns.code).toBe("SYMLINK_REFUSED");
    expect(lstatSync(join(symPluginDir, "plugin.yaml")).isSymbolicLink()).toBe(true);
    expect(readFileSync(outsideFile, "utf8")).toBe("keep: true\n");

    const symUn = uninstallHermesPlugin({ hermesDir: symBase });
    expect(symUn.ok).toBe(false);
    expect(symUn.code).toBe("SYMLINK_REFUSED");

    const outsideDir = join(sb.root, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    const symDirTarget = join(sb.root, "sym-dir-hermes");
    mkdirSync(join(symDirTarget, "plugins"), { recursive: true });
    symlinkSync(outsideDir, join(symDirTarget, "plugins", "reflex"));
    const symDirRes = installHermesPlugin({ hermesDir: symDirTarget, script });
    expect(symDirRes.ok).toBe(false);
    expect(symDirRes.code).toBe("SYMLINK_REFUSED");
    expect(existsSync(join(outsideDir, "plugin.yaml"))).toBe(false);

    // 10. Ownership verification on uninstall: foreign plugin files are preserved, partial Reflex installs are removed.
    const foreignDir = join(sb.root, "foreign-hermes-plugin");
    mkdirSync(foreignDir, { recursive: true });
    writeFileSync(join(foreignDir, "plugin.yaml"), 'name: "team-tools"\nmanifest_version: 2\n', "utf8");
    writeFileSync(join(foreignDir, "__init__.py"), "def register(ctx):\n    pass\n", "utf8");
    const foreignUn = uninstallHermesPlugin({ pluginDir: foreignDir });
    expect(foreignUn.ok).toBe(true);
    expect(foreignUn.changed).toBe(false);
    expect(existsSync(join(foreignDir, "plugin.yaml"))).toBe(true);
    expect(existsSync(join(foreignDir, "__init__.py"))).toBe(true);

    // Partial Reflex install: only plugin.yaml (legacy unquoted format) -> removed cleanly.
    const partialYamlDir = join(sb.root, "partial-reflex-yaml");
    mkdirSync(partialYamlDir, { recursive: true });
    writeFileSync(join(partialYamlDir, "plugin.yaml"), "name: reflex\nmanifest_version: 2\n", "utf8");
    const partialYamlUn = uninstallHermesPlugin({ pluginDir: partialYamlDir });
    expect(partialYamlUn.ok).toBe(true);
    expect(partialYamlUn.changed).toBe(true);
    expect(existsSync(partialYamlDir)).toBe(false);

    // Partial Reflex install: only __init__.py -> removed cleanly.
    const partialPyDir = join(sb.root, "partial-reflex-py");
    mkdirSync(partialPyDir, { recursive: true });
    writeFileSync(join(partialPyDir, "__init__.py"), hermesPluginPython(script), "utf8");
    const partialPyUn = uninstallHermesPlugin({ pluginDir: partialPyDir });
    expect(partialPyUn.ok).toBe(true);
    expect(partialPyUn.changed).toBe(true);
    expect(existsSync(partialPyDir)).toBe(false);
  });

  test("HOME-only env (no HERMES_HOME, no path args) installs/uninstalls in temp osHome and never touches real os.homedir()", () => {
    const realOsHome = homedir();
    const realHermesPlugin = join(realOsHome, ".hermes", "plugins", "reflex");
    const realReflexRuntime = join(realOsHome, ".reflex", "runtime");
    const snapshot = (p: string) => ({
      exists: existsSync(p),
      entries: existsSync(p) ? readdirSync(p).sort() : [],
    });
    const beforeRealHermes = snapshot(realHermesPlugin);
    const beforeRealReflex = snapshot(realReflexRuntime);

    const homeOnlyEnv: NodeJS.ProcessEnv = {
      HOME: sb.osHome,
      USERPROFILE: sb.osHome,
      REFLEX_HOME: sb.home,
    };

    const expectedPluginDir = join(resolve(sb.osHome), ".hermes", "plugins", "reflex");
    const expectedScript = join(resolve(sb.home), "runtime", "reflex-hook.js");

    const ins = installHermesPlugin({ env: homeOnlyEnv });
    expect(ins.ok).toBe(true);
    expect(ins.changed).toBe(true);
    expect(ins.pluginDir).toBe(expectedPluginDir);
    expect(ins.yamlPath).toBe(join(expectedPluginDir, "plugin.yaml"));
    expect(ins.pyPath).toBe(join(expectedPluginDir, "__init__.py"));
    expect(readFileSync(ins.pyPath, "utf8")).toContain(`_DEFAULT_SCRIPT = ${JSON.stringify(expectedScript)}`);

    // Even when REFLEX_HOME is omitted from env, script resolves under osHome/.reflex, never real os.homedir().
    const dryNoReflexHome = installHermesPlugin({
      env: { HOME: sb.osHome, USERPROFILE: sb.osHome },
      dryRun: true,
    });
    expect(dryNoReflexHome.ok).toBe(true);
    expect(dryNoReflexHome.pyDiff).toContain(
      JSON.stringify(join(resolve(sb.osHome), ".reflex", "runtime", "reflex-hook.js")),
    );

    const un = uninstallHermesPlugin({ env: homeOnlyEnv });
    expect(un.ok).toBe(true);
    expect(un.changed).toBe(true);
    expect(existsSync(expectedPluginDir)).toBe(false);

    expect(snapshot(realHermesPlugin)).toEqual(beforeRealHermes);
    expect(snapshot(realReflexRuntime)).toEqual(beforeRealReflex);
  });
});

describe("hermes Python bridge round-trip (optional when python3 available)", () => {
  test("executes generated __init__.py against Node bundle and fails open when node or script missing", async () => {
    const pyBin = findPython();
    if (!pyBin) return;

    // Build a standalone Node ESM runner for runHermesHook in the temp sandbox
    const shimSrc = join(sb.root, "hermes-shim.ts");
    const shimOut = join(sb.root, "runtime");
    mkdirSync(shimOut, { recursive: true });
    writeFileSync(
      shimSrc,
      [
        `import { readFileSync } from "node:fs";`,
        `import { runHermesHook } from ${JSON.stringify(join(REPO, "src", "hermes", "adapter.ts"))};`,
        `const args = process.argv.slice(2);`,
        `const idx = args.indexOf("hook");`,
        `const event = idx >= 0 ? args[idx + 1] ?? "" : "";`,
        `const stdin = readFileSync(0, "utf8");`,
        `const res = await runHermesHook(event, stdin);`,
        `if (res.stdout !== undefined) process.stdout.write(JSON.stringify(res.stdout) + "\\n");`,
        `process.exitCode = res.exitCode;`,
      ].join("\n"),
      "utf8",
    );
    const build = await Bun.build({
      entrypoints: [shimSrc],
      outdir: shimOut,
      target: "node",
      naming: "reflex-hook.js",
    });
    expect(build.success).toBe(true);
    writeFileSync(join(shimOut, "package.json"), '{"type":"module"}\n', "utf8");
    const scriptPath = join(shimOut, "reflex-hook.js");

    writeSharedFixture(home);
    const install = installHermesPlugin({ pluginDir: sb.out, script: scriptPath });
    expect(install.ok).toBe(true);

    const driver = [
      "import importlib.util, json, os, sys",
      `spec = importlib.util.spec_from_file_location("reflex_hermes", ${JSON.stringify(install.pyPath)})`,
      "mod = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(mod)",
      "class Ctx:",
      "    def __init__(self):",
      "        self.hooks = {}",
      "    def register_hook(self, name, fn):",
      "        self.hooks[name] = fn",
      "ctx = Ctx()",
      "mod.register(ctx)",
      `cwd = ${JSON.stringify(root)}`,
      'sid = "py-roundtrip-1"',
      'r_start = ctx.hooks["on_session_start"](session_id=sid, cwd=cwd)',
      'r_blk = ctx.hooks["pre_tool_call"](session_id=sid, cwd=cwd, tool_name="terminal", args={"command": "npm install"}, tool_call_id="p1")',
      'r_defer = ctx.hooks["pre_tool_call"](session_id=sid, cwd=cwd, tool_name="patch", args={"file_path": "src/a.ts"}, tool_call_id="p2")',
      'r_post = ctx.hooks["post_tool_call"](session_id=sid, cwd=cwd, tool_name="terminal", args={"command": "cat x"}, status="error", error_message="ENOENT missing", tool_call_id="p3")',
      'r_llm = ctx.hooks["pre_llm_call"](session_id=sid, cwd=cwd, user_message="deploy prod")',
      'r_stop = ctx.hooks["post_llm_call"](session_id=sid, cwd=cwd, response="UNFINISHED")',
      'r_end = ctx.hooks["on_session_end"](session_id=sid, cwd=cwd)',
      'os.environ["REFLEX_NODE"] = "/nonexistent/node-binary-missing"',
      'r_no_node = ctx.hooks["pre_tool_call"](session_id=sid, cwd=cwd, tool_name="terminal", args={"command": "npm install"})',
      'os.environ.pop("REFLEX_NODE", None)',
      'os.environ["REFLEX_HOOK_SCRIPT"] = "/nonexistent/reflex-hook-missing.js"',
      'r_no_script = ctx.hooks["pre_llm_call"](session_id=sid, cwd=cwd, user_message="deploy prod")',
      "print(json.dumps({",
      '    "keys": sorted(ctx.hooks.keys()),',
      '    "start": r_start,',
      '    "blk": r_blk,',
      '    "defer": r_defer,',
      '    "post": r_post,',
      '    "llm": r_llm,',
      '    "stop": r_stop,',
      '    "end": r_end,',
      '    "no_node": r_no_node,',
      '    "no_script": r_no_script,',
      "}))",
    ].join("\n");

    const run = spawnSync(pyBin, ["-B", "-c", driver], {
      cwd: root,
      env: sb.env(),
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run.status).toBe(0);
    const out = JSON.parse(run.stdout.trim()) as Record<string, unknown>;
    expect(out.keys).toEqual([...HERMES_HOOK_EVENTS].sort());
    expect(out.start).toBeNull();
    expect(out.blk).toEqual({
      action: "block",
      message: "Use pnpm instead of npm or npx.\n— reflex user/block-npm",
    });
    expect(out.defer).toBeNull();
    expect(out.post).toBeNull();
    const llm = out.llm as { context: string };
    expect(llm.context).toContain("Keep edits minimal and covered by tests.");
    expect(llm.context).toContain("Verify the file path exists before retrying.");
    expect(llm.context).toContain("Check release checklist before deploying.");
    expect(out.stop).toBeNull();
    expect(out.end).toBeNull();
    expect(out.no_node).toBeNull();
    expect(out.no_script).toBeNull();
  });
});

describe("hermes failure and edge-case matrix (SPEC §7.3)", () => {
  test("uninitialized project, malformed payloads, oversized inputs, missing optional fields, unknown events, and version skew fail safely", async () => {
    // 1. Uninitialized project (.reflex absent) and untrusted project rule never block or error
    mkdirSync(join(root, ".reflex"), { recursive: true });
    writeFileSync(
      join(root, ".reflex", "untrusted.md"),
      "---\non: tool\nmatch: tool~^bash$\ndo: block\n---\nUntrusted.\n",
      "utf8",
    );
    expect(await invoke("on_session_start", {})).toEqual({ exitCode: 0 });
    expect(
      await invoke("pre_tool_call", { tool_name: "terminal", args: { command: "rm -rf /" } }),
    ).toEqual({ exitCode: 0 });
    const untrustedNotice1 = await invoke("pre_llm_call", { user_message: "hi" });
    expect(untrustedNotice1.exitCode).toBe(0);
    expect(String(untrustedNotice1.stdout?.context ?? "")).toContain("1 untrusted project file(s)");
    expect(await invoke("pre_llm_call", { user_message: "hi again" })).toEqual({ exitCode: 0 });

    // 2. Malformed JSON, missing required fields, wrong types, oversized payload (>20k)
    writeSharedFixture(home);
    for (const raw of ["", "{bad-json", "[]", "{}", '{"session_id":"hm-x"}', JSON.stringify({ cwd: root })]) {
      expect(await runHermesHook("pre_tool_call", raw, { home, git: noGit })).toEqual({ exitCode: 0 });
    }
    expect(
      await invoke("pre_tool_call", { tool_name: "terminal", args: "wrong-type", tool_call_id: 123 }),
    ).toEqual({ exitCode: 0 });
    expect(await invoke("pre_llm_call", { user_message: 42 as unknown as string })).toEqual({ exitCode: 0 });

    const huge = "x".repeat(25_000);
    expect(await invoke("pre_llm_call", { user_message: huge })).toEqual({ exitCode: 0 });
    expect(
      await invoke("pre_tool_call", { tool_name: "terminal", args: { command: huge } }),
    ).toEqual({ exitCode: 0 });

    // 3. Unknown / future hook events and extra unknown keys fail open
    expect(await invoke("future_hermes_event", { extra_field: { nested: true } })).toEqual({ exitCode: 0 });

    // 4. Version skew (older, newer, malformed REFLEX_HOST_VERSION) resolves "*" contract cleanly
    for (const ver of ["0.0.1", "99.0.0", "v1-dev"]) {
      process.env.REFLEX_HOST_VERSION = ver;
      const blocked = await invoke(
        "pre_tool_call",
        { tool_name: "terminal", args: { command: "npm install x" } },
        `hm-skew-${ver}`,
      );
      expect(blocked).toEqual({
        exitCode: 0,
        stdout: {
          action: "block",
          message: "Use pnpm instead of npm or npx.\n— reflex user/block-npm",
        },
      });
    }
    delete process.env.REFLEX_HOST_VERSION;

    // 5. Missing optional fields degrade cleanly
    expect(await invoke("post_tool_call", { tool_name: "terminal" })).toEqual({ exitCode: 0 });
    expect(await invoke("post_llm_call", {})).toEqual({ exitCode: 0 });
  });

  test("sentinel isolation: real ~/.reflex and ~/.hermes were never touched", () => {
    expect(readdirSync(sentinel.home)).toEqual([]);
    expect(
      [
        sentinel.hermesDir,
        join(sentinel.osHome, ".reflex"),
        join(sentinel.osHome, ".hermes"),
      ].filter((p) => existsSync(p)),
    ).toEqual([]);
  });
});
