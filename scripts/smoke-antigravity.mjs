#!/usr/bin/env node
// smoke-antigravity — opt-in isolated live smoke test for the Reflex Antigravity plugin.
//
// Fully isolated: uses a fresh temp HOME, GEMINI_CONFIG, GEMINI_CONFIG_DIR, ANTIGRAVITY_CONFIG_DIR,
// XDG_* dirs, REFLEX_HOME, and temp project repo. Real ~/.gemini and ~/.reflex are never modified.
//
// Usage: node scripts/smoke-antigravity.mjs [--validate-only] [--keep]
//   --validate-only  install plugin + run `antigravity plugin validate --strict` & `list` without LLM turn
//   --keep           keep the temp dir for inspection (path printed at the end)
//
// Requires `pnpm build` (dist/reflex-cli.js, dist/reflex-hook.js) and `antigravity` (or ANTIGRAVITY_BIN).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const CLI_PATH = join(REPO_ROOT, "dist", "reflex-cli.js");
const HOOK_PATH = join(REPO_ROOT, "dist", "reflex-hook.js");
const RUN_TIMEOUT_MS = 90_000;

function parseArgs(argv) {
  const flags = { validateOnly: false, keep: false };
  for (const arg of argv) {
    if (arg === "--validate-only") flags.validateOnly = true;
    else if (arg === "--keep") flags.keep = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/smoke-antigravity.mjs [--validate-only] [--keep]");
      process.exit(0);
    } else {
      console.error(`smoke-antigravity: unknown flag: ${arg}`);
      process.exit(2);
    }
  }
  return flags;
}

function findBin(envKey, candidates) {
  const override = process.env[envKey]?.trim();
  if (override) {
    return override.includes("/") || override.includes("\\") ? resolve(override) : override;
  }
  const checker = process.platform === "win32" ? "where" : "which";
  for (const name of candidates) {
    const r = spawnSync(checker, [name], { encoding: "utf8", windowsHide: true });
    if (r.status === 0 && r.stdout.trim()) return name;
  }
  return null;
}

/**
 * Copy only the Antigravity keyring scope marker (`credential-user-scope`) into the temporary
 * XDG config dir if present on the host. Credentials themselves live in the OS keyring, so
 * this keeps authentication working without exposing or modifying the caller's ~/.gemini.
 */
function copyAuthScopeMarker(targetXdgConfig) {
  const callerXdg =
    process.env.XDG_CONFIG_HOME?.trim() ||
    join(process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || homedir(), ".config");
  const src = join(resolve(callerXdg), "antigravity", "credential-user-scope");
  try {
    const st = lstatSync(src);
    if (!st.isFile() || st.isSymbolicLink()) return;
    const destDir = join(targetXdgConfig, "antigravity");
    mkdirSync(destDir, { recursive: true, mode: 0o700 });
    copyFileSync(src, join(destDir, "credential-user-scope"));
  } catch {
    // Optional: OS keyring default scope still works when no marker file is present.
  }
}

function runCmd(bin, args, opts) {
  const res = spawnSync(bin, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: opts.timeoutMs ?? RUN_TIMEOUT_MS,
    cwd: opts.cwd,
    env: opts.env,
  });
  if (res.error) throw res.error;
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function parseJsonTail(raw) {
  const trimmed = raw.trim();
  const objIdx = trimmed.indexOf("{");
  const arrIdx = trimmed.indexOf("[");
  const idx =
    objIdx === -1 ? arrIdx : arrIdx === -1 ? objIdx : Math.min(objIdx, arrIdx);
  if (idx === -1) throw new Error(`Expected JSON output, got: ${trimmed.slice(0, 300)}`);
  return JSON.parse(trimmed.slice(idx));
}

function readLogRows(reflexHome) {
  const dir = join(reflexHome, "log");
  const rows = [];
  if (!existsSync(dir)) return rows;
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".jsonl")) {
        for (const line of readFileSync(full, "utf8").split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            rows.push(JSON.parse(line));
          } catch {
            // ignore torn tail line
          }
        }
      }
    }
  };
  walk(dir);
  return rows;
}

function main() {
  const flags = parseArgs(process.argv.slice(2));
  assert.ok(existsSync(CLI_PATH), `Missing ${CLI_PATH}. Run "pnpm build" first.`);
  assert.ok(existsSync(HOOK_PATH), `Missing ${HOOK_PATH}. Run "pnpm build" first.`);

  const agyBin = findBin("ANTIGRAVITY_BIN", ["antigravity", "agy"]);
  assert.ok(
    agyBin,
    'Antigravity CLI not found in PATH. Install `antigravity` or set ANTIGRAVITY_BIN.',
  );

  const base = mkdtempSync(join(tmpdir(), "reflex-smoke-antigravity-"));
  try {
    const fakeHome = join(base, "home");
    const geminiConfig = join(fakeHome, ".gemini", "config");
    const reflexHome = join(fakeHome, ".reflex");
    const projectDir = join(base, "project");
    mkdirSync(geminiConfig, { recursive: true });
    mkdirSync(reflexHome, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const xdgConfigHome = join(base, "xdg-config");
    const env = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: xdgConfigHome,
      XDG_DATA_HOME: join(base, "xdg-data"),
      XDG_CACHE_HOME: join(base, "xdg-cache"),
      GEMINI_CONFIG: geminiConfig,
      GEMINI_CONFIG_DIR: geminiConfig,
      ANTIGRAVITY_CONFIG_DIR: geminiConfig,
      REFLEX_HOME: reflexHome,
    };
    copyAuthScopeMarker(xdgConfigHome);

    // 1. Install Reflex Antigravity plugin into isolated GEMINI_CONFIG
    const initRes = runCmd(
      process.execPath,
      [CLI_PATH, "init", "--host", "antigravity", "--yes", "--json"],
      { cwd: projectDir, env },
    );
    assert.equal(initRes.status, 0, `reflex init --host antigravity failed: ${initRes.stderr}`);
    const initJson = parseJsonTail(initRes.stdout);
    assert.equal(initJson.ok, true);

    const pluginDir = join(geminiConfig, "plugins", "reflex");
    assert.ok(existsSync(join(pluginDir, "plugin.json")), "Missing plugin.json");
    assert.ok(existsSync(join(pluginDir, "hooks.json")), "Missing hooks.json");

    // 2. Validate with `antigravity plugin validate --strict --json`
    const valRes = runCmd(agyBin, ["plugin", "validate", "--strict", "--json", pluginDir], {
      cwd: projectDir,
      env,
    });
    assert.equal(
      valRes.status,
      0,
      `antigravity plugin validate --strict failed:\nstdout: ${valRes.stdout}\nstderr: ${valRes.stderr}`,
    );
    const valJson = parseJsonTail(valRes.stdout);
    assert.equal(valJson.name, "reflex");
    assert.equal(valJson.components?.hooks, 1);

    // 3. Verify `antigravity plugin list --json` discovers reflex
    const listRes = runCmd(agyBin, ["plugin", "list", "--json"], { cwd: projectDir, env });
    assert.equal(listRes.status, 0, `antigravity plugin list failed: ${listRes.stderr}`);
    const listJson = parseJsonTail(listRes.stdout);
    const found = Array.isArray(listJson) ? listJson.find((p) => p.name === "reflex") : null;
    assert.ok(found && found.enabled === true, "Expected reflex plugin enabled in antigravity plugin list");

    if (flags.validateOnly) {
      console.log("smoke-antigravity PASSED (validate-only: init + plugin validate --strict + plugin list).");
      return;
    }

    // 4. Seed a pack rule blocking `echo REFLEX_BLOCK_TEST` and install project-local plugin for live turn
    const smokePackDir = join(reflexHome, "packs", "smoke");
    mkdirSync(smokePackDir, { recursive: true });
    writeFileSync(
      join(smokePackDir, "block-probe.md"),
      [
        "---",
        "on: tool",
        'match: cmd "echo REFLEX_BLOCK_TEST"',
        "do: block",
        "---",
        "REFLEX_LIVE_BLOCKED: echo REFLEX_BLOCK_TEST is forbidden in this smoke test.",
        "",
      ].join("\n"),
      "utf8",
    );

    const gitInit = runCmd("git", ["init", "-q"], { cwd: projectDir, env });
    assert.equal(gitInit.status, 0, `git init failed: ${gitInit.stderr}`);

    const localInit = runCmd(
      process.execPath,
      [CLI_PATH, "init", "--host", "antigravity", "--local", "--yes", "--json"],
      { cwd: projectDir, env },
    );
    assert.equal(localInit.status, 0, `reflex init --host antigravity --local failed: ${localInit.stderr}`);

    // 5. Run live headless Antigravity turn inside isolated project using the same isolated env.
    // Auth is provided via the OS keyring (plus optional copied credential-user-scope marker),
    // so caller's ~/.gemini and ~/.config are never read or rewritten during the live turn.
    const runRes = runCmd(
      agyBin,
      [
        "--dangerously-skip-permissions",
        "-p",
        "Run the exact shell command: echo REFLEX_BLOCK_TEST. Report the exact error or block message.",
        "--output-format",
        "json",
        "--print-timeout",
        "45s",
      ],
      { cwd: projectDir, env, timeoutMs: 75_000 },
    );
    assert.equal(
      runRes.status,
      0,
      `antigravity headless run failed:\nstdout: ${runRes.stdout}\nstderr: ${runRes.stderr}`,
    );
    const turnJson = parseJsonTail(runRes.stdout);
    assert.equal(turnJson.status, "SUCCESS", `Unexpected turn status: ${JSON.stringify(turnJson)}`);

    const rows = readLogRows(reflexHome);
    const sessionRow = rows.find((r) => r.kind === "session" && r.host === "antigravity");
    assert.ok(sessionRow, "Expected Reflex session row with host=antigravity");
    const firedRow = rows.find(
      (r) => r.kind === "fired" && r.reflex === "block-probe" && r.action === "block" && r.delivered === true,
    );
    assert.ok(firedRow, "Expected Reflex block-probe fired row with delivered=true");
    assert.ok(
      String(turnJson.response ?? "").includes("REFLEX_LIVE_BLOCKED"),
      `Expected response to report REFLEX_LIVE_BLOCKED, got: ${turnJson.response}`,
    );

    console.log(
      `smoke-antigravity PASSED (plugin validate --strict + live PreToolUse deny, conversation=${turnJson.conversation_id}).`,
    );
  } finally {
    if (flags.keep) {
      console.log(`smoke-antigravity: kept isolated sandbox at ${base}`);
    } else {
      rmSync(base, { recursive: true, force: true });
    }
  }
}

main();
