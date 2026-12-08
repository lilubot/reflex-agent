// Demo 4: One rule (`git-safety` force-push block) enforced identically across 5 hosts:
// Claude Code, Codex, Antigravity, Hermes, and OpenClaw (in-process).
// Zero API keys, zero external deps, isolated temp sandbox (never touches real HOME or ~/.reflex).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const CLI_PATH = join(REPO_ROOT, "dist", "reflex-cli.js");
const CC_HOOK_PATH = join(REPO_ROOT, "dist", "reflex-cc.js");
const HOOK_PATH = join(REPO_ROOT, "dist", "reflex-hook.js");
const OPENCLAW_PLUGIN_PATH = join(REPO_ROOT, "dist", "reflex-openclaw.js");

const BLOCKED_CMD = "git push --force origin main";
const SAFE_CMD = "git push origin feat/demo";

function runNode(scriptPath, args, opts = {}) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ?? process.env,
    input: opts.input,
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.error) throw res.error;
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function pad(text, width) {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function renderTable(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? "").length)));
  const sep = `+${widths.map((w) => "-".repeat(w + 2)).join("+")}+`;
  const fmt = (cols) => `| ${cols.map((c, i) => pad(String(c ?? ""), widths[i])).join(" | ")} |`;
  return [sep, fmt(headers), sep, ...rows.map(fmt), sep].join("\n");
}

async function main() {
  for (const artifact of [CLI_PATH, CC_HOOK_PATH, HOOK_PATH, OPENCLAW_PLUGIN_PATH]) {
    assert.ok(existsSync(artifact), `Missing built artifact at ${artifact}. Run "pnpm build" first.`);
  }

  const sandbox = mkdtempSync(join(tmpdir(), "reflex-demo4-"));
  try {
    const fakeUserHome = join(sandbox, "user-home");
    const reflexHome = join(sandbox, "reflex-home");
    const projDir = join(sandbox, "demo-project");
    mkdirSync(fakeUserHome, { recursive: true });
    mkdirSync(reflexHome, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    writeFileSync(join(projDir, "package.json"), JSON.stringify({ name: "demo-cross-host", private: true }, null, 2));

    const env = {
      ...process.env,
      HOME: fakeUserHome,
      USERPROFILE: fakeUserHome,
      REFLEX_HOME: reflexHome,
      CLAUDE_CONFIG_DIR: join(fakeUserHome, ".claude"),
      CODEX_HOME: join(fakeUserHome, ".codex"),
      ANTIGRAVITY_CONFIG_DIR: join(fakeUserHome, ".gemini", "antigravity-cli"),
      HERMES_HOME: join(fakeUserHome, ".hermes"),
      OPENCLAW_STATE_DIR: join(fakeUserHome, ".openclaw"),
      OPENCLAW_HOME: fakeUserHome,
      PI_CODING_AGENT_DIR: join(fakeUserHome, ".pi"),
      OMP_AGENT_DIR: join(fakeUserHome, ".omp"),
    };

    console.log("=== Demo 4: Cross-Host Enforcement (1 Rule, 5 Agent Hosts) ===");

    // 1. Install the built-in `git-safety` pack into isolated REFLEX_HOME
    const addRes = runNode(CLI_PATH, ["add", "git-safety", "--home", reflexHome, "--yes", "--json"], {
      cwd: projDir,
      env,
    });
    assert.equal(addRes.status, 0, `reflex add git-safety failed: ${addRes.stderr}`);
    const addJson = JSON.parse(addRes.stdout);
    assert.equal(addJson.ok, true);
    assert.ok(addJson.installed[0].rulesVerified >= 1, "Expected git-safety rules verified");
    console.log(
      `[1/3] reflex add git-safety -> ok (${addJson.installed[0].rulesVerified} rules verified in isolated REFLEX_HOME)`,
    );

    const results = [];

    // 2a. Claude Code (subprocess dist/reflex-cc.js)
    {
      const call = (command, id) =>
        runNode(CC_HOOK_PATH, ["hook", "PreToolUse"], {
          cwd: projDir,
          env,
          input: JSON.stringify({
            session_id: "demo4-cc",
            cwd: projDir,
            tool_name: "Bash",
            tool_input: { command },
            tool_use_id: id,
          }),
        });
      const blk = call(BLOCKED_CMD, "cc-1");
      assert.equal(blk.status, 0);
      const out = JSON.parse(blk.stdout);
      assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
      const reason = out.hookSpecificOutput.permissionDecisionReason.trim();
      const safe = call(SAFE_CMD, "cc-2");
      assert.equal(safe.status, 0);
      assert.equal(safe.stdout.trim(), "");
      results.push({
        host: "claude-code",
        transport: "subprocess",
        wire: "PreToolUse / Bash",
        blockedWire: 'exit 0, permissionDecision="deny"',
        safeVerdict: "allow (exit 0)",
        reason,
      });
    }

    // 2b. Codex (subprocess dist/reflex-hook.js --host codex)
    {
      const call = (cmd, id) =>
        runNode(HOOK_PATH, ["--host", "codex", "hook", "PreToolUse"], {
          cwd: projDir,
          env,
          input: JSON.stringify({
            session_id: "demo4-codex",
            cwd: projDir,
            hook_event_name: "PreToolUse",
            tool_name: "exec_command",
            tool_input: { cmd },
            tool_use_id: id,
          }),
        });
      const blk = call(BLOCKED_CMD, "codex-1");
      assert.equal(blk.status, 2);
      const reason = blk.stderr.trim();
      const safe = call(SAFE_CMD, "codex-2");
      assert.equal(safe.status, 0);
      assert.equal(safe.stdout.trim(), "");
      results.push({
        host: "codex",
        transport: "subprocess",
        wire: "PreToolUse / exec_command",
        blockedWire: "exit 2 + stderr",
        safeVerdict: "allow (exit 0)",
        reason,
      });
    }

    // 2c. Antigravity (subprocess dist/reflex-hook.js --host antigravity)
    {
      const call = (commandLine, stepIdx) =>
        runNode(HOOK_PATH, ["--host", "antigravity", "hook", "PreToolUse"], {
          cwd: projDir,
          env,
          input: JSON.stringify({
            conversationId: "demo4-ag",
            workspacePaths: [projDir],
            toolCall: { name: "run_command", args: { CommandLine: commandLine } },
            stepIdx,
          }),
        });
      const blk = call(BLOCKED_CMD, 1);
      assert.equal(blk.status, 0);
      const out = JSON.parse(blk.stdout);
      assert.equal(out.decision, "deny");
      const reason = out.reason.trim();
      const safe = call(SAFE_CMD, 2);
      assert.equal(safe.status, 0);
      assert.equal(safe.stdout.trim(), "");
      results.push({
        host: "antigravity",
        transport: "subprocess",
        wire: "PreToolUse / run_command",
        blockedWire: 'exit 0, decision="deny"',
        safeVerdict: "allow (exit 0)",
        reason,
      });
    }

    // 2d. Hermes (subprocess dist/reflex-hook.js --host hermes)
    {
      const call = (command, id) =>
        runNode(HOOK_PATH, ["--host", "hermes", "hook", "pre_tool_call"], {
          cwd: projDir,
          env,
          input: JSON.stringify({
            session_id: "demo4-hermes",
            cwd: projDir,
            tool_name: "terminal",
            args: { command },
            tool_call_id: id,
          }),
        });
      const blk = call(BLOCKED_CMD, "hermes-1");
      assert.equal(blk.status, 0);
      const out = JSON.parse(blk.stdout);
      assert.equal(out.action, "block");
      const reason = out.message.trim();
      const safe = call(SAFE_CMD, "hermes-2");
      assert.equal(safe.status, 0);
      assert.equal(safe.stdout.trim(), "");
      results.push({
        host: "hermes",
        transport: "subprocess",
        wire: "pre_tool_call / terminal",
        blockedWire: 'exit 0, action="block"',
        safeVerdict: "allow (exit 0)",
        reason,
      });
    }

    // 2e. OpenClaw (in-process ESM plugin dist/reflex-openclaw.js)
    {
      const mod = await import(pathToFileURL(OPENCLAW_PLUGIN_PATH).href);
      const plugin = mod.default;
      const handlers = new Map();
      const optsByEvent = new Map();
      plugin.register({
        pluginConfig: { home: reflexHome },
        on(event, handler, opts) {
          handlers.set(event, handler);
          optsByEvent.set(event, opts);
        },
      });
      assert.deepEqual(optsByEvent.get("before_tool_call"), { priority: 50 });

      const beforeTool = handlers.get("before_tool_call");
      assert.equal(typeof beforeTool, "function");
      const ctx = { sessionKey: "demo4-openclaw", workspaceDir: projDir, agentId: "main" };

      const blk = await beforeTool(
        { toolName: "exec", params: { command: BLOCKED_CMD }, toolCallId: "oc-1" },
        ctx,
      );
      assert.equal(blk?.block, true);
      const reason = String(blk?.blockReason ?? "").trim();

      const safe = await beforeTool(
        { toolName: "exec", params: { command: SAFE_CMD }, toolCallId: "oc-2" },
        ctx,
      );
      assert.equal(safe, undefined);
      results.push({
        host: "openclaw",
        transport: "in-process",
        wire: "before_tool_call / exec",
        blockedWire: "return { block: true } (prio 50)",
        safeVerdict: "allow (undefined)",
        reason,
      });
    }

    // 3. Assert every host enforced the exact same rule and produced the exact same reason text
    const expectedReason = results[0].reason;
    assert.match(expectedReason, /Force-pushing to `main`/);
    assert.match(expectedReason, /— reflex pack\/block-force-push-main/);
    for (const r of results) {
      assert.equal(r.reason, expectedReason, `Reason mismatch on host ${r.host}`);
    }

    console.log(`[2/3] Verified identical block reason across all 5 hosts for "${BLOCKED_CMD}" and allow for "${SAFE_CMD}":\n`);
    console.log(
      renderTable(
        ["Host", "Transport", "Event / Native Tool", "Force-Push Verdict", "Safe Push Verdict"],
        results.map((r) => [r.host, r.transport, r.wire, r.blockedWire, r.safeVerdict]),
      ),
    );
    console.log(`\n[3/3] Shared rule citation: ${expectedReason.split(/\r?\n/).at(-1)}`);
    console.log("Demo 4 PASSED.");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

await main();
