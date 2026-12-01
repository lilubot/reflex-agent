// Demo 3: Shadow-first third-party quarantine (`reflex add`), static `reflex check`, `reflex trace`, and holdout `reflex report`.
// Runs in an isolated temp directory (never touches ~/.reflex or the repo tree).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function projectKeyFor(root) {
  const normalized = resolve(root).trim().toLowerCase().replace(/\.git$/, "").replace(/\\/g, "/").replace(/\/+$/, "");
  return createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

function main() {
  assert.ok(existsSync(CLI_PATH), `Missing built CLI at ${CLI_PATH}. Run "pnpm build" first.`);

  const sandbox = mkdtempSync(join(tmpdir(), "reflex-demo3-"));
  try {
    const fakeUserHome = join(sandbox, "user-home");
    const reflexHome = join(sandbox, "reflex-home");
    const projDir = join(sandbox, "demo-proj");
    const thirdPartyDir = join(sandbox, "acme-guard-src");

    mkdirSync(join(projDir, ".codex"), { recursive: true });
    mkdirSync(join(projDir, ".reflex"), { recursive: true });
    mkdirSync(fakeUserHome, { recursive: true });
    mkdirSync(thirdPartyDir, { recursive: true });
    writeFileSync(join(projDir, "package.json"), JSON.stringify({ name: "demo-proj", private: true }, null, 2));

    const env = {
      ...process.env,
      HOME: fakeUserHome,
      USERPROFILE: fakeUserHome,
      REFLEX_HOME: reflexHome,
    };

    console.log("=== Demo 3: Shadow Quarantine (`reflex add`), `reflex check`, `reflex trace --trace`, and `reflex report` ===");

    // 1. Dry-run host detection in isolated project
    const dryInit = runNode(CLI_PATH, ["init", "--local", "--dir", projDir, "--dry-run", "--json"], {
      cwd: projDir,
      env,
    });
    assert.equal(dryInit.status, 0, `reflex init --dry-run failed: ${dryInit.stderr}`);
    const dryJson = JSON.parse(dryInit.stdout);
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.dryRun, true);
    assert.deepEqual(dryJson.detected, ["codex"]);
    assert.equal(dryJson.changed, true);
    console.log(`[1/6] reflex init --local --dry-run --json -> detected=${JSON.stringify(dryJson.detected)} changed=${dryJson.changed}`);

    // Actually install codex hooks locally so we can drive real hook sessions later
    const liveInit = runNode(CLI_PATH, ["init", "--local", "--host", "codex", "--dir", projDir, "--yes", "--json"], {
      cwd: projDir,
      env,
    });
    assert.equal(liveInit.status, 0, `reflex init failed: ${liveInit.stderr}`);
    const hookScript = join(reflexHome, "runtime", "reflex-hook.js");

    // 2. Third-party pack declaring `state: active` gets quarantined to `state: shadow`
    writeFileSync(
      join(thirdPartyDir, "pack.json"),
      JSON.stringify(
        {
          name: "acme-guard",
          version: "0.1.0",
          description: "Sample local third-party pack",
          reflexMin: "0.2.0",
          depends: [],
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      join(thirdPartyDir, "no-force.md"),
      [
        "---",
        "on: tool",
        'match: cmd "git push --force",tool~^bash$',
        "do: block",
        "state: active",
        "---",
        "",
        "Force-push is blocked by acme-guard.",
        "",
      ].join("\n"),
      "utf8",
    );

    const addPackRes = runNode(CLI_PATH, ["add", thirdPartyDir, "--home", reflexHome, "--yes", "--json"], {
      cwd: projDir,
      env,
    });
    assert.equal(addPackRes.status, 0, `reflex add failed: ${addPackRes.stderr}`);
    const addPackJson = JSON.parse(addPackRes.stdout);
    assert.equal(addPackJson.ok, true);
    assert.equal(addPackJson.installed[0].thirdParty, true);
    assert.equal(addPackJson.installed[0].shadowForced, true);
    const installedRule = readFileSync(join(reflexHome, "packs", "acme-guard", "no-force.md"), "utf8");
    assert.match(installedRule, /^state:\s*shadow$/m, "Third-party active rule must be rewritten to state: shadow");

    const packVerifyRes = runNode(CLI_PATH, ["pack", "verify", "--home", reflexHome, "--json"], {
      cwd: projDir,
      env,
    });
    assert.equal(packVerifyRes.status, 0, `reflex pack verify failed: ${packVerifyRes.stderr}`);
    const packVerifyJson = JSON.parse(packVerifyRes.stdout);
    assert.equal(packVerifyJson.ok, true);
    assert.equal(packVerifyJson.verified[0].name, "acme-guard");
    assert.equal(packVerifyJson.verified[0].status, "ok");
    console.log("[2/6] reflex add (local third-party pack) -> quarantined to state: shadow + pack verify ok");

    // 3. Drop a project rule, trust it, and run `reflex check` (reads REFLEX_HOME from env; no --home flag)
    writeFileSync(
      join(projDir, ".reflex", "prefer-pnpm.md"),
      [
        "---",
        "on: tool",
        'match: cmd "npm install",tool~^bash$',
        "do: inject",
        "state: shadow",
        "---",
        "",
        "This repo uses pnpm. Prefer `pnpm install`.",
        "",
      ].join("\n"),
      "utf8",
    );

    const trustRes = runNode(CLI_PATH, ["trust", projDir, "--yes", "--json"], { cwd: projDir, env });
    assert.equal(trustRes.status, 0, `reflex trust failed: ${trustRes.stderr}`);
    assert.equal(JSON.parse(trustRes.stdout).trusted, 1);

    const checkRes = runNode(CLI_PATH, ["check", projDir, "--json"], { cwd: projDir, env });
    assert.equal(checkRes.status, 0, `reflex check failed: ${checkRes.stderr}`);
    const checkJson = JSON.parse(checkRes.stdout);
    assert.equal(checkJson.ok, true);
    assert.equal(checkJson.checked, 1);
    console.log(`[3/6] reflex trust + reflex check (via REFLEX_HOME) -> ok (checked=${checkJson.checked})`);

    // 4. Replay a JSONL trace through `reflex trace --trace`
    const tracePath = join(sandbox, "trace.jsonl");
    writeFileSync(
      tracePath,
      [
        JSON.stringify({ event: "tool", tool: "bash", command: "npm install lodash" }),
        JSON.stringify({ event: "tool", tool: "bash", command: "git push --force origin main" }),
      ].join("\n") + "\n",
      "utf8",
    );
    const traceRes = runNode(
      CLI_PATH,
      ["trace", "--dir", projDir, "--home", reflexHome, "--trace", tracePath, "--json"],
      { cwd: projDir, env },
    );
    assert.equal(traceRes.status, 0, `reflex trace --trace failed: ${traceRes.stderr}`);
    const traceJson = JSON.parse(traceRes.stdout);
    assert.equal(traceJson.ok, true);
    assert.equal(traceJson.steps.length, 2);
    const step1Skip = traceJson.steps[0].skipped.find((r) => r.id === "prefer-pnpm");
    const step2Skip = traceJson.steps[1].skipped.find((r) => r.id === "no-force");
    assert.ok(step1Skip, "Expected prefer-pnpm in step 1 skipped decisions");
    assert.ok(step2Skip, "Expected no-force in step 2 skipped decisions");
    assert.equal(step1Skip.status, "skipped");
    assert.equal(step1Skip.reason, "shadow");
    assert.equal(step2Skip.status, "skipped");
    assert.equal(step2Skip.reason, "shadow");
    console.log("[4/6] reflex trace --trace -> confirmed both project and third-party rules skip as state: shadow");

    // 5. Seed a learned active inject rule (subject to 20% deterministic sha256 holdout) and run 15 hook sessions
    const projKey = projectKeyFor(projDir);
    const learnedDir = join(reflexHome, "learned", projKey);
    mkdirSync(learnedDir, { recursive: true });
    writeFileSync(
      join(learnedDir, "use-pnpm-test.md"),
      [
        "---",
        "on: tool",
        'match: cmd "npm test",tool~^bash$',
        "do: inject",
        "state: active",
        "---",
        "",
        "Run `pnpm test` directly in this workspace.",
        "",
        "<!-- reflex: learned id=use-pnpm-test -->",
        "",
      ].join("\n"),
      "utf8",
    );

    const trustLearnedRes = runNode(CLI_PATH, ["trust", projDir, "--yes", "--json"], { cwd: projDir, env });
    assert.equal(trustLearnedRes.status, 0, `reflex trust (learned) failed: ${trustLearnedRes.stderr}`);

    const callHook = (sessionId, event, payload) => {
      const res = runNode(hookScript, [event], {
        cwd: projDir,
        env,
        input: JSON.stringify({ session_id: sessionId, cwd: projDir, hook_event_name: event, ...payload }),
      });
      assert.equal(res.status, 0, `${event} failed in ${sessionId}: ${res.stderr}`);
      return res;
    };

    for (let i = 1; i <= 15; i++) {
      const sid = `report-s-${i}`;
      callHook(sid, "PreToolUse", {
        tool_name: "exec_command",
        tool_input: { cmd: "npm test" },
        tool_use_id: `call-${i}-1`,
      });
      callHook(sid, "PostToolUse", {
        tool_name: "exec_command",
        tool_input: { cmd: "npm test" },
        tool_response: { stdout: "1 passed" },
        tool_use_id: `call-${i}-1`,
      });
    }
    console.log("[5/6] Executed 15 isolated Codex hook sessions against active learned rule (20% holdout)");

    // 6. Inspect human-readable and JSON `reflex report`
    const reportTextRes = runNode(CLI_PATH, ["report", "--home", reflexHome, "--project", projDir], {
      cwd: projDir,
      env,
    });
    assert.equal(reportTextRes.status, 0, `reflex report failed: ${reportTextRes.stderr}`);
    assert.match(reportTextRes.stdout, /use-pnpm-test/);

    const reportJsonRes = runNode(CLI_PATH, ["report", "--home", reflexHome, "--project", projDir, "--json"], {
      cwd: projDir,
      env,
    });
    assert.equal(reportJsonRes.status, 0, `reflex report --json failed: ${reportJsonRes.stderr}`);
    const reportJson = JSON.parse(reportJsonRes.stdout);
    const learnedStats = reportJson.reflexes.find((r) => r.id === "use-pnpm-test");
    assert.ok(learnedStats, "Expected use-pnpm-test in reflex report --json");
    assert.equal(learnedStats.matches, 15);
    assert.ok(learnedStats.outcome.treated.n > 0, "Expected treated arm samples");
    assert.ok(learnedStats.outcome.control.n > 0, "Expected holdout control arm samples");
    console.log(
      `[6/6] reflex report -> matches=${learnedStats.matches}, delivered=${learnedStats.delivered}, treated=${learnedStats.outcome.treated.recovered}/${learnedStats.outcome.treated.n}, control=${learnedStats.outcome.control.recovered}/${learnedStats.outcome.control.n}`,
    );
    console.log(reportTextRes.stdout.trimEnd());
    console.log("Demo 3 PASSED.");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

main();
