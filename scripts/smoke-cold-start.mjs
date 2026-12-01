#!/usr/bin/env node
// Pure-Node cold-start agent smoke: reads `llms.txt`, extracts a rule template,
// and executes `node dist/reflex-cli.js` end-to-end inside an isolated temp sandbox.
// Uses Node built-ins only; never touches `~/.reflex` or real host configs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const CLI_PATH = join(REPO_ROOT, "dist", "reflex-cli.js");
const LLMS_PATH = join(REPO_ROOT, "llms.txt");

function runCli(args, cwd, env) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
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
  assert.ok(existsSync(LLMS_PATH), `Missing ${LLMS_PATH}.`);

  const llms = readFileSync(LLMS_PATH, "utf8");
  const templates = Array.from(llms.matchAll(/```markdown\r?\n(---[\s\S]*?)\r?\n```/g), (m) => `${m[1]}\n`);
  assert.ok(templates.length >= 1, "Expected at least one markdown rule template in llms.txt");
  const pnpmRuleTemplate = templates[0];
  assert.ok(pnpmRuleTemplate && pnpmRuleTemplate.includes("unless:"), "Expected Grammar v1.1 rule template in llms.txt");

  const sandbox = mkdtempSync(join(tmpdir(), "reflex-cold-start-"));
  try {
    const fakeUserHome = join(sandbox, "user-home");
    const reflexHome = join(sandbox, "reflex-home");
    const projectDir = join(sandbox, "project");

    // Seed an isolated .claude dir inside fakeUserHome so `init --host auto --dry-run` exercises host detection.
    mkdirSync(join(fakeUserHome, ".claude"), { recursive: true });
    mkdirSync(join(projectDir, ".reflex"), { recursive: true });
    writeFileSync(join(projectDir, "package.json"), '{"name":"cold-start-smoke","private":true}\n', "utf8");
    writeFileSync(join(projectDir, ".reflex", "pnpm-only.md"), pnpmRuleTemplate, "utf8");

    const env = {
      ...process.env,
      HOME: fakeUserHome,
      USERPROFILE: fakeUserHome,
      REFLEX_HOME: reflexHome,
    };

    // 1. Non-interactive auto-detect dry-run (must not mutate settings.json)
    const initRes = runCli(["init", "--host", "auto", "--dry-run", "--json"], projectDir, env);
    assert.equal(initRes.status, 0, `reflex init --host auto --dry-run --json failed: ${initRes.stderr}`);
    const initJson = JSON.parse(initRes.stdout);
    assert.equal(initJson.ok, true);
    assert.equal(initJson.dryRun, true);
    assert.ok(Array.isArray(initJson.detected) && initJson.detected.includes("claude-code"), "Expected claude-code detected in isolated home");
    assert.equal(existsSync(join(fakeUserHome, ".claude", "settings.json")), false, "--dry-run must not write settings.json");

    // 2. Approve project .reflex/ hash non-interactively
    const trustRes = runCli(["trust", ".", "--yes", "--json"], projectDir, env);
    assert.equal(trustRes.status, 0, `reflex trust . --yes --json failed: ${trustRes.stderr}`);
    const trustJson = JSON.parse(trustRes.stdout);
    assert.equal(trustJson.ok, true);

    // 3. Validate via REFLEX_HOME env (no --home flag)
    const checkRes = runCli(["check", ".", "--json"], projectDir, env);
    assert.equal(checkRes.status, 0, `reflex check . --json failed: ${checkRes.stderr}`);
    const checkJson = JSON.parse(checkRes.stdout);
    assert.equal(checkJson.ok, true);

    // 4. Trace hit (`block`) via REFLEX_HOME env (no --home flag)
    const hitRes = runCli(
      ["trace", "--event", "tool", "--tool", "bash", "--command", "npm install", "--dir", ".", "--json"],
      projectDir,
      env,
    );
    assert.equal(hitRes.status, 0, `reflex trace hit failed: ${hitRes.stderr}`);
    const hitJson = JSON.parse(hitRes.stdout);
    assert.equal(hitJson.ok, true);
    assert.equal(hitJson.verdict?.action, "block");

    // 5. Trace miss (`allow`, skipped by `unless`) via REFLEX_HOME env (no --home flag)
    const missRes = runCli(
      ["trace", "--event", "tool", "--tool", "bash", "--command", "npm --version", "--dir", ".", "--json"],
      projectDir,
      env,
    );
    assert.equal(missRes.status, 0, `reflex trace miss failed: ${missRes.stderr}`);
    const missJson = JSON.parse(missRes.stdout);
    assert.equal(missJson.ok, true);
    assert.equal(missJson.verdict?.action, "allow");
    const ruleDecision = (missJson.rules ?? []).find((r) => typeof r.id === "string" && r.id.includes("pnpm-only"));
    assert.equal(ruleDecision?.reason, "unless");

    console.log("Cold-start agent smoke PASSED (init --host auto --dry-run, trust, check, trace block + unless allow).");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

main();
