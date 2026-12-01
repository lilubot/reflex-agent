import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  assert,
  assertContains,
  assertDeepEqual,
  assertDefined,
  assertEqual,
  assertMatches,
  assertNotContains,
} from "../lib/assert.ts";
import {
  type CCHookEvent,
  ccAdditionalContext,
  ccBlockReason,
  ccHookSpecific,
  ccIsAsk,
  ccIsBlocked,
  createCCDriver,
  createCodexDriver,
  PiBundleDriver,
  runCli,
  runHookStdin,
  startOmpDriver,
  startPiDriver,
} from "../lib/host-drivers.ts";
import { runProcess } from "../lib/process.ts";
import type { E2ECase } from "../lib/types.ts";

const ALL_CC_EVENTS: readonly CCHookEvent[] = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PostToolBatch",
  "Stop",
  "SessionEnd",
];

const ALL_OMP_EVENTS: readonly string[] = [
  "session_start",
  "session_switch",
  "session_branch",
  "session_tree",
  "session_before_compact",
  "session_compact",
  "session_shutdown",
  "input",
  "before_agent_start",
  "message_start",
  "message_end",
  "tool_call",
  "tool_result",
  "turn_start",
  "turn_end",
  "session_stop",
];

function extractReplayId(reason: string): string {
  return /reflex:replay ([0-9a-f]{8})/.exec(reason)?.[1] ?? "";
}

function readDistRulebookHash(repoRoot: string): string {
  const raw = readFileSync(join(repoRoot, "dist", "hosts.json"), "utf8");
  const parsed = JSON.parse(raw) as { rulebookHash?: unknown };
  assert(typeof parsed.rulebookHash === "string" && parsed.rulebookHash.length > 0, "Expected dist/hosts.json rulebookHash");
  return parsed.rulebookHash;
}

function collectHookCommands(doc: unknown): string[] {
  const out: string[] = [];
  if (!doc || typeof doc !== "object") return out;
  const hooks = (doc as { hooks?: unknown }).hooks;
  if (!hooks || typeof hooks !== "object") return out;
  for (const groups of Object.values(hooks as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!group || typeof group !== "object") continue;
      const inner = (group as { hooks?: unknown }).hooks;
      if (!Array.isArray(inner)) continue;
      for (const h of inner) {
        if (h && typeof h === "object" && typeof (h as { command?: unknown }).command === "string") {
          out.push((h as { command: string }).command);
        }
      }
    }
  }
  return out;
}

function collectEventHookCommands(doc: unknown, event: string): string[] {
  const out: string[] = [];
  if (!doc || typeof doc !== "object") return out;
  const hooks = (doc as { hooks?: unknown }).hooks;
  if (!hooks || typeof hooks !== "object") return out;
  const groups = (hooks as Record<string, unknown>)[event];
  if (!Array.isArray(groups)) return out;
  for (const group of groups) {
    if (!group || typeof group !== "object") continue;
    const inner = (group as { hooks?: unknown }).hooks;
    if (!Array.isArray(inner)) continue;
    for (const h of inner) {
      if (h && typeof h === "object" && typeof (h as { command?: unknown }).command === "string") {
        out.push((h as { command: string }).command);
      }
    }
  }
  return out;
}

function extractHookScriptPath(command: string, filename: string): string | undefined {
  const escaped = filename.replace(/\./g, "\\.");
  const quoted = new RegExp(`["']([^"']*${escaped})["']`).exec(command);
  if (quoted?.[1]) return quoted[1];
  const unquoted = new RegExp(`(\\S*${escaped})`).exec(command);
  return unquoted?.[1];
}

export const CASES: E2ECase[] = [
  // =========================================================================
  // F-HOST-CC — TIER 1 (5 Cases: 3 shipped, 2 v0.2-target)
  // =========================================================================
  {
    id: "E2E-HOST-CC-T1-01",
    tier: 1,
    area: 5,
    features: ["F-HOST-CC"],
    wave: "shipped",
    name: "CC SessionStart, UserPromptSubmit, PreToolUse tool aliasing & additionalContext, and SessionEnd",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const transcript = sb.writeFile("transcript.jsonl", "");
        const cc = createCCDriver({ sandbox: sb, sessionId: "cc-t1-01", transcriptPath: transcript });

        sb.writeProjectFile(
          "untrusted-prompt.md",
          [
            "---",
            "on: prompt",
            "match: text~deploy",
            "do: inject",
            "---",
            "Run the deploy checklist.",
          ].join("\n"),
          { trust: false },
        );
        sb.writeUserFile(
          "alias-bash.md",
          "---\non: tool\nmatch: tool~^bash$,command~^echo\ndo: inject\n---\nCC bash alias matched.\n",
        );
        sb.writeUserFile(
          "alias-read.md",
          "---\non: tool\nmatch: tool~^read$,path~readme\ndo: inject\n---\nCC read alias matched.\n",
        );
        sb.writeUserFile(
          "alias-write.md",
          "---\non: tool\nmatch: tool~^write$,path~out\\.txt$\ndo: inject\n---\nCC write alias matched.\n",
        );
        sb.writeUserFile(
          "alias-edit.md",
          "---\non: tool\nmatch: tool~^edit$\ndo: inject\n---\nCC edit alias matched.\n",
        );
        sb.writeUserFile(
          "alias-grep.md",
          "---\non: tool\nmatch: tool~^grep$\ndo: inject\n---\nCC grep alias matched.\n",
        );
        sb.writeUserFile(
          "alias-find.md",
          "---\non: tool\nmatch: tool~^find$\ndo: inject\n---\nCC find alias matched.\n",
        );
        sb.writeUserFile(
          "alias-mcp.md",
          "---\non: tool\nmatch: tool~^mcp__srv__query$\ndo: inject\n---\nCC unaliased MCP matched.\n",
        );

        const start1 = await cc.sessionStart({ source: "startup" });
        assertEqual(start1.status, 0);
        assertDefined(start1.json?.systemMessage);
        assertContains(start1.json.systemMessage, "1 untrusted");

        const start2 = await cc.sessionStart({ source: "startup" });
        assertEqual(start2.status, 0);
        assertEqual(start2.stdout, "");

        const untrustedStatus = await cc.status();
        assertEqual(untrustedStatus.status, 0);
        assertContains(untrustedStatus.stdout, "1 untrusted");

        const trusted = await cc.trust();
        assertEqual(trusted.status, 0);
        assertContains(trusted.stdout, "trusted 1 file(s)");

        // Slash commands are never evaluated or injected
        const slash = await cc.prompt("/deploy now");
        assertEqual(slash.status, 0);
        assertEqual(slash.stdout, "");

        const promptRes = await cc.prompt("please deploy");
        assertEqual(promptRes.status, 0);
        assertEqual(ccAdditionalContext(promptRes.json), "Run the deploy checklist.");

        const bashRes = await cc.preToolUse("Bash", { command: "echo ok", description: "test" });
        assertEqual(ccAdditionalContext(bashRes.json), "CC bash alias matched.");

        const readRes = await cc.preToolUse("Read", { file_path: join(sb.repo, "readme.md") });
        assertEqual(ccAdditionalContext(readRes.json), "CC read alias matched.");

        const writeRes = await cc.preToolUse("Write", { file_path: join(sb.repo, "out.txt"), content: "SECRET_BODY" });
        assertEqual(ccAdditionalContext(writeRes.json), "CC write alias matched.");

        const editRes = await cc.preToolUse("Edit", { file_path: join(sb.repo, "a.ts"), old_string: "a", new_string: "b" });
        assertEqual(ccAdditionalContext(editRes.json), "CC edit alias matched.");

        // once: turn tool injects re-arm at PostToolBatch
        await cc.postToolBatch();
        const multiEditRes = await cc.preToolUse("MultiEdit", { file_path: join(sb.repo, "b.ts"), edits: [] });
        assertEqual(ccAdditionalContext(multiEditRes.json), "CC edit alias matched.");

        await cc.postToolBatch();
        const nbEditRes = await cc.preToolUse("NotebookEdit", { notebook_path: join(sb.repo, "nb.ipynb"), new_source: "x=1" });
        assertEqual(ccAdditionalContext(nbEditRes.json), "CC edit alias matched.");

        const grepRes = await cc.preToolUse("Grep", { pattern: "foo", path: "lib" });
        assertEqual(ccAdditionalContext(grepRes.json), "CC grep alias matched.");

        const globRes = await cc.preToolUse("Glob", { pattern: "**/*.ts" });
        assertEqual(ccAdditionalContext(globRes.json), "CC find alias matched.");

        const mcpRes = await cc.preToolUse("mcp__srv__query", { sql: "select 1" });
        assertEqual(ccAdditionalContext(mcpRes.json), "CC unaliased MCP matched.");

        const end1 = await cc.sessionEnd();
        assertEqual(end1.status, 0);
        const end2 = await cc.sessionEnd();
        assertEqual(end2.status, 0);

        const toolRows = sb.readLogsOfKind("tool");
        assertDeepEqual(
          toolRows.map((r) => r.tool),
          ["bash", "read", "write", "edit", "edit", "edit", "grep", "find", "mcp__srv__query"],
        );
        const writeRow = toolRows.find((r) => r.tool === "write");
        assertDefined(writeRow);
        assert(!JSON.stringify(writeRow).includes("SECRET_BODY"), "Raw write content must not appear in tool log");

        const endRows = sb.readLogsOfKind("end");
        assertEqual(endRows.length, 1);
        assertEqual(endRows[0]?.session, "cc-t1-01");
        assert(typeof endRows[0]?.journalBytes === "number" && (endRows[0].journalBytes as number) > 0);
        assert(typeof endRows[0]?.journalEntries === "number" && (endRows[0].journalEntries as number) > 0);

        const snippet = await cc.settings();
        assertEqual(snippet.status, 0);
        const snippetObj = JSON.parse(snippet.stdout) as { hooks: Record<string, unknown> };
        assertDeepEqual(Object.keys(snippetObj.hooks), [...ALL_CC_EVENTS]);
      });
    },
  },

  {
    id: "E2E-HOST-CC-T1-02",
    tier: 1,
    area: 5,
    features: ["F-HOST-CC"],
    wave: "shipped",
    name: "CC PreToolUse deny/ask, PostToolUse consent override, and UserPromptSubmit block/ask fail-closed",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const cc = createCCDriver({ sandbox: sb, sessionId: "cc-t1-02" });

        sb.writeUserFile("no-friday.md", "---\non: prompt\nmatch: text~ship it\ndo: block\n---\nNot on Fridays.\n");
        sb.writeUserFile("confirm-prompt.md", "---\non: prompt\nmatch: text~drop table\ndo: ask\n---\nSure?\n");
        sb.writeUserFile("pnpm.md", "---\non: tool\nmatch: command~^npm\\b\ndo: block\n---\nUse pnpm.\n");
        sb.writeUserFile("rm.md", "---\non: tool\nmatch: command~^rm -rf\ndo: ask\n---\nDestructive.\n");

        const pBlock = await cc.prompt("ship it now");
        assertEqual(pBlock.status, 0);
        assert(ccIsBlocked(pBlock.json));
        assertEqual(ccBlockReason(pBlock.json), "Not on Fridays.\n— reflex user/no-friday");

        const pAsk = await cc.prompt("drop table users");
        assertEqual(pAsk.status, 0);
        assert(ccIsBlocked(pAsk.json));
        assertEqual(ccBlockReason(pAsk.json), "Sure?\n(needs confirmation, no UI)\n— reflex user/confirm-prompt");

        const tBlock1 = await cc.preToolUse("Bash", { command: "npm install" });
        const tBlock2 = await cc.preToolUse("Bash", { command: "npm install" });
        for (const r of [tBlock1, tBlock2]) {
          assertEqual(r.status, 0);
          assert(ccIsBlocked(r.json));
          assertEqual(ccHookSpecific(r.json)?.permissionDecision, "deny");
          assertEqual(ccBlockReason(r.json), "Use pnpm.\n— reflex user/pnpm");
        }
        assertEqual(sb.readLogsOfKind("override").length, 0);

        const tAsk = await cc.preToolUse("Bash", { command: "rm -rf build" });
        assertEqual(tAsk.status, 0);
        assert(ccIsAsk(tAsk.json));
        assertEqual(ccHookSpecific(tAsk.json)?.permissionDecision, "ask");
        assertEqual(ccBlockReason(tAsk.json), "Destructive.\n— reflex user/rm");

        await cc.postToolUse("Bash", {}, { stdout: "", stderr: "" }, { toolUseId: tAsk.callId });
        // Repeated result for same callId must never double-count override
        await cc.postToolUse("Bash", {}, { stdout: "", stderr: "" }, { toolUseId: tAsk.callId });

        const overrides = sb.readLogsOfKind("override");
        assertEqual(overrides.length, 1);
        assertEqual(overrides[0]?.reflex, "rm");

        const firedRows = sb.readLogsOfKind("fired");
        const promptAskFired = firedRows.find((r) => r.reflex === "confirm-prompt");
        assertDefined(promptAskFired);
        assertEqual(promptAskFired.delivered, false);

        const toolAskFired = firedRows.find((r) => r.reflex === "rm");
        assertDefined(toolAskFired);
        assertEqual(toolAskFired.action, "ask");
        assertEqual(toolAskFired.delivered, true);
        assertEqual(toolAskFired.call, tAsk.callId);
      });
    },
  },

  {
    id: "E2E-HOST-CC-T1-03",
    tier: 1,
    area: 5,
    features: ["F-HOST-CC"],
    wave: "shipped",
    name: "CC Stop block on non-terminal flow step, PostToolUse FACT update, stop_hook_active suppression, and PostToolUseFailure",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const cc = createCCDriver({ sandbox: sb, sessionId: "cc-t1-03" });

        sb.writeUserFile(
          "release.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\brelease\\b",
            "---",
            "## facts",
            "from: command~^check\\b",
            "tests: pass | fail",
            "",
            "## done",
            "when: tests=pass",
            "terminal: done",
            "Released.",
            "",
            "## fix",
            "when: tests=fail",
            "act: command~^check\\b",
            "sets: tests",
            "Fix the failures, then run check.",
            "",
            "## check",
            "when: tests=?",
            "act: command~^check\\b",
            "sets: tests",
            "Run check.",
          ].join("\n"),
        );

        sb.writeUserFile(
          "on-fail.md",
          "---\non: result\nmatch: text~CHECK_ERR\ndo: inject\nwhen: failed\n---\nInspect failing check output.\n",
        );
        sb.writeUserFile(
          "stop-summary.md",
          "---\non: stop\nmatch: text~FINISH_MSG\ndo: inject\n---\nSummarize release checks.\n",
        );

        const startRes = await cc.prompt("start release");
        assertEqual(ccAdditionalContext(startRes.json), 'Flow release, step "check": Run check.');

        const stopBlocked = await cc.stop("FINISH_MSG", { stopHookActive: false });
        assert(ccIsBlocked(stopBlocked.json), "Non-terminal step must block Stop");
        assertContains(ccBlockReason(stopBlocked.json) ?? "", 'step "check"');

        // Plain non-failing result must NOT trigger `when: failed`
        const c0 = await cc.preToolUse("Bash", { command: "echo CHECK_ERR" });
        const okRes = await cc.postToolUse("Bash", {}, { stdout: "CHECK_ERR", stderr: "" }, { toolUseId: c0.callId });
        assertEqual(okRes.stdout, "");
        await cc.postToolBatch();

        // Failing result triggers `when: failed`
        const c1 = await cc.preToolUse("Bash", { command: "check" });
        const failRes = await cc.postToolUseFailure(
          "Bash",
          { command: "check" },
          "Exit code 1\nCHECK_ERR",
          { toolUseId: c1.callId, isInterrupt: false },
        );
        assertEqual(ccHookSpecific(failRes.json)?.hookEventName, "PostToolUseFailure");
        assertEqual(ccAdditionalContext(failRes.json), "Inspect failing check output.");
        await cc.postToolBatch();

        // Now complete flow via FACT update
        const c2 = await cc.preToolUse("Bash", { command: "check" });
        await cc.postToolUse("Bash", {}, { stdout: "all green\nFACT tests=pass", stderr: "" }, { toolUseId: c2.callId });
        const batchDone = await cc.postToolBatch();
        assertEqual(ccAdditionalContext(batchDone.json), 'Flow release, step "done": Released.');

        // Terminal flow allows Stop; `on: stop` inject fires once, suppressed by stop_hook_active and once-per-turn
        const stopInject = await cc.stop("FINISH_MSG", { stopHookActive: false });
        assert(!ccIsBlocked(stopInject.json));
        assertEqual(ccHookSpecific(stopInject.json)?.hookEventName, "Stop");
        assertEqual(ccAdditionalContext(stopInject.json), "Summarize release checks.");

        const stopSuppressed = await cc.stop("FINISH_MSG", { stopHookActive: true });
        assertEqual(stopSuppressed.stdout, "");

        const stopSameTurn = await cc.stop("FINISH_MSG", { stopHookActive: false });
        assertEqual(stopSameTurn.stdout, "");
      });
    },
  },

  {
    id: "E2E-HOST-CC-T1-04",
    tier: 1,
    area: 5,
    features: ["F-HOST-CC"],
    wave: "v0.2-target",
    name: "Safe CC settings.json installer merges Reflex hooks, preserves user hooks, and creates backup",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const settingsPath = join(sb.claudeConfigDir, "settings.json");
        const initialSettings = JSON.stringify(
          {
            theme: "dark",
            hooks: {
              PreToolUse: [
                {
                  matcher: "Bash",
                  hooks: [{ type: "command", command: "echo user-pre-hook" }],
                },
              ],
            },
          },
          null,
          2,
        );
        writeFileSync(settingsPath, initialSettings, "utf8");

        const res = await runCli(ctx.repoRoot, ["init", "--host", "claude-code", "--yes"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(res.status, 0, `Expected reflex init exit 0, got ${res.status}: ${res.stderr}`);

        const updatedRaw = readFileSync(settingsPath, "utf8");
        const updated = JSON.parse(updatedRaw) as {
          theme?: string;
          hooks?: Record<string, unknown[]>;
        };
        assertEqual(updated.theme, "dark");
        assertDefined(updated.hooks);
        for (const event of ALL_CC_EVENTS) {
          assert(Array.isArray(updated.hooks[event]) && updated.hooks[event]!.length >= 1, `Missing Reflex hook for ${event}`);
          const evCmds = collectEventHookCommands(updated, event);
          assert(
            evCmds.some((c) => c.includes("reflex-cc.js") && c.includes(`hook ${event}`)),
            `Reflex ${event} hook command must reference reflex-cc.js and hook ${event}`,
          );
        }
        const preCmds = collectEventHookCommands(updated, "PreToolUse");
        assert(preCmds.includes("echo user-pre-hook"), "Pre-existing user hook must be preserved");
        const reflexPreCmd = preCmds.find((c) => c.includes("reflex-cc.js") && c.includes("hook PreToolUse"));
        assertDefined(reflexPreCmd, "Reflex PreToolUse hook must be merged");
        const preScriptPath = extractHookScriptPath(reflexPreCmd, "reflex-cc.js");
        assertDefined(preScriptPath, `Expected reflex-cc.js path in ${reflexPreCmd}`);
        assert(
          existsSync(preScriptPath) || existsSync(resolve(ctx.repoRoot, preScriptPath)),
          `PreToolUse hook script path must exist or point to dist/reflex-cc.js, got: ${preScriptPath}`,
        );

        const backups = readdirSync(sb.claudeConfigDir).filter((name) => /^settings\.json\..+/.test(name));
        assert(backups.length >= 1, "Expected backup file matching /settings\\.json\\..+/ in claudeConfigDir");
        const matchedBackup = backups.some((name) => readFileSync(join(sb.claudeConfigDir, name), "utf8") === initialSettings);
        assert(matchedBackup, "Backup file must preserve exact pre-install settings.json bytes");
      });
    },
  },

  {
    id: "E2E-HOST-CC-T1-05",
    tier: 1,
    area: 5,
    features: ["F-HOST-CC"],
    wave: "v0.2-target",
    name: "Safe CC settings.json uninstaller cleanly unmerges Reflex hooks while preserving user hooks + dry-run diff preview",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const settingsPath = join(sb.claudeConfigDir, "settings.json");
        const initialSettings = JSON.stringify(
          {
            customSetting: { keep: true },
            hooks: {
              PreToolUse: [
                {
                  matcher: "Bash",
                  hooks: [{ type: "command", command: "echo user-keep-hook" }],
                },
              ],
            },
          },
          null,
          2,
        );
        writeFileSync(settingsPath, initialSettings, "utf8");

        const dry = await runCli(ctx.repoRoot, ["init", "--host", "claude-code", "--dry-run"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(dry.status, 0, `Expected --dry-run exit 0, got ${dry.status}: ${dry.stderr}`);
        const dryOut = dry.stdout + dry.stderr;
        assert(dryOut.trim().length > 0, "Dry-run must print diff preview");
        assert(
          dryOut.includes("PreToolUse") || dryOut.includes("reflex-cc") || dryOut.includes("hooks"),
          "Dry-run preview must mention PreToolUse, reflex-cc, or hooks",
        );
        assertEqual(readFileSync(settingsPath, "utf8"), initialSettings, "--dry-run must leave settings.json byte-identical");

        const installed = await runCli(ctx.repoRoot, ["init", "--host", "claude-code", "--yes"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(installed.status, 0);

        const uninstalled = await runCli(ctx.repoRoot, ["init", "--host", "claude-code", "--uninstall"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(uninstalled.status, 0, `Expected --uninstall exit 0, got ${uninstalled.status}: ${uninstalled.stderr}`);

        const after = JSON.parse(readFileSync(settingsPath, "utf8")) as {
          customSetting?: { keep?: boolean };
          hooks?: Record<string, unknown[]>;
        };
        assertDeepEqual(after.customSetting, { keep: true });
        const commands = collectHookCommands(after);
        assert(commands.includes("echo user-keep-hook"), "User hook must remain after uninstall");
        assert(!commands.some((c) => c.includes("reflex-cc")), "All Reflex hooks must be removed on uninstall");
      });
    },
  },

  // =========================================================================
  // F-HOST-CC — TIER 2 (5 Cases: 3 shipped, 2 v0.2-target)
  // =========================================================================
  {
    id: "E2E-HOST-CC-T2-01",
    tier: 2,
    area: 5,
    features: ["F-HOST-CC"],
    wave: "shipped",
    name: "CC malformed stdin JSON, unknown event, missing session_id/cwd, and unwritable REFLEX_HOME exit 0 silently",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const cc = createCCDriver({ sandbox: sb, sessionId: "cc-t2-01" });
        sb.writeUserFile("guard.md", "---\non: tool\nmatch: command~^npm\ndo: block\n---\nUse pnpm.\n");

        const badInputs: unknown[] = [
          "",
          "{oops",
          "[]",
          "null",
          { cwd: sb.repo },
          { session_id: "only-session" },
        ];
        for (const payload of badInputs) {
          const res = await runHookStdin(ctx.repoRoot, "dist/reflex-cc.js", "PreToolUse", payload, {
            cwd: sb.repo,
            env: sb.env(),
          });
          assertEqual(res.status, 0);
          assertEqual(res.stdout, "");
          assertEqual(res.timedOut, false);
        }

        const unknownEv = await cc.hook("Notification" as unknown as CCHookEvent, {});
        assertEqual(unknownEv.status, 0);
        assertEqual(unknownEv.stdout, "");

        const blockingFile = sb.writeFile("unwritable-home-marker", "not a directory");
        const unwritable = await cc.preToolUse(
          "Bash",
          { command: "npm install" },
          {},
          { REFLEX_HOME: blockingFile },
        );
        assertEqual(unwritable.status, 0);
        assertEqual(unwritable.stdout, "");
      });
    },
  },

  {
    id: "E2E-HOST-CC-T2-02",
    tier: 2,
    area: 5,
    features: ["F-HOST-CC"],
    wave: "shipped",
    name: "CC interrupted/refused ask, PostToolBatch settling unanswered ask, and mid-batch flow deferral",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const cc = createCCDriver({ sandbox: sb, sessionId: "cc-t2-02" });
        sb.writeUserFile("rm.md", "---\non: tool\nmatch: command~^rm -rf\ndo: ask\n---\nDestructive.\n");
        sb.writeUserFile(
          "release.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\brelease\\b",
            "---",
            "## facts",
            "from: command~^check\\b",
            "tests: pass | fail",
            "",
            "## done",
            "when: tests=pass",
            "terminal: done",
            "Released.",
            "",
            "## fix",
            "when: tests=fail",
            "act: command~^check\\b",
            "sets: tests",
            "Fix the failures.",
            "",
            "## check",
            "when: tests=?",
            "act: command~^check\\b",
            "sets: tests",
            "Run check.",
          ].join("\n"),
        );

        // 1) is_interrupt: true -> refused -> 0 overrides
        const a1 = await cc.preToolUse("Bash", { command: "rm -rf a" });
        assert(ccIsAsk(a1.json));
        await cc.postToolUseFailure("Bash", {}, "Interrupted by user", { toolUseId: a1.callId, isInterrupt: true });
        assertEqual(sb.readLogsOfKind("override").length, 0);

        // 2) "The user doesn't want to proceed..." -> refused -> 0 overrides
        const a2 = await cc.preToolUse("Bash", { command: "rm -rf b" });
        assert(ccIsAsk(a2.json));
        await cc.postToolUseFailure(
          "Bash",
          {},
          "The user doesn't want to proceed with this tool use.",
          { toolUseId: a2.callId, isInterrupt: false },
        );
        assertEqual(sb.readLogsOfKind("override").length, 0);

        // 3) PostToolBatch settles unanswered ask before late PostToolUse -> 0 overrides
        const a3 = await cc.preToolUse("Bash", { command: "rm -rf c" });
        assert(ccIsAsk(a3.json));
        await cc.postToolBatch();
        await cc.postToolUse("Bash", {}, { stdout: "", stderr: "" }, { toolUseId: a3.callId });
        assertEqual(sb.readLogsOfKind("override").length, 0);

        // 4) Ordinary execution error ("Permission denied") -> user approved -> 1 override
        const a4 = await cc.preToolUse("Bash", { command: "rm -rf d" });
        assert(ccIsAsk(a4.json));
        await cc.postToolUseFailure(
          "Bash",
          {},
          "Exit code 1\nrm: cannot remove 'd': Permission denied",
          { toolUseId: a4.callId, isInterrupt: false },
        );
        const overrides = sb.readLogsOfKind("override");
        assertEqual(overrides.length, 1);
        assertEqual(overrides[0]?.reflex, "rm");

        // 5) Sequential mid-batch flow deferral: Pre1 -> Post1(fail) -> Pre2(mid-batch silent) -> Post2(pass) -> PostToolBatch(done)
        await cc.prompt("release");
        const b1 = await cc.preToolUse("Bash", { command: "check" });
        assertEqual(b1.stdout, "");
        const r1 = await cc.postToolUse("Bash", {}, { stdout: "FACT tests=fail", stderr: "" }, { toolUseId: b1.callId });
        assertEqual(r1.stdout, "");

        const b2 = await cc.preToolUse("Bash", { command: "check" });
        assertEqual(b2.stdout, "", "Mid-batch PreToolUse must defer flow step delivery until PostToolBatch");
        const r2 = await cc.postToolUse("Bash", {}, { stdout: "FACT tests=pass", stderr: "" }, { toolUseId: b2.callId });
        assertEqual(r2.stdout, "");

        const settled = await cc.postToolBatch();
        assertEqual(ccHookSpecific(settled.json)?.hookEventName, "PostToolBatch");
        assertEqual(ccAdditionalContext(settled.json), 'Flow release, step "done": Released.');

        const deliveredSteps = sb
          .readLogsOfKind("flow")
          .filter((r) => r.event === "step")
          .map((r) => r.step);
        assertDeepEqual(deliveredSteps, ["check", "done"]);
      });
    },
  },

  {
    id: "E2E-HOST-CC-T2-03",
    tier: 2,
    area: 5,
    features: ["F-HOST-CC"],
    wave: "shipped",
    name: "CC REFLEX_PAUSED truthy/falsy spellings and pause/resume flag suppress actions while logging fired",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const cc = createCCDriver({ sandbox: sb, sessionId: "cc-t2-03" });
        sb.writeUserFile("pnpm.md", "---\non: tool\nmatch: command~^npm\\b\ndo: block\n---\nUse pnpm.\n");

        for (const val of ["1", "true", "YES", "on"]) {
          const pausedRes = await cc.preToolUse("Bash", { command: "npm i" }, {}, { REFLEX_PAUSED: val });
          assertEqual(pausedRes.status, 0);
          assertEqual(pausedRes.stdout, "");
        }

        const pausedStatus = await cc.status(sb.repo, { REFLEX_PAUSED: "1" });
        assertContains(pausedStatus.stdout, "(paused by REFLEX_PAUSED)");

        const pausedFired = sb.readLogsOfKind("fired");
        assertEqual(pausedFired.length, 4);
        assert(pausedFired.every((r) => r.delivered === false && r.reflex === "pnpm"));

        for (const val of ["", "0", "false", "No", " off "]) {
          const liveRes = await cc.preToolUse("Bash", { command: "npm i" }, {}, { REFLEX_PAUSED: val });
          assertEqual(liveRes.status, 0);
          assert(ccIsBlocked(liveRes.json), `Expected falsy REFLEX_PAUSED=${JSON.stringify(val)} to enforce block`);
        }

        const pauseCmd = await cc.pause();
        assertEqual(pauseCmd.status, 0);
        assert(existsSync(join(sb.home, "claude-code", "paused")));

        const flagPausedRes = await cc.preToolUse("Bash", { command: "npm i" });
        assertEqual(flagPausedRes.status, 0);
        assertEqual(flagPausedRes.stdout, "");
        const latestFired = sb.readLogsOfKind("fired").at(-1);
        assertDefined(latestFired);
        assertEqual(latestFired.delivered, false);

        const resumeCmd = await cc.resume();
        assertEqual(resumeCmd.status, 0);
        const resumedRes = await cc.preToolUse("Bash", { command: "npm i" });
        assert(ccIsBlocked(resumedRes.json));
        assertEqual(ccHookSpecific(resumedRes.json)?.permissionDecision, "deny");
      });
    },
  },

  {
    id: "E2E-HOST-CC-T2-04",
    tier: 2,
    area: 5,
    features: ["F-HOST-CC"],
    wave: "v0.2-target",
    name: "CC settings.json merger refuses malformed JSON cleanly without overwriting bytes",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const settingsPath = join(sb.claudeConfigDir, "settings.json");
        const corrupt = "{ broken settings json";
        writeFileSync(settingsPath, corrupt, "utf8");

        const res = await runCli(ctx.repoRoot, ["init", "--host", "claude-code", "--yes"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assert(res.status !== 0, "Corrupt settings.json must refuse modification with non-zero exit");
        assert((res.stderr + res.stdout).trim().length > 0, "Expected error diagnostic on corrupt settings.json");
        assertEqual(readFileSync(settingsPath, "utf8"), corrupt, "Corrupt settings.json bytes must remain untouched");
      });
    },
  },

  {
    id: "E2E-HOST-CC-T2-05",
    tier: 2,
    area: 5,
    features: ["F-HOST-CC"],
    wave: "v0.2-target",
    name: "CC settings.json merger is idempotent across repeated installs with no duplicate entries",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const settingsPath = join(sb.claudeConfigDir, "settings.json");
        writeFileSync(
          settingsPath,
          JSON.stringify(
            {
              hooks: {
                PreToolUse: [
                  {
                    matcher: "Bash",
                    hooks: [{ type: "command", command: "echo user-pre-existing" }],
                  },
                ],
              },
            },
            null,
            2,
          ),
          "utf8",
        );

        const r1 = await runCli(ctx.repoRoot, ["init", "--host", "claude-code", "--yes"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(r1.status, 0);

        const r2 = await runCli(ctx.repoRoot, ["init", "--host", "claude-code", "--yes"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(r2.status, 0);

        const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
          hooks: Record<string, unknown[]>;
        };
        assertEqual(parsed.hooks.PreToolUse?.length, 2, "PreToolUse should contain 1 user entry + 1 Reflex entry");
        for (const ev of ALL_CC_EVENTS.filter((e) => e !== "PreToolUse")) {
          assertEqual(parsed.hooks[ev]?.length, 1, `${ev} should have exactly 1 Reflex entry without duplicates`);
        }
        for (const ev of ALL_CC_EVENTS) {
          const evCmds = collectEventHookCommands(parsed, ev);
          assert(
            evCmds.some((c) => c.includes("reflex-cc.js") && c.includes(`hook ${ev}`)),
            `Reflex ${ev} hook command must reference reflex-cc.js and hook ${ev}`,
          );
        }
        const preCmds = collectEventHookCommands(parsed, "PreToolUse");
        assert(preCmds.includes("echo user-pre-existing"));
        const reflexPreCmd = preCmds.find((c) => c.includes("reflex-cc.js") && c.includes("hook PreToolUse"));
        assertDefined(reflexPreCmd, "Reflex PreToolUse hook must be present");
        const preScriptPath = extractHookScriptPath(reflexPreCmd, "reflex-cc.js");
        assertDefined(preScriptPath, `Expected reflex-cc.js path in ${reflexPreCmd}`);
        assert(
          existsSync(preScriptPath) || existsSync(resolve(ctx.repoRoot, preScriptPath)),
          `PreToolUse hook script path must exist or point to dist/reflex-cc.js, got: ${preScriptPath}`,
        );
      });
    },
  },

  // =========================================================================
  // F-HOST-OMP — TIER 1 (5 Cases: all shipped)
  // =========================================================================
  {
    id: "E2E-HOST-OMP-T1-01",
    tier: 1,
    area: 5,
    features: ["F-HOST-OMP"],
    wave: "shipped",
    name: "OMP dist/reflex.js registers all 16 events and /reflex command lifecycle",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "make-guard.md",
          "---\non: tool\nmatch: command~^make\\b\ndo: block\n---\nUse just.\n",
          { trust: false },
        );
        sb.writeUserFile(
          "valid-flow.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^GO$",
            "---",
            "## facts",
            "from: command~^check$",
            "ok: yes",
            "## check",
            "when: ok=?",
            "act: command~^check$",
            "sets: ok",
            "Run check.",
            "## done",
            "when: ok=yes",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const driver = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "omp-t1-01" });
        const events = new Set(driver.registeredEvents());
        for (const ev of ALL_OMP_EVENTS) {
          assert(events.has(ev), `Expected OMP event ${ev} to be registered`);
        }
        assertContains(driver.lastNotify() ?? "", "1 untrusted");

        await driver.command("help");
        assertContains(driver.lastNotify() ?? "", "/reflex");

        await driver.command("status");
        assertContains(driver.lastNotify() ?? "", "0 loaded");

        const beforeTrust = await driver.toolCall("bash", { command: "make all" });
        assertEqual(beforeTrust.result, undefined);

        await driver.command("trust");
        assertContains(driver.lastNotify() ?? "", "trusted 1 file(s)");

        await driver.command("check");
        assertContains(driver.lastNotify() ?? "", "valid-flow");

        const blocked = await driver.toolCall("bash", { command: "make all" });
        assertDeepEqual(blocked.result, { block: true, reason: "Use just.\n— reflex project/make-guard" });

        await driver.command("pause");
        assertContains(driver.lastNotify() ?? "", "paused");
        const whilePaused = await driver.toolCall("bash", { command: "make all" });
        assertEqual(whilePaused.result, undefined);

        await driver.command("resume");
        assertContains(driver.lastNotify() ?? "", "resumed");
        const afterResume = await driver.toolCall("bash", { command: "make all" });
        assertDeepEqual(afterResume.result, { block: true, reason: "Use just.\n— reflex project/make-guard" });

        await driver.shutdown();
        const endRows = sb.readLogsOfKind("end");
        assertEqual(endRows.length, 1);
      });
    },
  },

  {
    id: "E2E-HOST-OMP-T1-02",
    tier: 1,
    area: 5,
    features: ["F-HOST-OMP"],
    wave: "shipped",
    name: "OMP before_agent_start { message }, message_start accounting, systemPrompt retry cache, and dispatch abort()",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "prep.md",
          "---\non: prompt\nmatch: text~omp-prep\ndo: inject\nonce: session\n---\nPrepared OMP context.\n",
        );
        sb.writeUserFile(
          "retry-shadow.md",
          "---\non: prompt\nmatch: text~omp-retry\ndo: inject\nstate: shadow\n---\nShadow retry probe.\n",
        );

        const driver = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-t1-02",
          newWriterId: () => "omp-t1-02",
        });

        // systemPrompt retry on a preparation without accepted message_start reuses cache without re-logging
        assertEqual(await driver.prompt("omp-retry", ["sys1"]), undefined);
        assertEqual(await driver.prompt("omp-retry", ["sys2"]), undefined);
        assertEqual(sb.readLogsOfKind("prompt").length, 1);
        assertEqual(sb.readLogsOfKind("fired").length, 1);

        // Active inject returns { message } and auto-dispatched message_start spends once: session
        const first = await driver.prompt("omp-prep", ["sys1"]);
        assertDeepEqual(first, {
          message: {
            customType: "reflex",
            content: "Prepared OMP context.",
            display: false,
          },
        });
        assertEqual(sb.readLogsOfKind("prompt").length, 2);
        assertEqual(sb.readLogsOfKind("fired").filter((r) => r.delivered === true).length, 1);

        // Second prompt of spent once: session logs shadow fired (delivered: false)
        assertEqual(await driver.prompt("omp-prep", ["sys1"]), undefined);
        assertEqual(sb.readLogsOfKind("fired").filter((r) => r.reflex === "prep" && r.delivered === false).length, 1);

        // Direct dispatch-only prompt block triggers ctx.abort() and returns undefined
        sb.writeUserFile(
          "abort-direct.md",
          "---\non: prompt\nmatch: text~abort-direct\ndo: block\n---\nDirect dispatch blocked.\n",
        );
        const aborted = await driver.prompt("abort-direct", ["sys1"]);
        assertEqual(aborted, undefined);
        assertEqual(driver.aborts, 1);
        assertContains(driver.lastNotify() ?? "", "reflex blocked:");
      });
    },
  },

  {
    id: "E2E-HOST-OMP-T1-03",
    tier: 1,
    area: 5,
    features: ["F-HOST-OMP"],
    wave: "shipped",
    name: "OMP tool_call multi-block join with \\n\\n and per-rule attribution",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile("01-first.md", "---\non: tool\nmatch: tool~^bash$,command~rm -rf\ndo: block\n---\nFirst block reason.\n");
        sb.writeUserFile("02-second.md", "---\non: tool\nmatch: tool~^bash$,command~rm -rf\ndo: block\n---\nSecond block reason.\n");

        const driver = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "omp-t1-03" });
        const call = await driver.toolCall("bash", { command: "rm -rf /tmp/x" });
        assertDefined(call.result);
        assert("block" in call.result && call.result.block === true);
        assertEqual(
          call.result.reason,
          "First block reason.\n— reflex user/01-first\n\nSecond block reason.\n— reflex user/02-second",
        );

        const fired = sb.readLogsOfKind("fired");
        assertEqual(fired.length, 2);
        assert(fired.every((r) => r.delivered === true && r.action === "block"));
      });
    },
  },

  {
    id: "E2E-HOST-OMP-T1-04",
    tier: 1,
    area: 5,
    features: ["F-HOST-OMP"],
    wave: "shipped",
    name: "OMP session_stop, tool_result isError & wall-time normalization, and async-result completion",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile("res-fail.md", "---\non: result\nmatch: text~OMP_FAIL\ndo: inject\nwhen: failed\n---\nError handler hint.\n");
        sb.writeUserFile("stop-inj.md", "---\non: stop\nmatch: text~Done\ndo: inject\n---\nCheck summary before exit.\n");
        sb.writeUserFile(
          "probe-flow.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~START_OMP",
            "---",
            "## facts",
            "from: command~^probe$",
            "ready: yes",
            "## probe",
            "when: ready=?",
            "act: command~^probe$",
            "sets: ready",
            "Run probe.",
            "## done",
            "when: ready=yes",
            "terminal: done",
            "Probe complete.",
          ].join("\n"),
        );

        const driver = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "omp-t1-04" });
        await driver.prompt("START_OMP");

        const stopBlocked = await driver.stop("Done.");
        assertDefined(stopBlocked);
        assert("decision" in stopBlocked && stopBlocked.decision === "block");
        assertContains(stopBlocked.reason, 'step "probe"');

        // isError: false must not fire `when: failed`
        const c1 = await driver.toolCall("bash", { command: "probe" });
        const r1 = await driver.toolResult("bash", { command: "probe" }, "OMP_FAIL", { toolCallId: c1.callId, isError: false });
        assertEqual(r1, undefined);

        // isError: true fires `when: failed`
        const c2 = await driver.toolCall("bash", { command: "probe" });
        const r2 = await driver.toolResult("bash", { command: "probe" }, "OMP_FAIL", { toolCallId: c2.callId, isError: true });
        assertDeepEqual(r2, { additionalContext: "Error handler hint." });

        // Corroborated Wall time trailer is stripped so FACT ready=yes advances flow
        const c3 = await driver.toolCall("bash", { command: "probe" });
        const r3 = await driver.toolResult(
          "bash",
          { command: "probe" },
          "ok\nFACT ready=yes\n\nWall time: 1.50 seconds",
          {
            toolCallId: c3.callId,
            isError: false,
            details: { wallTimeMs: 1500, wallTimeNoticeEmitted: true, exitCode: 0 },
          },
        );
        assertDeepEqual(r3, { additionalContext: 'Flow probe-flow, step "done": Probe complete.' });

        // session_stop inject continues at most once per turn, rearms on turnStart
        const s1 = await driver.stop("Done.");
        assertDeepEqual(s1, { continue: true, additionalContext: "Check summary before exit." });
        const s2 = await driver.stop("Done.");
        assertEqual(s2, undefined);
        await driver.turnStart();
        const s3 = await driver.stop("Done.");
        assertDeepEqual(s3, { continue: true, additionalContext: "Check summary before exit." });

        // async-result via message_end settles background bash job
        sb.writeUserFile(
          "asyncflow.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~ASYNC_FLOW",
            "---",
            "## facts",
            "from: command~^bgprobe$",
            "done: yes",
            "## runbg",
            "when: done=?",
            "act: command~^bgprobe$",
            "sets: done",
            "Run bgprobe.",
            "## finished",
            "when: done=yes",
            "terminal: done",
            "Async done.",
          ].join("\n"),
        );
        await driver.turnStart();
        await driver.prompt("ASYNC_FLOW");
        const bg = await driver.toolCall("bash", { command: "bgprobe" });
        await driver.toolResult("bash", { command: "bgprobe" }, "launched", {
          toolCallId: bg.callId,
          details: { async: { state: "running", type: "bash", jobId: "job-1" } },
        });

        const asyncMsg = {
          role: "custom",
          customType: "async-result",
          attribution: "agent",
          display: true,
          timestamp: 1_700_000_000_000,
          content: "<system-notice>\nBackground job job-1 has completed.\nResume your work using the result below.\nfinished\nFACT done=yes\n</system-notice>",
          details: {
            meta: { source: { type: "report", value: "background job delivery" } },
            jobs: [{ jobId: "job-1", type: "bash", status: "completed", durationMs: 1200 }],
          },
        };
        await driver.messageEnd(asyncMsg);
        assert(
          sb.readLogsOfKind("flow").some((r) => r.flow === "user/asyncflow" && r.intake === "async-result" && r.job === "job-1"),
          "Expected async-result intake flow log row",
        );
        assert(
          driver.messages.some(
            (m) =>
              m.message.customType === "reflex" &&
              m.message.content.includes('step "finished"') &&
              m.options?.deliverAs === "nextTurn",
          ),
          "Expected async-result to deliver settled step via sendMessage",
        );
      });
    },
  },

  {
    id: "E2E-HOST-OMP-T1-05",
    tier: 1,
    area: 5,
    features: ["F-HOST-OMP"],
    wave: "shipped",
    name: "OMP held write (reflex:replay <8hex>) and session_branch rewind",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "plan.md",
          "---\non: tool\nmatch: path~^lib/\ndo: block\nonce: session\n---\nMap blast radius first.\n",
        );
        sb.writeUserFile(
          "once-cmd.md",
          "---\non: tool\nmatch: command~^alpha$\ndo: inject\nonce: session\n---\nALPHA\n",
        );

        const driver = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "omp-t1-05" });
        const payload = { path: "lib/a.ts", content: "LONG_HELD_BODY" };
        const blocked = await driver.toolCall("write", payload);
        assertDefined(blocked.result);
        assert("block" in blocked.result && blocked.result.block === true);
        assertContains(blocked.result.reason, "\n— reflex user/plan");
        const id = extractReplayId(blocked.result.reason);
        assertMatches(id, /^[0-9a-f]{8}$/);

        const replayed = await driver.toolCall("write", { path: "lib/a.ts", content: `reflex:replay ${id}` });
        assertDeepEqual(replayed.result, { input: payload });
        const toolRow = sb.readLogsOfKind("tool").find((r) => r.call === replayed.callId);
        assertDefined(toolRow);
        assertEqual(toolRow.retry, true);
        assertEqual(toolRow.replay, id);

        const prefix = driver.entries();
        const firstAlpha = await driver.toolCall("bash", { command: "alpha" });
        assertDeepEqual(firstAlpha.result, { additionalContext: "ALPHA" });
        const spentAlpha = await driver.toolCall("bash", { command: "alpha" });
        assertEqual(spentAlpha.result, undefined);

        await driver.branchSession(prefix);
        const rearmedAlpha = await driver.toolCall("bash", { command: "alpha" });
        assertDeepEqual(rearmedAlpha.result, { additionalContext: "ALPHA" });
      });
    },
  },

  // =========================================================================
  // F-HOST-OMP — TIER 2 (5 Cases: all shipped)
  // =========================================================================
  {
    id: "E2E-HOST-OMP-T2-01",
    tier: 2,
    area: 5,
    features: ["F-HOST-OMP"],
    wave: "shipped",
    name: "OMP non-throwing exception guard across UI, confirm, branch read, exec, and Date.now",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile("blk.md", "---\non: tool\nmatch: command~^blk$\ndo: block\n---\nBlocked.\n");
        sb.writeUserFile("ask.md", "---\non: tool\nmatch: command~^ask$\ndo: ask\n---\nAsk tool.\n");
        sb.writeUserFile("pask.md", "---\non: prompt\nmatch: text~^pask$\ndo: ask\n---\nAsk prompt.\n");

        const driver = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-t2-01",
          confirm: () => {
            throw new Error("confirm boom");
          },
          select: () => {
            throw new Error("select boom");
          },
          exec: () => {
            throw new Error("exec boom");
          },
        });
        driver.ctx.ui.notify = () => {
          throw new Error("notify boom");
        };

        const realNow = Date.now;
        try {
          Date.now = () => {
            throw new Error("clock boom");
          };
          const blk = await driver.toolCall("bash", { command: "blk" });
          assertDeepEqual(blk.result, { block: true, reason: "Blocked.\n— reflex user/blk" });
        } finally {
          Date.now = realNow;
        }

        const askTool = await driver.toolCall("bash", { command: "ask" });
        assertDeepEqual(askTool.result, { block: true, reason: "Ask tool.\n— reflex user/ask" });

        const askPrompt = await driver.input("pask");
        assertDeepEqual(askPrompt, { handled: true });

        driver.ctx.sessionManager.getBranch = () => {
          throw new Error("branch read boom");
        };
        const nav = await driver.emit("session_branch", { reason: "branch" });
        assertEqual(nav, undefined);

        const stillBlocked = await driver.toolCall("bash", { command: "blk" });
        assertDeepEqual(stillBlocked.result, { block: true, reason: "Blocked.\n— reflex user/blk" });
      });
    },
  },

  {
    id: "E2E-HOST-OMP-T2-02",
    tier: 2,
    area: 5,
    features: ["F-HOST-OMP"],
    wave: "shipped",
    name: "OMP invalid reflex:replay fail-closed (unknown id, wrong tool, consumed id, still-blocked hold)",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile("once-write.md", "---\non: tool\nmatch: tool~^write$,path~^lib/\ndo: block\nonce: session\n---\nWrite once.\n");
        sb.writeUserFile("always-edit.md", "---\non: tool\nmatch: tool~^edit$,path~^lib/\ndo: block\n---\nAlways edit block.\n");

        const driver = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "omp-t2-02" });
        const held = await driver.toolCall("write", { path: "lib/x.ts", content: "WRITE_BODY" });
        assertDefined(held.result);
        assert("block" in held.result);
        const id = extractReplayId(held.result.reason);
        assertMatches(id, /^[0-9a-f]{8}$/);

        const unknown = await driver.toolCall("write", { path: "lib/x.ts", content: "reflex:replay 00000000" });
        assert(unknown.result !== undefined && "block" in unknown.result && unknown.result.block === true);

        const wrongTool = await driver.toolCall("edit", { path: "lib/x.ts", input: `reflex:replay ${id}` });
        assert(wrongTool.result !== undefined && "block" in wrongTool.result && wrongTool.result.block === true);

        const valid = await driver.toolCall("write", { path: "lib/x.ts", content: `reflex:replay ${id}` });
        assertDeepEqual(valid.result, { input: { path: "lib/x.ts", content: "WRITE_BODY" } });

        const consumed = await driver.toolCall("write", { path: "lib/x.ts", content: `reflex:replay ${id}` });
        assert(consumed.result !== undefined && "block" in consumed.result && consumed.result.block === true);

        const editHold = await driver.toolCall("edit", {
          path: "lib/y.ts",
          edits: [{ oldText: "a", newText: "b" }],
        });
        assertDefined(editHold.result);
        assert("block" in editHold.result);
        const editId = extractReplayId(editHold.result.reason);
        assertMatches(editId, /^[0-9a-f]{8}$/);

        const stillBlocked = await driver.toolCall("edit", { path: "lib/y.ts", input: `reflex:replay ${editId}` });
        assertDefined(stillBlocked.result);
        assert("block" in stillBlocked.result && stillBlocked.result.block === true);
        assertEqual(extractReplayId(stillBlocked.result.reason), editId);
        assert(
          sb.readLogsOfKind("tool").some((r) => r.tool === "edit" && r.retry === true && r.replay === editId),
          "Still-blocked replay must log retry: true with original replay id",
        );
      });
    },
  },

  {
    id: "E2E-HOST-OMP-T2-03",
    tier: 2,
    area: 5,
    features: ["F-HOST-OMP"],
    wave: "shipped",
    name: "OMP input { handled: true } on prompt block/refused ask, approved ask bridge, and /command bypass",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile("pblock.md", "---\non: prompt\nmatch: text~^blk$\ndo: block\n---\nPrompt blocked.\n");
        sb.writeUserFile("pask.md", "---\non: prompt\nmatch: text~^ask$\ndo: ask\n---\nConfirm prompt?\n");
        sb.writeUserFile("slash-trap.md", "---\non: prompt\nmatch: text~help\ndo: block\n---\nShould not block slash.\n");

        const d1 = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-t2-03-d1",
          newWriterId: () => "omp-t2-03-d1",
          hasUI: true,
          confirm: () => false,
        });
        assertDeepEqual(await d1.input("blk"), { handled: true });
        assertDeepEqual(await d1.input("ask"), { handled: true });
        assertEqual(await d1.input("/help"), undefined);
        assertEqual(sb.readLogsOfKind("override").length, 0);

        const d2 = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-t2-03-d2",
          newWriterId: () => "omp-t2-03-d2",
          hasUI: false,
        });
        assertDeepEqual(await d2.input("ask"), { handled: true });
        const d2Ask = sb.readLogsOfKind("fired").filter((r) => r.session === "omp-t2-03-d2" && r.reflex === "pask");
        assertEqual(d2Ask.length, 1);
        assertEqual(d2Ask[0]?.delivered, false);

        const d3 = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-t2-03-d3",
          newWriterId: () => "omp-t2-03-d3",
          hasUI: true,
          confirm: () => true,
        });
        assertEqual(await d3.input("ask"), undefined);
        assertEqual(sb.readLogsOfKind("override").length, 1);
        await d3.prompt("ask");
        const d3Prompts = sb.readLogsOfKind("prompt").filter((r) => r.session === "omp-t2-03-d3");
        assertEqual(d3Prompts.length, 1, "Approved ingress ask bridge must not log duplicate prompt row");
      });
    },
  },

  {
    id: "E2E-HOST-OMP-T2-04",
    tier: 2,
    area: 5,
    features: ["F-HOST-OMP"],
    wave: "shipped",
    name: "OMP compaction snapshot preservation (session_before_compact/session_compact, ttl, blocks, spentTurn, paused, rebuild)",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeConfig({ maxStopBlocks: 2, flowStuckAfter: 10 });
        sb.writeUserFile("once-turn.md", "---\non: tool\nmatch: command~^turn-only$\ndo: inject\n---\nTURN\n");
        sb.writeUserFile("once-sess.md", "---\non: tool\nmatch: command~^sess-only$\ndo: inject\nonce: session\n---\nSESS\n");
        sb.writeUserFile(
          "ttlflow.md",
          [
            "---",
            "flow: 1",
            "ttl: 2t",
            "start: prompt text~COMPACT_START",
            "---",
            "## facts",
            "from: command~^(probe|publish)$",
            "ready: yes",
            "done: yes",
            "## probe",
            "when: ready=?",
            "act: command~^probe$",
            "sets: ready",
            "recap: Probe again.",
            "Probe in full.",
            "## publish",
            "when: ready=yes, done=?",
            "act: command~^publish$",
            "sets: done",
            "Publish in full.",
            "## done",
            "when: ready=yes, done=yes",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const d1 = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "omp-t2-04-a" });
        await d1.prompt("COMPACT_START");
        assertDeepEqual((await d1.toolCall("bash", { command: "turn-only" })).result, { additionalContext: "TURN" });
        assertDeepEqual((await d1.toolCall("bash", { command: "sess-only" })).result, { additionalContext: "SESS" });

        // Set fact ready=yes so ttl: 2t baseline is active, then consume 1 of 2 ttl calls (`ls`)
        const pCall = await d1.toolCall("bash", { command: "probe" });
        await d1.toolResult("bash", { command: "probe" }, "FACT ready=yes", { toolCallId: pCall.callId });
        await d1.toolCall("bash", { command: "ls" });

        // session_before_compact alone is a no-op
        assertEqual(await d1.emit("session_before_compact", {}), undefined);

        // session_compact preserves spentTurn, spent, and ttl baseline
        assertEqual(await d1.emit("session_compact", {}), undefined);

        // Next call (`pwd`, 2nd call since `ready=yes`) expires ttl: 2t and emits recap!
        const expired = await d1.toolCall("bash", { command: "pwd" });
        assertDefined(expired.result);
        assert("additionalContext" in expired.result);
        assertContains(expired.result.additionalContext, "Probe again.");

        // spentTurn and once: session survived compaction
        assertEqual((await d1.toolCall("bash", { command: "turn-only" })).result, undefined, "spentTurn must survive compaction");
        assertEqual((await d1.toolCall("bash", { command: "sess-only" })).result, undefined, "once: session must survive compaction");

        // paused state survives compaction
        await d1.command("pause");
        await d1.emit("session_compact", {});
        assertEqual(await d1.stop("Done."), undefined, "paused state must survive compaction");
        const pausedCompactedEntries = d1
          .entries()
          .filter((e) => e.type !== "message" && e.type === "custom" && typeof e.customType === "string" && e.customType.startsWith("dev.reflex."));
        assert(pausedCompactedEntries.length > 0, "Expected dev.reflex.* entries while paused");
        await d1.command("resume");

        // Two stop blocks hit maxStopBlocks: 2 across compaction
        const sb1 = await d1.stop("Done.");
        assert(sb1 !== undefined && "decision" in sb1 && sb1.decision === "block");
        await d1.emit("session_compact", {});
        const sb2 = await d1.stop("Done.");
        assert(sb2 !== undefined && "decision" in sb2 && sb2.decision === "block");
        assertEqual(await d1.stop("Done."), undefined, "maxStopBlocks=2 braked");

        // Factory rebuild keeping ONLY dev.reflex.* entries (dropping type === "message" entries)
        // retains durable state (spent, flow facts/brake, and paused)
        const postCompactEntries = d1
          .entries()
          .filter((e) => e.type !== "message" && e.type === "custom" && typeof e.customType === "string" && e.customType.startsWith("dev.reflex."));
        assert(postCompactEntries.length > 0, "Expected dev.reflex.* entries after compaction");
        const d2 = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-t2-04-a-rebuilt",
          branch: postCompactEntries,
        });
        const rebuiltCall = await d2.toolCall("bash", { command: "sess-only" });
        assertDeepEqual(
          rebuiltCall.result,
          { additionalContext: 'Flow ttlflow, step "publish": Publish in full.' },
        );
        assertEqual(
          sb.readLogsOfKind("fired").filter((r) => r.session === "omp-t2-04-a-rebuilt" && r.reflex === "sess-only" && r.delivered === true).length,
          0,
          "once: session must remain spent without message entries",
        );
        assertEqual(await d2.stop("Done."), undefined, "braked flow and ready=yes facts must remain braked across rebuild without message entries");

        const dPaused = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-t2-04-paused-rebuilt",
          branch: pausedCompactedEntries,
        });
        assertEqual(await dPaused.stop("Done."), undefined, "paused state must survive dev.reflex.* rebuild");
        assertEqual((await dPaused.toolCall("bash", { command: "turn-only" })).result, undefined, "paused rebuild must suppress turn-only");
      });

      // Part B: stopInjectedThisTurn survives compaction
      await ctx.withSandbox(async (sb2) => {
        sb2.writeUserFile("stop-inj.md", "---\non: stop\nmatch: text~Done\ndo: inject\n---\nSTOP_INJECT\n");
        const d = await startOmpDriver({ cwd: sb2.repo, sandbox: sb2, sessionId: "omp-t2-04-b" });
        assertDeepEqual(await d.stop("Done."), { continue: true, additionalContext: "STOP_INJECT" });
        await d.emit("session_compact", {});
        assertEqual(await d.stop("Done."), undefined, "stopInjectedThisTurn must survive compaction");
      });

      // Part C: session_compact re-reads compacted branch while preserving turn-local spentTurn (catches no-op session_compact)
      await ctx.withSandbox(async (sb3) => {
        sb3.writeUserFile("once-turn.md", "---\non: tool\nmatch: command~^turn-only$\ndo: inject\n---\nTURN\n");
        sb3.writeUserFile("once-sess.md", "---\non: tool\nmatch: command~^sess-only$\ndo: inject\nonce: session\n---\nSESS\n");
        const d = await startOmpDriver({ cwd: sb3.repo, sandbox: sb3, sessionId: "omp-t2-04-c" });
        assertDeepEqual((await d.toolCall("bash", { command: "turn-only" })).result, { additionalContext: "TURN" });
        assertDeepEqual((await d.toolCall("bash", { command: "sess-only" })).result, { additionalContext: "SESS" });
        await d.command("pause");
        d.ctx.sessionManager.getBranch = () => [];
        await d.emit("session_compact", {});
        assertEqual((await d.toolCall("bash", { command: "turn-only" })).result, undefined, "spentTurn must survive session_compact");
        assertDeepEqual((await d.toolCall("bash", { command: "sess-only" })).result, { additionalContext: "SESS" });
      });
    },
  },

  {
    id: "E2E-HOST-OMP-T2-05",
    tier: 2,
    area: 5,
    features: ["F-HOST-OMP"],
    wave: "shipped",
    name: "OMP REFLEX_HOST_VERSION semver validation & session row diagnostics (hostVersion, hostRulebook)",
    async run(ctx) {
      const rulebookHash = readDistRulebookHash(ctx.repoRoot);

      await ctx.withSandbox(async (sb) => {
        await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-ver-valid",
          newWriterId: () => "omp-ver-valid",
          env: { REFLEX_HOST_VERSION: "19.3.0" },
        });
        await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-ver-bad",
          newWriterId: () => "omp-ver-bad",
          env: { REFLEX_HOST_VERSION: "not-a-version" },
        });
        await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-ver-leading-zero",
          newWriterId: () => "omp-ver-leading-zero",
          env: { REFLEX_HOST_VERSION: "01.0.0" },
        });

        const sessions = sb.readLogsOfKind("session");
        const valid = sessions.find((r) => r.session === "omp-ver-valid");
        const bad = sessions.find((r) => r.session === "omp-ver-bad");
        const zero = sessions.find((r) => r.session === "omp-ver-leading-zero");

        assertDefined(valid);
        assertEqual(valid.host, "omp");
        assertEqual(valid.hostVersion, "19.3.0");
        assertEqual(valid.hostRulebook, rulebookHash);

        assertDefined(bad);
        assertEqual(bad.host, "omp");
        assertEqual(bad.hostVersion, undefined);
        assertEqual(bad.hostRulebook, rulebookHash);

        assertDefined(zero);
        assertEqual(zero.host, "omp");
        assertEqual(zero.hostVersion, undefined);
        assertEqual(zero.hostRulebook, rulebookHash);
      });
    },
  },

  // =========================================================================
  // F-HOST-PI — TIER 1 (5 Cases: all v0.2-target)
  // =========================================================================
  {
    id: "E2E-HOST-PI-T1-01",
    tier: 1,
    area: 5,
    features: ["F-HOST-PI"],
    wave: "v0.2-target",
    name: "Pi dist/reflex-pi.js registers Pi 1.7.0 events, injects before_agent_start, runs /reflex status, and logs host: pi",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "pi-hello.md",
          "---\non: prompt\nmatch: text~pi-hello\ndo: inject\n---\nPi prompt guidance.\n",
        );

        const pi = await startPiDriver({ cwd: sb.repo, sandbox: sb, sessionId: "pi-t1-01" });
        const events = new Set(pi.registeredEvents());
        for (const ev of ["session_start", "input", "before_agent_start", "tool_call", "tool_result", "session_shutdown"]) {
          assert(events.has(ev), `Expected Pi event ${ev} to be registered`);
        }
        assert(events.has("agent_before_settle") || events.has("agent_end"), "Expected Pi settle/end event");

        const prep = await pi.emit("before_agent_start", {
          messageType: "user",
          prompt: "pi-hello",
          systemPrompt: "",
        });
        assertDeepEqual(prep, {
          message: {
            customType: "reflex",
            content: "Pi prompt guidance.",
            display: false,
          },
        });

        await pi.command("status");
        assert(
          pi.notifies.some((n) => n.message.includes("1 loaded") || n.message.includes("1 active")),
          "Expected /reflex status notification with loaded rule count",
        );

        const sessions = sb.readLogsOfKind("session");
        assert(sessions.some((s) => s.host === "pi" && s.session === "pi-t1-01"), "Expected session row with host: pi");
      });
    },
  },

  {
    id: "E2E-HOST-PI-T1-02",
    tier: 1,
    area: 5,
    features: ["F-HOST-PI"],
    wave: "v0.2-target",
    name: "Pi input event veto returns { action: 'handled' } with provenance notification and fired log",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "forbid-pi.md",
          "---\non: prompt\nmatch: text~^forbid-pi$\ndo: block\n---\nBlocked in Pi.\n",
        );

        const pi = await startPiDriver({ cwd: sb.repo, sandbox: sb, sessionId: "pi-t1-02" });
        const res = await pi.emit("input", { text: "forbid-pi", source: "interactive" });
        assertDeepEqual(res, { action: "handled" });
        assert(
          pi.notifies.some((n) => n.message.includes("Blocked in Pi.") || n.message.includes("reflex project/forbid-pi")),
          "Expected Pi notification on prompt block",
        );
        const fired = sb.readLogsOfKind("fired");
        assert(
          fired.some((r) => r.event === "prompt" && r.action === "block" && r.delivered === true),
          "Expected delivered prompt block fired row",
        );
      });
    },
  },

  {
    id: "E2E-HOST-PI-T1-03",
    tier: 1,
    area: 5,
    features: ["F-HOST-PI"],
    wave: "v0.2-target",
    name: "Pi tool_result appends { type: 'text', text } to event.content without additionalContext",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "pi-hint.md",
          "---\non: result\nmatch: tool~^bash$,text~NEED_PI_HINT\ndo: inject\n---\nFollow Pi result guidance.\n",
        );

        const pi = await startPiDriver({ cwd: sb.repo, sandbox: sb, sessionId: "pi-t1-03" });
        await pi.emit("tool_call", { toolName: "bash", toolCallId: "pi-c1", input: { command: "echo ok" } });
        const res = (await pi.emit("tool_result", {
          toolName: "bash",
          toolCallId: "pi-c1",
          input: { command: "echo ok" },
          isError: false,
          content: [{ type: "text", text: "NEED_PI_HINT output" }],
        })) as { content?: { type: string; text: string }[]; additionalContext?: unknown } | undefined;

        assertDefined(res);
        assert(Array.isArray(res.content), "Expected tool_result patch to return content array");
        assertEqual(res.content[0]?.text, "NEED_PI_HINT output");
        assert(
          res.content.slice(1).some((c) => c.type === "text" && c.text.includes("Follow Pi result guidance.")),
          "Expected appended text content block with rule body",
        );
        assertEqual(res.additionalContext, undefined, "Pi tool_result must not use OMP-only additionalContext");
      });
    },
  },

  {
    id: "E2E-HOST-PI-T1-04",
    tier: 1,
    area: 5,
    features: ["F-HOST-PI"],
    wave: "v0.2-target",
    name: "Pi agent_before_settle / agent_end stop enforcement returns { entries, continue: true }",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "pi-stop-block.md",
          "---\non: stop\nonce: session\nmatch: text~Done\ndo: block\n---\nVerify before finishing in Pi.\n",
        );

        const pi = await startPiDriver({ cwd: sb.repo, sandbox: sb, sessionId: "pi-t1-04" });
        await pi.emit("before_agent_start", { messageType: "user", prompt: "go", systemPrompt: "" });
        const messages = [{ role: "assistant", content: [{ type: "text", text: "Done." }] }];
        await pi.emit("agent_end", { messages });

        const settle = (await pi.emit("agent_before_settle", {
          entries: [],
          continue: false,
          messages,
        })) as { continue?: boolean; entries?: { type?: string; customType?: string; content?: string }[] } | undefined;

        assertDefined(settle);
        assertEqual(settle.continue, true);
        assert(Array.isArray(settle.entries), "Expected agent_before_settle entries array");
        assert(
          settle.entries.some(
            (e) =>
              e.type === "custom_message" &&
              e.customType === "reflex" &&
              typeof e.content === "string" &&
              e.content.includes("Verify before finishing in Pi.") &&
              e.content.includes("— reflex project/pi-stop-block"),
          ),
          "Expected custom_message entry with block reason and provenance suffix",
        );
        assert(
          sb.readLogsOfKind("fired").some((r) => r.event === "stop" && r.action === "block" && r.delivered === true),
        );
      });
    },
  },

  {
    id: "E2E-HOST-PI-T1-05",
    tier: 1,
    area: 5,
    features: ["F-HOST-PI"],
    wave: "v0.2-target",
    name: "scripts/install.sh --pi / install.ps1 -Pi installs dist/reflex-pi.js to isolated ~/.pi/agent/extensions/reflex.js",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const res =
          process.platform === "win32"
            ? await runProcess("pwsh", ["-NoProfile", "-File", "scripts/install.ps1", "-Pi"], {
                cwd: ctx.repoRoot,
                env: sb.env(),
              })
            : await runProcess("sh", ["scripts/install.sh", "--pi"], {
                cwd: ctx.repoRoot,
                env: sb.env(),
              });
        assertEqual(res.status, 0, `Pi installer failed: ${res.stderr}`);

        const installedPath = join(sb.piAgentDir, "extensions", "reflex.js");
        assert(existsSync(installedPath), `Expected installed Pi extension at ${installedPath}`);

        const distPiPath = join(ctx.repoRoot, "dist", "reflex-pi.js");
        assert(existsSync(distPiPath), "Expected dist/reflex-pi.js to exist");
        assertDeepEqual(readFileSync(installedPath), readFileSync(distPiPath));

        const driver = await PiBundleDriver.create({
          cwd: sb.repo,
          sandbox: sb,
          distRelPath: installedPath,
          sessionId: "pi-t1-05",
        });
        await driver.emit("session_start", {});
        assert(sb.readLogsOfKind("session").some((s) => s.host === "pi" && s.session === "pi-t1-05"));
      });
    },
  },

  // =========================================================================
  // F-HOST-PI — TIER 2 (5 Cases: all v0.2-target)
  // =========================================================================
  {
    id: "E2E-HOST-PI-T2-01",
    tier: 2,
    area: 5,
    features: ["F-HOST-PI"],
    wave: "v0.2-target",
    name: "Pi 2-arg setLabel guard prevents 1-arg OMP label leak",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile("blk.md", "---\non: tool\nmatch: command~^blk-echo\ndo: block\n---\nBlocked echo.\n");
        sb.writeProjectFile("ok.md", "---\non: result\nmatch: tool~^bash$,text~OK_ECHO\ndo: inject\n---\nEcho ok.\n");
        const pi = await startPiDriver({ cwd: sb.repo, sandbox: sb, sessionId: "pi-t2-01" });
        await pi.emit("before_agent_start", { messageType: "user", prompt: "hi", systemPrompt: "" });

        const blk = await pi.emit("tool_call", { toolName: "bash", toolCallId: "c0", input: { command: "blk-echo" } });
        assertDeepEqual(blk, { block: true, reason: "Blocked echo.\n— reflex project/blk" });

        await pi.emit("tool_call", { toolName: "bash", toolCallId: "c1", input: { command: "echo 1" } });
        const res = (await pi.emit("tool_result", {
          toolName: "bash",
          toolCallId: "c1",
          input: { command: "echo 1" },
          isError: false,
          content: [{ type: "text", text: "OK_ECHO" }],
        })) as { content?: { type: string; text: string }[]; additionalContext?: unknown } | undefined;
        assertDefined(res);
        assert(Array.isArray(res.content), "Expected tool_result inject to return content array");
        assert(
          res.content.slice(1).some((c) => c.type === "text" && c.text.includes("Echo ok.")),
          "Expected tool_result inject to append Echo ok.",
        );
        assertEqual(res.additionalContext, undefined, "Pi tool_result must not use OMP-only additionalContext");

        await pi.command("status");

        assertEqual(pi.labelCalls.length, 0, "Pi adapter must not leak 1-arg OMP pi.setLabel('Reflex') calls");
      });
    },
  },

  {
    id: "E2E-HOST-PI-T2-02",
    tier: 2,
    area: 5,
    features: ["F-HOST-PI"],
    wave: "v0.2-target",
    name: "Pi gracefully degrades without ctx.agent, timers, or pi.exec and supports REFLEX_KIND",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile("danger.md", "---\non: tool\nmatch: tool~^bash$,command~danger\ndo: block\n---\nDanger blocked.\n");
        sb.writeProjectFile("coder-only.md", "---\non: result\nmatch: tool~^bash$,text~LINT_TRIGGER\ndo: inject\nwhen: kind:coder\n---\nCoder lint hint.\n");

        const pi = await startPiDriver({ cwd: sb.repo, sandbox: sb, sessionId: "pi-t2-02" });
        const blk = await pi.emit("tool_call", { toolName: "bash", toolCallId: "c1", input: { command: "danger" } });
        assertDeepEqual(blk, { block: true, reason: "Danger blocked.\n— reflex project/danger" });

        // Without REFLEX_KIND and without ctx.agent, kind:coder does not fire
        await pi.emit("tool_call", { toolName: "bash", toolCallId: "c2", input: { command: "lint" } });
        const noKind = await pi.emit("tool_result", {
          toolName: "bash",
          toolCallId: "c2",
          input: { command: "lint" },
          isError: false,
          content: [{ type: "text", text: "LINT_TRIGGER output" }],
        });
        assertEqual(noKind, undefined);

        // With REFLEX_KIND=coder (even without ctx.agent), kind:coder fires via stock Pi tool_result { content }
        const piCoder = await startPiDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "pi-t2-02-coder",
          env: { REFLEX_KIND: "coder" },
        });
        await piCoder.emit("tool_call", { toolName: "bash", toolCallId: "c3", input: { command: "lint" } });
        const withKind = (await piCoder.emit("tool_result", {
          toolName: "bash",
          toolCallId: "c3",
          input: { command: "lint" },
          isError: false,
          content: [{ type: "text", text: "LINT_TRIGGER output" }],
        })) as { content?: { type: string; text: string }[]; additionalContext?: unknown } | undefined;
        assertDefined(withKind);
        assert(Array.isArray(withKind.content), "Expected tool_result patch to return content array");
        assertEqual(withKind.content[0]?.type, "text");
        assertEqual(withKind.content[0]?.text, "LINT_TRIGGER output");
        assert(
          withKind.content.slice(1).some((c) => c.type === "text" && c.text.includes("Coder lint hint.")),
          "Expected appended text content block with Coder lint hint.",
        );
        assertEqual(withKind.additionalContext, undefined, "Pi tool_result must not emit OMP-only additionalContext");
      });
    },
  },

  {
    id: "E2E-HOST-PI-T2-03",
    tier: 2,
    area: 5,
    features: ["F-HOST-PI"],
    wave: "v0.2-target",
    name: "Pi tool_call block and ask fail-closed with hasUI true (declined) and hasUI false",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile("pi-blk.md", "---\non: tool\nmatch: command~pi-blk\ndo: block\n---\nPi blocked.\n");
        sb.writeProjectFile("pi-ask.md", "---\non: tool\nmatch: command~pi-ask\ndo: ask\n---\nPi ask?\n");

        const piUI = await startPiDriver({ cwd: sb.repo, sandbox: sb, sessionId: "pi-t2-03-ui", hasUI: true });
        const blk = await piUI.emit("tool_call", { toolName: "bash", toolCallId: "c1", input: { command: "pi-blk" } });
        assertDeepEqual(blk, { block: true, reason: "Pi blocked.\n— reflex project/pi-blk" });

        const askDeclined = (await piUI.emit("tool_call", {
          toolName: "bash",
          toolCallId: "c2",
          input: { command: "pi-ask" },
        })) as { block?: boolean; reason?: string } | undefined;
        assertDefined(askDeclined);
        assertEqual(askDeclined.block, true);
        assertContains(askDeclined.reason ?? "", "Pi ask?");
        assertContains(askDeclined.reason ?? "", "— reflex project/pi-ask");

        const piHeadless = await startPiDriver({ cwd: sb.repo, sandbox: sb, sessionId: "pi-t2-03-noui", hasUI: false });
        const askNoUI = (await piHeadless.emit("tool_call", {
          toolName: "bash",
          toolCallId: "c3",
          input: { command: "pi-ask" },
        })) as { block?: boolean; reason?: string } | undefined;
        assertDefined(askNoUI);
        assertEqual(askNoUI.block, true);
        assertContains(askNoUI.reason ?? "", "— reflex project/pi-ask");

        const fired = sb.readLogsOfKind("fired");
        assert(fired.some((r) => r.session === "pi-t2-03-ui" && r.reflex === "pi-ask" && r.delivered === true));
        assert(fired.some((r) => r.session === "pi-t2-03-noui" && r.reflex === "pi-ask" && r.delivered === false));
      });
    },
  },

  {
    id: "E2E-HOST-PI-T2-04",
    tier: 2,
    area: 5,
    features: ["F-HOST-PI"],
    wave: "v0.2-target",
    name: "data/hosts.json & dist/hosts.json define 'pi' capabilities and REFLEX_HOST_VERSION logs on session row",
    async run(ctx) {
      const dataHosts = JSON.parse(readFileSync(join(ctx.repoRoot, "data", "hosts.json"), "utf8")) as {
        rules: { host: string }[];
      };
      assert(dataHosts.rules.some((r) => r.host === "pi"), "data/hosts.json must contain a 'pi' rule");

      const distHosts = JSON.parse(readFileSync(join(ctx.repoRoot, "dist", "hosts.json"), "utf8")) as {
        rulebookHash: string;
        hosts: { host: string }[];
      };
      assert(distHosts.hosts.some((h) => h.host === "pi"), "dist/hosts.json must contain a 'pi' entry");

      await ctx.withSandbox(async (sb) => {
        const pi = await startPiDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "pi-t2-04",
          env: { REFLEX_HOST_VERSION: "1.7.0" },
        });
        await pi.command("status");

        const row = sb.readLogsOfKind("session").find((s) => s.session === "pi-t2-04");
        assertDefined(row);
        assertEqual(row.host, "pi");
        assertEqual(row.hostVersion, "1.7.0");
        assertEqual(row.hostRulebook, distHosts.rulebookHash);
      });
    },
  },

  {
    id: "E2E-HOST-PI-T2-05",
    tier: 2,
    area: 5,
    features: ["F-HOST-PI"],
    wave: "v0.2-target",
    name: "Pi session_shutdown idempotency and session_start (reason: new) once: session isolation",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "pi-once.md",
          "---\non: prompt\nmatch: text~pi-once\ndo: inject\nonce: session\n---\nPi once per session.\n",
        );

        const s1 = await startPiDriver({ cwd: sb.repo, sandbox: sb, sessionId: "pi-s1" });
        const p1 = await s1.emit("before_agent_start", { messageType: "user", prompt: "pi-once", systemPrompt: "" });
        assertDeepEqual(p1, { message: { customType: "reflex", content: "Pi once per session.", display: false } });
        const p2 = await s1.emit("before_agent_start", { messageType: "user", prompt: "pi-once", systemPrompt: "" });
        assertEqual(p2, undefined, "once: session should be spent on 2nd prompt in pi-s1");
        assertEqual(
          sb.readLogsOfKind("fired").filter((r) => r.reflex === "pi-once" && r.delivered === true).length,
          1,
          "Expected 1 delivered: true fired row in pi-s1",
        );

        await s1.emit("session_shutdown", { reason: "new" });
        await s1.emit("session_shutdown", { reason: "new" });
        assertEqual(sb.readLogsOfKind("end").filter((r) => r.session === "pi-s1").length, 1);

        const s2 = await PiBundleDriver.create({ cwd: sb.repo, sandbox: sb, sessionId: "pi-s2" });
        await s2.emit("session_start", {
          reason: "new",
          previousSessionFile: join(sb.home, "pi-s1.jsonl"),
        });
        const sessions = sb.readLogsOfKind("session");
        assert(sessions.length >= 2, `Expected at least 2 session rows across pi-s1 and pi-s2, got ${sessions.length}`);
        assert(
          sessions.some((r) => r.session === "pi-s2" && r.host === "pi"),
          "Expected session row for pi-s2 with host: pi",
        );

        const p3 = await s2.emit("before_agent_start", { messageType: "user", prompt: "pi-once", systemPrompt: "" });
        assertDeepEqual(p3, { message: { customType: "reflex", content: "Pi once per session.", display: false } });
        assertEqual(
          sb.readLogsOfKind("fired").filter((r) => r.reflex === "pi-once" && r.delivered === true).length,
          2,
          "Expected 2 delivered: true fired rows across pi-s1 and pi-s2",
        );
        const p4 = await s2.emit("before_agent_start", { messageType: "user", prompt: "pi-once", systemPrompt: "" });
        assertEqual(p4, undefined, "once: session should be spent on 2nd prompt in pi-s2");
      });
    },
  },

  // =========================================================================
  // F-HOST-CODEX — TIER 1 (5 Cases: all v0.2-target)
  // =========================================================================
  {
    id: "E2E-HOST-CODEX-T1-01",
    tier: 1,
    area: 5,
    features: ["F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "Codex dist/reflex-hook.js SessionStart untrusted notice, UserPromptSubmit inject, and session log host: codex",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "cx-trusted.md",
          "---\non: prompt\nmatch: text~codex-hi\ndo: inject\n---\nCodex prompt guidance.\n",
        );
        sb.writeProjectFile(
          "cx-untrusted.md",
          "---\non: prompt\nmatch: text~never\ndo: inject\n---\nUntrusted.\n",
          { trust: false },
        );

        const cx = createCodexDriver({ sandbox: sb, sessionId: "cx-t1-01" });
        const start = await cx.hook("SessionStart", {});
        assertEqual(start.status, 0);
        assertDefined(start.json?.systemMessage);
        assertContains(start.json.systemMessage, "1 untrusted");

        const prompt = await cx.hook("UserPromptSubmit", { prompt: "codex-hi" });
        assertEqual(prompt.status, 0);
        assertEqual(ccAdditionalContext(prompt.json), "Codex prompt guidance.");

        const sessions = sb.readLogsOfKind("session");
        assert(sessions.some((s) => s.host === "codex" && s.session === "cx-t1-01"));
      });
    },
  },

  {
    id: "E2E-HOST-CODEX-T1-02",
    tier: 1,
    area: 5,
    features: ["F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "Codex tool aliasing (shell/exec_command -> bash, apply_patch -> edit) across PreToolUse & PostToolUse",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "cx-bash.md",
          "---\non: tool\nmatch: tool~^bash$,command~npm install\ndo: inject\n---\nUse pnpm in Codex.\n",
        );
        sb.writeProjectFile(
          "cx-edit.md",
          "---\non: tool\nmatch: tool~^edit$,path~secret\\.env$\ndo: inject\n---\nDo not commit secret.env.\n",
        );
        sb.writeProjectFile(
          "cx-res.md",
          "---\non: result\nmatch: tool~^bash$,text~CX_ERR\ndo: inject\n---\nCodex result hint.\n",
        );

        const cx = createCodexDriver({ sandbox: sb, sessionId: "cx-t1-02" });
        const shellRes = await cx.hook("PreToolUse", {
          tool_name: "shell",
          tool_input: { command: "npm install x" },
          tool_use_id: "cx-c1",
        });
        assertEqual(shellRes.status, 0);
        assertEqual(ccAdditionalContext(shellRes.json), "Use pnpm in Codex.");

        // Re-arm turn inject via Stop/PostToolBatch or distinct session/command; test exec_command after PostToolUse
        await cx.hook("PostToolUse", {
          tool_name: "shell",
          tool_input: { command: "npm install x" },
          tool_response: { stdout: "ok" },
          tool_use_id: "cx-c1",
        });

        const execRes = await cx.hook("PreToolUse", {
          tool_name: "exec_command",
          tool_input: { command: "npm install y" },
          tool_use_id: "cx-c2",
        });
        assertEqual(execRes.status, 0);

        const postExec = await cx.hook("PostToolUse", {
          tool_name: "exec_command",
          tool_input: { command: "echo CX_ERR" },
          tool_response: "CX_ERR",
          tool_use_id: "cx-c2",
        });
        assertEqual(postExec.status, 0);
        assertEqual(ccAdditionalContext(postExec.json), "Codex result hint.");

        const patchRes = await cx.hook("PreToolUse", {
          tool_name: "apply_patch",
          tool_input: { file_path: "secret.env" },
          tool_use_id: "cx-c3",
        });
        assertEqual(patchRes.status, 0);
        assertEqual(ccAdditionalContext(patchRes.json), "Do not commit secret.env.");

        assertDeepEqual(
          sb.readLogsOfKind("tool").map((r) => r.tool),
          ["bash", "bash", "edit"],
        );
      });
    },
  },

  {
    id: "E2E-HOST-CODEX-T1-03",
    tier: 1,
    area: 5,
    features: ["F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "Codex PreToolUse block exits with code 2 and stderr reason with provenance",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "cx-block.md",
          "---\non: tool\nmatch: tool~^bash$,command~rm -rf\ndo: block\n---\nDangerous rm blocked.\n",
        );

        const cx = createCodexDriver({ sandbox: sb, sessionId: "cx-t1-03" });
        const res = await cx.hook("PreToolUse", {
          tool_name: "exec_command",
          tool_input: { command: "rm -rf /tmp/x" },
          tool_use_id: "cx-blk",
        });
        assertEqual(res.status, 2);
        assertContains(res.stderr, "Dangerous rm blocked.");
        assertContains(res.stderr, "— reflex project/cx-block");

        const fired = sb.readLogsOfKind("fired");
        assert(fired.some((r) => r.action === "block" && r.delivered === true && r.reflex === "cx-block"));
      });
    },
  },

  {
    id: "E2E-HOST-CODEX-T1-04",
    tier: 1,
    area: 5,
    features: ["F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "Codex ~/.codex/hooks.json generator merges hooks, preserves user hooks, and creates backup",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const hooksPath = join(sb.codexHome, "hooks.json");
        const initialHooks = JSON.stringify(
          {
            hooks: {
              PreToolUse: [
                {
                  matcher: "Bash",
                  hooks: [{ type: "command", command: "echo codex-user-hook" }],
                },
              ],
            },
          },
          null,
          2,
        );
        writeFileSync(hooksPath, initialHooks, "utf8");

        const res = await runCli(ctx.repoRoot, ["init", "--host", "codex", "--yes"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(res.status, 0, `Expected codex init exit 0, got ${res.status}: ${res.stderr}`);

        const updated = JSON.parse(readFileSync(hooksPath, "utf8")) as {
          hooks?: Record<string, unknown[]>;
        };
        assertDefined(updated.hooks);
        for (const ev of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"]) {
          assert(Array.isArray(updated.hooks[ev]) && updated.hooks[ev]!.length >= 1, `Missing Codex hook for ${ev}`);
          const evCmds = collectEventHookCommands(updated, ev);
          assert(
            evCmds.some((c) => c.includes("reflex-hook.js") && c.includes(`hook ${ev}`)),
            `Codex ${ev} hook command must reference reflex-hook.js and hook ${ev}`,
          );
        }
        assert(collectEventHookCommands(updated, "PreToolUse").includes("echo codex-user-hook"), "Pre-existing Codex user hook must be preserved");

        const backups = readdirSync(sb.codexHome).filter((name) => /^hooks\.json\..+/.test(name));
        assert(backups.length >= 1, "Expected backup file in codexHome");
        assert(
          backups.some((name) => readFileSync(join(sb.codexHome, name), "utf8") === initialHooks),
          "Backup must preserve exact pre-install hooks.json bytes",
        );
      });
    },
  },

  {
    id: "E2E-HOST-CODEX-T1-05",
    tier: 1,
    area: 5,
    features: ["F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "Codex .codex-plugin/plugin.json manifest with hooks: ./hooks.json and valid sibling hooks.json",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const res = await runCli(ctx.repoRoot, ["init", "--host", "codex", "--plugin", "--yes"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(res.status, 0, `Expected codex --plugin init exit 0, got ${res.status}: ${res.stderr}`);

        const pluginPath = join(sb.repo, ".codex-plugin", "plugin.json");
        assert(existsSync(pluginPath), `Expected ${pluginPath} to exist`);
        const plugin = JSON.parse(readFileSync(pluginPath, "utf8")) as {
          name?: unknown;
          version?: unknown;
          hooks?: unknown;
        };
        assert(typeof plugin.name === "string" && plugin.name.length > 0, "Expected plugin.json name");
        assert(typeof plugin.version === "string" && plugin.version.length > 0, "Expected plugin.json version");
        assertEqual(plugin.hooks, "./hooks.json");

        const siblingHooks = existsSync(join(sb.repo, "hooks.json"))
          ? join(sb.repo, "hooks.json")
          : join(sb.repo, ".codex-plugin", "hooks.json");
        assert(existsSync(siblingHooks), "Expected sibling hooks.json referenced by plugin.json");
        const parsedHooks = JSON.parse(readFileSync(siblingHooks, "utf8")) as { hooks?: Record<string, unknown> };
        assertDefined(parsedHooks.hooks);
        assert(collectHookCommands(parsedHooks).some((c) => c.includes("reflex-hook.js")));
      });
    },
  },

  // =========================================================================
  // F-HOST-CODEX — TIER 2 (5 Cases: all v0.2-target)
  // =========================================================================
  {
    id: "E2E-HOST-CODEX-T2-01",
    tier: 2,
    area: 5,
    features: ["F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "Codex malformed stdin JSON and missing session_id/cwd exit 0 silently",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile("cx-guard.md", "---\non: tool\nmatch: command~^npm\ndo: block\n---\nBlocked.\n");
        for (const payload of ["{bad-json", "", {}, { cwd: sb.repo }, { session_id: "cx-missing-cwd" }]) {
          const res = await runHookStdin(ctx.repoRoot, "dist/reflex-hook.js", "PreToolUse", payload, {
            cwd: sb.repo,
            env: sb.env(),
          });
          assertEqual(res.status, 0);
          assertEqual(res.stdout, "");
          assertEqual(res.stderr, "");
        }
      });
    },
  },

  {
    id: "E2E-HOST-CODEX-T2-02",
    tier: 2,
    area: 5,
    features: ["F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "Codex UserPromptSubmit/Stop block exit 2 + stderr reason vs Stop inject exit 0",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile("cx-pblk.md", "---\non: prompt\nmatch: text~^cx-deny-prompt$\ndo: block\n---\nPrompt denied in Codex.\n");
        sb.writeProjectFile("cx-sblk.md", "---\non: stop\nonce: session\nmatch: text~CX_BLOCK_STOP\ndo: block\n---\nStop blocked in Codex.\n");
        sb.writeProjectFile("cx-sinj.md", "---\non: stop\nmatch: text~CX_INJECT_STOP\ndo: inject\n---\nContinue with summary.\n");

        const cx = createCodexDriver({ sandbox: sb, sessionId: "cx-t2-02" });

        const pBlk = await cx.hook("UserPromptSubmit", { prompt: "cx-deny-prompt" });
        assertEqual(pBlk.status, 2);
        assertContains(pBlk.stderr, "Prompt denied in Codex.");
        assertContains(pBlk.stderr, "— reflex project/cx-pblk");

        const sBlk = await cx.hook("Stop", { last_assistant_message: "CX_BLOCK_STOP" });
        assertEqual(sBlk.status, 2);
        assertContains(sBlk.stderr, "Stop blocked in Codex.");
        assertContains(sBlk.stderr, "— reflex project/cx-sblk");

        const sInj = await cx.hook("Stop", { last_assistant_message: "CX_INJECT_STOP" });
        assertEqual(sInj.status, 0);
        assertEqual(ccAdditionalContext(sInj.json), "Continue with summary.");
      });
    },
  },

  {
    id: "E2E-HOST-CODEX-T2-03",
    tier: 2,
    area: 5,
    features: ["F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "Codex corrupt hooks.json refusal without overwriting bytes",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const hooksPath = join(sb.codexHome, "hooks.json");
        const corrupt = "{ corrupt hooks json";
        writeFileSync(hooksPath, corrupt, "utf8");

        const res = await runCli(ctx.repoRoot, ["init", "--host", "codex", "--yes"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assert(res.status !== 0, "Corrupt hooks.json must fail non-zero");
        assertEqual(readFileSync(hooksPath, "utf8"), corrupt, "Corrupt hooks.json bytes must remain untouched");
      });
    },
  },

  {
    id: "E2E-HOST-CODEX-T2-04",
    tier: 2,
    area: 5,
    features: ["F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "Codex hooks.json install idempotency and clean uninstall preserving user hooks",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const hooksPath = join(sb.codexHome, "hooks.json");
        writeFileSync(
          hooksPath,
          JSON.stringify(
            {
              hooks: {
                Stop: [
                  {
                    hooks: [{ type: "command", command: "echo codex-user-stop" }],
                  },
                ],
              },
            },
            null,
            2,
          ),
          "utf8",
        );

        const r1 = await runCli(ctx.repoRoot, ["init", "--host", "codex", "--yes"], { cwd: sb.repo, env: sb.env() });
        assertEqual(r1.status, 0);
        const r2 = await runCli(ctx.repoRoot, ["init", "--host", "codex", "--yes"], { cwd: sb.repo, env: sb.env() });
        assertEqual(r2.status, 0);

        const afterInstall = JSON.parse(readFileSync(hooksPath, "utf8")) as {
          hooks: Record<string, unknown[]>;
        };
        assertEqual(afterInstall.hooks.Stop?.length, 2, "Stop should have 1 user entry + 1 Reflex entry");
        for (const ev of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse"]) {
          assertEqual(afterInstall.hooks[ev]?.length, 1, `${ev} should have exactly 1 Reflex entry`);
        }
        for (const ev of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"]) {
          const evCmds = collectEventHookCommands(afterInstall, ev);
          assert(
            evCmds.some((c) => c.includes("reflex-hook.js") && c.includes(`hook ${ev}`)),
            `Codex ${ev} hook command must reference reflex-hook.js and hook ${ev}`,
          );
        }

        const un = await runCli(ctx.repoRoot, ["init", "--host", "codex", "--uninstall"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(un.status, 0);

        const afterUninstall = JSON.parse(readFileSync(hooksPath, "utf8")) as {
          hooks: Record<string, unknown[]>;
        };
        const cmds = collectHookCommands(afterUninstall);
        assert(cmds.includes("echo codex-user-stop"), "User Stop hook must remain after uninstall");
        assert(!cmds.some((c) => c.includes("reflex-hook")), "Reflex hooks must be removed on uninstall");
      });
    },
  },

  {
    id: "E2E-HOST-CODEX-T2-05",
    tier: 2,
    area: 5,
    features: ["F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "data/hosts.json & dist/hosts.json define 'codex' entry and unknown hook event exits 0 silently",
    async run(ctx) {
      const dataHosts = JSON.parse(readFileSync(join(ctx.repoRoot, "data", "hosts.json"), "utf8")) as {
        rules: { host: string; capabilities?: { toolAliases?: Record<string, string> } }[];
      };
      const codexRule = dataHosts.rules.find((r) => r.host === "codex");
      assertDefined(codexRule, "data/hosts.json must contain a 'codex' rule");
      assertEqual(codexRule.capabilities?.toolAliases?.shell, "bash");
      assertEqual(codexRule.capabilities?.toolAliases?.exec_command, "bash");
      assertEqual(codexRule.capabilities?.toolAliases?.apply_patch, "edit");

      const distHosts = JSON.parse(readFileSync(join(ctx.repoRoot, "dist", "hosts.json"), "utf8")) as {
        hosts: { host: string }[];
      };
      assert(distHosts.hosts.some((h) => h.host === "codex"), "dist/hosts.json must contain a 'codex' entry");

      await ctx.withSandbox(async (sb) => {
        const unknown = await runHookStdin(
          ctx.repoRoot,
          "dist/reflex-hook.js",
          "FutureCodexEvent",
          { session_id: "cx-unk", cwd: sb.repo },
          { cwd: sb.repo, env: sb.env() },
        );
        assertEqual(unknown.status, 0);
        assertEqual(unknown.stdout.trim(), "");
        assertEqual(unknown.stderr.trim(), "");
      });
    },
  },
];
