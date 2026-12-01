// Demo 1: Deterministic verify-latch flow across init, add, check, trace, and Codex hook enforcement.
// Runs in an isolated temp directory (never touches ~/.reflex or the repo tree).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const CLI_PATH = join(REPO_ROOT, "dist", "reflex-cli.js");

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

function main() {
  assert.ok(existsSync(CLI_PATH), `Missing built CLI at ${CLI_PATH}. Run "pnpm build" first.`);

  const sandbox = mkdtempSync(join(tmpdir(), "reflex-demo1-"));
  try {
    const fakeUserHome = join(sandbox, "user-home");
    const reflexHome = join(sandbox, "reflex-home");
    const projDir = join(sandbox, "demo-project");
    mkdirSync(join(projDir, "src"), { recursive: true });
    mkdirSync(fakeUserHome, { recursive: true });
    writeFileSync(join(projDir, "package.json"), JSON.stringify({ name: "demo-project", private: true }, null, 2));
    writeFileSync(join(projDir, "src", "math.ts"), "export const add = (a: number, b: number) => a + b;\n");

    const env = {
      ...process.env,
      HOME: fakeUserHome,
      USERPROFILE: fakeUserHome,
      REFLEX_HOME: reflexHome,
    };

    console.log("=== Demo 1: verify-latch (Edit -> Refused Stop/Commit -> Compound Cmd Rejected -> Passing Test -> Clean Commit) ===");

    // 1. Install Codex hooks locally into the isolated project + runtime into REFLEX_HOME
    const initRes = runNode(CLI_PATH, ["init", "--local", "--host", "codex", "--dir", projDir, "--yes", "--json"], {
      cwd: projDir,
      env,
    });
    assert.equal(initRes.status, 0, `reflex init failed: ${initRes.stderr}`);
    const initJson = JSON.parse(initRes.stdout);
    assert.equal(initJson.ok, true);
    assert.equal(initJson.changed, true);
    const hookScript = join(reflexHome, "runtime", "reflex-hook.js");
    assert.ok(existsSync(hookScript), `Expected installed hook script at ${hookScript}`);
    console.log("[1/6] reflex init --local --host codex --yes -> ok (installed .codex/hooks.json + runtime/reflex-hook.js)");

    // 2. Install built-in verify-latch pack
    const addRes = runNode(CLI_PATH, ["add", "verify-latch", "--home", reflexHome, "--yes", "--json"], {
      cwd: projDir,
      env,
    });
    assert.equal(addRes.status, 0, `reflex add verify-latch failed: ${addRes.stderr}`);
    const addJson = JSON.parse(addRes.stdout);
    assert.equal(addJson.ok, true);
    assert.equal(addJson.installed[0].flowsVerified, 1);
    assert.equal(addJson.installed[0].rulesVerified, 1);
    console.log("[2/6] reflex add verify-latch -> ok (1 flow verified, 1 rule verified)");

    // 3. Static check of the installed pack via REFLEX_HOME (reflex check reads REFLEX_HOME from env)
    const packDir = join(reflexHome, "packs", "verify-latch");
    const checkRes = runNode(CLI_PATH, ["check", packDir, "--json"], {
      cwd: projDir,
      env,
    });
    assert.equal(checkRes.status, 0, `reflex check failed: ${checkRes.stderr}`);
    const checkJson = JSON.parse(checkRes.stdout);
    assert.equal(checkJson.ok, true);
    assert.equal(checkJson.checked, 2);
    console.log(`[3/6] reflex check -> ok (checked ${checkJson.checked} files, reachable=${checkJson.flows[0].reachable}, transitions=${checkJson.flows[0].transitions})`);

    // 4. Dry-run simulation with `reflex trace`
    const traceRes = runNode(
      CLI_PATH,
      ["trace", "--dir", projDir, "--home", reflexHome, "--event", "tool", "--tool", "edit", "--path", "src/math.ts", "--session", "demo-trace", "--json"],
      { cwd: projDir, env },
    );
    assert.equal(traceRes.status, 0, `reflex trace failed: ${traceRes.stderr}`);
    const traceJson = JSON.parse(traceRes.stdout);
    assert.equal(traceJson.ok, true);
    const latchFlow = traceJson.flows.find((f) => f.key === "pack/verify-latch");
    assert.ok(latchFlow, "Expected pack/verify-latch in trace output");
    assert.equal(latchFlow.status, "started");
    assert.equal(latchFlow.stepAfter, "verify");
    console.log(`[4/6] reflex trace edit src/math.ts -> flow=${latchFlow.key} status=${latchFlow.status} stepAfter=${latchFlow.stepAfter}`);

    // 5. Drive the real installed Codex hook lifecycle
    const sessionId = "demo-latch-s1";
    const callHook = (event, payload) =>
      runNode(hookScript, [event], {
        cwd: projDir,
        env,
        input: JSON.stringify({ session_id: sessionId, cwd: projDir, hook_event_name: event, ...payload }),
      });

    // 5a. Edit src/math.ts (PreToolUse + PostToolUse paired via tool_use_id) -> arms verify-latch
    const editPre = callHook("PreToolUse", {
      tool_name: "apply_patch",
      tool_input: { file_path: "src/math.ts", patch: "+export const sub = (a: number, b: number) => a - b;" },
      tool_use_id: "call-edit-1",
    });
    assert.equal(editPre.status, 0);
    const editOut = JSON.parse(editPre.stdout);
    assert.match(editOut.hookSpecificOutput.additionalContext, /Flow verify-latch, step "verify"/);

    const editPost = callHook("PostToolUse", {
      tool_name: "apply_patch",
      tool_input: { file_path: "src/math.ts" },
      tool_response: { filePath: "src/math.ts", type: "update" },
      tool_use_id: "call-edit-1",
    });
    assert.equal(editPost.status, 0);

    // 5b. Premature Stop -> blocked (exit code 2 + stderr)
    const prematureStop = callHook("Stop", {
      last_assistant_message: "Updated math.ts, all done.",
      stop_hook_active: false,
    });
    assert.equal(prematureStop.status, 2, "Expected Stop to be blocked while verify-latch is armed");
    assert.match(prematureStop.stderr, /Flow verify-latch is at step "verify"/);

    // 5c. Premature `git commit` -> blocked by block-ship-unverified (exit code 2 + stderr)
    const prematureCommit = callHook("PreToolUse", {
      tool_name: "exec_command",
      tool_input: { cmd: "git commit -m wip" },
      tool_use_id: "call-commit-1",
    });
    assert.equal(prematureCommit.status, 2, "Expected git commit to be blocked while verify-latch is armed");
    assert.match(prematureCommit.stderr, /Verification latch is armed/);

    // 5d. Compound command `npm test && echo ok` does NOT satisfy verify-latch's standalone check rule -> Stop stays blocked
    const compoundPre = callHook("PreToolUse", {
      tool_name: "exec_command",
      tool_input: { cmd: "npm test && echo ok" },
      tool_use_id: "call-compound-1",
    });
    assert.equal(compoundPre.status, 0);
    const compoundPost = callHook("PostToolUse", {
      tool_name: "exec_command",
      tool_input: { cmd: "npm test && echo ok" },
      tool_response: { stdout: "ok" },
      tool_use_id: "call-compound-1",
    });
    assert.equal(compoundPost.status, 0);

    const stillBlockedStop = callHook("Stop", {
      last_assistant_message: "Ran compound check.",
      stop_hook_active: false,
    });
    assert.equal(stillBlockedStop.status, 2, "Compound shell command must not clear verify-latch");
    console.log("[5/6] Hook enforcement verified: premature Stop (exit 2), git commit (exit 2), and compound command (Stop still exit 2)");

    // 5e. Standalone `npm test` (PreToolUse + PostToolUse paired via tool_use_id) -> clears latch
    const testPre = callHook("PreToolUse", {
      tool_name: "exec_command",
      tool_input: { cmd: "npm test" },
      tool_use_id: "call-test-1",
    });
    assert.equal(testPre.status, 0);
    const testPost = callHook("PostToolUse", {
      tool_name: "exec_command",
      tool_input: { cmd: "npm test" },
      tool_response: { stdout: "2 passed, 0 failed" },
      tool_use_id: "call-test-1",
    });
    assert.equal(testPost.status, 0);
    const clearedOut = JSON.parse(testPost.stdout);
    assert.match(clearedOut.hookSpecificOutput.additionalContext, /step "verified": Verification passed; edit latch cleared\./);

    // 6. Clean Stop and clean git commit both pass with exit 0
    const cleanStop = callHook("Stop", {
      last_assistant_message: "All tests pass.",
      stop_hook_active: false,
    });
    assert.equal(cleanStop.status, 0);

    const cleanCommit = callHook("PreToolUse", {
      tool_name: "exec_command",
      tool_input: { cmd: "git commit -m fix" },
      tool_use_id: "call-commit-2",
    });
    assert.equal(cleanCommit.status, 0);
    console.log("[6/6] Standalone npm test cleared latch -> Stop (exit 0) and git commit (exit 0)");
    console.log("Demo 1 PASSED.");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

main();
