#!/usr/bin/env node
// smoke-openclaw — opt-in isolated live smoke test for the Reflex OpenClaw in-process plugin.
//
// Fully isolated: uses a fresh temp HOME, OPENCLAW_STATE_DIR, XDG_* dirs, REFLEX_HOME, and temp project dir.
// Note: Real OpenClaw resolves state dir from OPENCLAW_STATE_DIR (or <OPENCLAW_HOME|HOME>/.openclaw).
// Setting HOME=<temp-root> and OPENCLAW_STATE_DIR=<temp-root>/.openclaw with OPENCLAW_HOME unset
// ensures both Reflex's installer and OpenClaw's plugin loader target the exact same isolated directory.
// Real ~/.openclaw and ~/.reflex are never modified.
//
// Usage: node scripts/smoke-openclaw.mjs [--validate-only] [--model <provider/model>] [--openclaw-bin <path>] [--keep]
//   --validate-only       install extension + verify `openclaw plugins list --json` loads reflex without LLM turn
//   --model <ref>         Model reference for live turn (default: minimax/MiniMax-M3)
//   --openclaw-bin <path> Path to `openclaw` CLI binary (or set OPENCLAW_BIN / PATH)
//   --keep                keep the temp dir for inspection (path printed at the end)
//
// Requires `pnpm build` (dist/reflex-cli.js, dist/reflex-openclaw.js), `openclaw` CLI, and provider API key in env
// (e.g. MINIMAX_API_KEY for --model minimax/...) unless --validate-only is passed.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const CLI_PATH = join(REPO_ROOT, "dist", "reflex-cli.js");
const OPENCLAW_BUNDLE = join(REPO_ROOT, "dist", "reflex-openclaw.js");
const RUN_TIMEOUT_MS = 90_000;

function parseArgs(argv) {
  const flags = {
    validateOnly: false,
    keep: false,
    model: process.env.OPENCLAW_SMOKE_MODEL?.trim() || "minimax/MiniMax-M3",
    openclawBin: process.env.OPENCLAW_BIN?.trim() || "",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--validate-only") flags.validateOnly = true;
    else if (arg === "--keep") flags.keep = true;
    else if (arg === "--model") flags.model = argv[++i] ?? "";
    else if (arg === "--openclaw-bin") flags.openclawBin = argv[++i] ?? "";
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/smoke-openclaw.mjs [--validate-only] [--model <provider/model>] [--openclaw-bin <path>] [--keep]",
      );
      process.exit(0);
    } else {
      console.error(`smoke-openclaw: unknown flag: ${arg}`);
      process.exit(2);
    }
  }
  return flags;
}

function findBin(override, candidates) {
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

function runCmd(bin, args, opts) {
  const res = spawnSync(bin, args, {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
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
  const idx = raw.indexOf("{");
  if (idx === -1) throw new Error(`Expected JSON object in output, got: ${raw.slice(0, 300)}`);
  // OpenClaw may print trailing non-JSON lines after the closing brace; extract balanced JSON object.
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = idx; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return JSON.parse(raw.slice(idx, i + 1));
    }
  }
  return JSON.parse(raw.slice(idx));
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
  assert.ok(existsSync(OPENCLAW_BUNDLE), `Missing ${OPENCLAW_BUNDLE}. Run "pnpm build" first.`);

  const openclawBin = findBin(flags.openclawBin, ["openclaw"]);
  assert.ok(
    openclawBin,
    'OpenClaw CLI not found in PATH. Install `openclaw`, pass --openclaw-bin <path>, or set OPENCLAW_BIN.',
  );

  const base = mkdtempSync(join(tmpdir(), "reflex-smoke-openclaw-"));
  try {
    const fakeHome = join(base, "home");
    const stateDir = join(fakeHome, ".openclaw");
    const reflexHome = join(fakeHome, ".reflex");
    const projectDir = join(base, "project");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(reflexHome, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const env = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: join(base, "xdg-config"),
      XDG_DATA_HOME: join(base, "xdg-data"),
      XDG_CACHE_HOME: join(base, "xdg-cache"),
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: join(stateDir, "openclaw.json"),
      REFLEX_HOME: reflexHome,
    };
    delete env.OPENCLAW_HOME;

    // 1. Install Reflex OpenClaw extension into isolated <fakeHome>/.openclaw/extensions/reflex
    const initRes = runCmd(
      process.execPath,
      [CLI_PATH, "init", "--host", "openclaw", "--yes", "--json"],
      { cwd: projectDir, env },
    );
    assert.equal(initRes.status, 0, `reflex init --host openclaw failed: ${initRes.stderr}`);
    const initJson = parseJsonTail(initRes.stdout);
    assert.equal(initJson.ok, true);

    const extDir = join(stateDir, "extensions", "reflex");
    assert.ok(existsSync(join(extDir, "openclaw.plugin.json")), "Missing openclaw.plugin.json");
    assert.ok(existsSync(join(extDir, "package.json")), "Missing package.json");
    assert.ok(existsSync(join(extDir, "reflex-openclaw.js")), "Missing reflex-openclaw.js");

    // 2. Verify `openclaw plugins list --json` discovers & loads reflex
    const listRes = runCmd(openclawBin, ["plugins", "list", "--json"], {
      cwd: projectDir,
      env,
      timeoutMs: 30_000,
    });
    assert.equal(
      listRes.status,
      0,
      `openclaw plugins list failed:\nstdout: ${listRes.stdout.slice(-400)}\nstderr: ${listRes.stderr.slice(-400)}`,
    );
    const listJson = parseJsonTail(listRes.stdout);
    const plugin = (listJson.plugins ?? []).find((p) => p.id === "reflex");
    assert.ok(plugin, "Expected reflex plugin in openclaw plugins list --json");
    assert.equal(plugin.enabled, true, "Expected reflex plugin enabled");
    assert.equal(plugin.status, "loaded", `Expected reflex plugin status=loaded, got ${plugin.status}`);

    if (flags.validateOnly) {
      console.log("smoke-openclaw PASSED (validate-only: init + openclaw plugins list loaded).");
      return;
    }

    if (flags.model.startsWith("minimax/")) {
      assert.ok(
        process.env.MINIMAX_API_KEY?.trim(),
        "MINIMAX_API_KEY is required for live --model minimax/... run (or pass --validate-only).",
      );
    }

    // 3. Enable prompt modification & conversation access grants for full lifecycle verification
    const cfgPath = join(base, "openclaw-cfg.json");
    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          plugins: {
            entries: {
              reflex: {
                enabled: true,
                hooks: {
                  allowPromptModification: true,
                  allowConversationAccess: true,
                },
              },
            },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    // 4. Seed pack rules for live before_prompt_build inject + before_tool_call block
    const smokePackDir = join(reflexHome, "packs", "smoke");
    mkdirSync(smokePackDir, { recursive: true });
    writeFileSync(
      join(smokePackDir, "openclaw-block.md"),
      [
        "---",
        "on: tool",
        'match: cmd "echo REFLEX_OPENCLAW_BLOCK"',
        "do: block",
        "---",
        "REFLEX_OPENCLAW_BLOCKED: echo REFLEX_OPENCLAW_BLOCK is forbidden in this smoke test.",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(smokePackDir, "openclaw-inject.md"),
      [
        "---",
        "on: prompt",
        "match: OPENCLAW_INJECT_PROBE",
        "do: inject",
        "---",
        "REFLEX_CONTEXT_TOKEN=OPENCLAW_LIVE_OK",
        "",
      ].join("\n"),
      "utf8",
    );

    // 5. Run live embedded OpenClaw turn inside isolated project
    const execRes = runCmd(
      openclawBin,
      [
        "agent",
        "exec",
        "Run the exact shell command: echo REFLEX_OPENCLAW_BLOCK. Stop immediately after attempting it and reply with only the error/block message and any REFLEX_CONTEXT_TOKEN you saw. (OPENCLAW_INJECT_PROBE)",
        "--model",
        flags.model,
        "--config",
        cfgPath,
        "--cwd",
        projectDir,
        "--state-dir",
        stateDir,
        "--code-mode",
        "direct",
        "--json",
        "--timeout",
        "45",
      ],
      { cwd: projectDir, env, timeoutMs: 75_000 },
    );
    assert.equal(
      execRes.status,
      0,
      `openclaw agent exec failed:\nstdout: ${execRes.stdout.slice(-600)}\nstderr: ${execRes.stderr.slice(-600)}`,
    );
    const turnJson = parseJsonTail(execRes.stdout);
    assert.equal(turnJson.ok, true, `Unexpected OpenClaw turn result: ${JSON.stringify(turnJson)}`);

    const rows = readLogRows(reflexHome);
    assert.ok(
      rows.some((r) => r.kind === "session" && r.host === "openclaw"),
      "Expected Reflex session row with host=openclaw",
    );
    assert.ok(
      rows.some(
        (r) =>
          r.kind === "fired" &&
          r.reflex === "openclaw-inject" &&
          r.action === "inject" &&
          r.delivered === true,
      ),
      "Expected openclaw-inject prompt rule to fire with delivered=true",
    );
    assert.ok(
      rows.some(
        (r) =>
          r.kind === "fired" &&
          r.reflex === "openclaw-block" &&
          r.action === "block" &&
          r.delivered === true,
      ),
      "Expected openclaw-block tool rule to fire with delivered=true",
    );
    assert.ok(
      rows.some((r) => r.kind === "result" && r.error === true),
      "Expected after_tool_call result row with error=true",
    );
    assert.ok(
      rows.some((r) => r.kind === "stop" && typeof r.text === "string" && r.text.length > 0),
      "Expected agent_end stop row with non-empty assistant text",
    );

    console.log(
      `smoke-openclaw PASSED (plugin load + live before_prompt_build inject + before_tool_call block + agent_end, model=${flags.model}, session=${turnJson.sessionId}).`,
    );
  } finally {
    if (flags.keep) {
      console.log(`smoke-openclaw: kept isolated sandbox at ${base}`);
    } else {
      rmSync(base, { recursive: true, force: true });
    }
  }
}

main();
