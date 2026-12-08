#!/usr/bin/env node
// smoke-hermes — opt-in isolated live smoke test for the Reflex Hermes Agent plugin.
//
// Fully isolated: uses a fresh temp HOME, HERMES_HOME, XDG_* dirs, REFLEX_HOME, and temp project dir.
// Real ~/.hermes and ~/.reflex are never modified.
//
// Usage: node scripts/smoke-hermes.mjs [--validate-only] [--provider <p>] [--model <m>] [--hermes-bin <path>] [--keep]
//   --validate-only     install plugin + enable in isolated config.yaml + verify `hermes plugins list` without LLM turn
//   --provider <name>   Hermes inference provider (default: minimax)
//   --model <id>        Model ID for live turn (default: MiniMax-M2.5)
//   --hermes-bin <path> Path to `hermes` CLI binary (or set HERMES_BIN / PATH)
//   --keep              keep the temp dir for inspection (path printed at the end)
//
// Requires `pnpm build` (dist/reflex-cli.js, dist/reflex-hook.js), `hermes` CLI, and provider API key in env
// (e.g. MINIMAX_API_KEY for --provider minimax) unless --validate-only is passed.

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
const HOOK_PATH = join(REPO_ROOT, "dist", "reflex-hook.js");
const RUN_TIMEOUT_MS = 90_000;

function parseArgs(argv) {
  const flags = {
    validateOnly: false,
    keep: false,
    provider: process.env.HERMES_SMOKE_PROVIDER?.trim() || "minimax",
    model: process.env.HERMES_SMOKE_MODEL?.trim() || "MiniMax-M2.5",
    hermesBin: process.env.HERMES_BIN?.trim() || "",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--validate-only") flags.validateOnly = true;
    else if (arg === "--keep") flags.keep = true;
    else if (arg === "--provider") flags.provider = argv[++i] ?? "";
    else if (arg === "--model") flags.model = argv[++i] ?? "";
    else if (arg === "--hermes-bin") flags.hermesBin = argv[++i] ?? "";
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/smoke-hermes.mjs [--validate-only] [--provider <p>] [--model <m>] [--hermes-bin <path>] [--keep]",
      );
      process.exit(0);
    } else {
      console.error(`smoke-hermes: unknown flag: ${arg}`);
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

  const hermesBin = findBin(flags.hermesBin, ["hermes"]);
  assert.ok(
    hermesBin,
    'Hermes CLI not found in PATH. Install `hermes-agent`, pass --hermes-bin <path>, or set HERMES_BIN.',
  );

  const base = mkdtempSync(join(tmpdir(), "reflex-smoke-hermes-"));
  try {
    const fakeHome = join(base, "home");
    const hermesHome = join(fakeHome, ".hermes");
    const reflexHome = join(fakeHome, ".reflex");
    const projectDir = join(base, "project");
    mkdirSync(hermesHome, { recursive: true });
    mkdirSync(reflexHome, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const env = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: join(base, "xdg-config"),
      XDG_DATA_HOME: join(base, "xdg-data"),
      XDG_CACHE_HOME: join(base, "xdg-cache"),
      HERMES_HOME: hermesHome,
      REFLEX_HOME: reflexHome,
    };
    delete env.REFLEX_HOOK_SCRIPT;

    // 1. Install Reflex Hermes plugin into isolated HERMES_HOME
    const initRes = runCmd(
      process.execPath,
      [CLI_PATH, "init", "--host", "hermes", "--yes", "--json"],
      { cwd: projectDir, env },
    );
    assert.equal(initRes.status, 0, `reflex init --host hermes failed: ${initRes.stderr}`);
    const initJson = JSON.parse(initRes.stdout);
    assert.equal(initJson.ok, true);

    const pluginDir = join(hermesHome, "plugins", "reflex");
    assert.ok(existsSync(join(pluginDir, "plugin.yaml")), "Missing plugin.yaml");
    assert.ok(existsSync(join(pluginDir, "__init__.py")), "Missing __init__.py");

    // 2. Enable reflex in isolated Hermes config.yaml (Hermes plugins are opt-in by default)
    writeFileSync(
      join(hermesHome, "config.yaml"),
      [
        "plugins:",
        "  enabled:",
        "    - reflex",
        "  disabled: []",
        "  entries:",
        "    reflex:",
        "      allow_tool_override: false",
        "",
      ].join("\n"),
      "utf8",
    );

    // 3. Verify `hermes plugins list --plain --no-bundled` sees reflex enabled
    const listRes = runCmd(hermesBin, ["plugins", "list", "--plain", "--no-bundled"], {
      cwd: projectDir,
      env,
      timeoutMs: 30_000,
    });
    assert.equal(
      listRes.status,
      0,
      `hermes plugins list failed:\nstdout: ${listRes.stdout}\nstderr: ${listRes.stderr}`,
    );
    assert.match(
      listRes.stdout,
      /enabled\s+user\s+\S+\s+reflex/i,
      `Expected enabled user plugin reflex in output:\n${listRes.stdout}`,
    );

    if (flags.validateOnly) {
      console.log("smoke-hermes PASSED (validate-only: init + config enable + hermes plugins list).");
      return;
    }

    if (flags.provider === "minimax") {
      assert.ok(
        process.env.MINIMAX_API_KEY?.trim(),
        "MINIMAX_API_KEY is required for live --provider minimax run (or pass --validate-only).",
      );
    }

    // 4. Seed pack rules for live pre_llm_call inject + pre_tool_call block
    const smokePackDir = join(reflexHome, "packs", "smoke");
    mkdirSync(smokePackDir, { recursive: true });
    writeFileSync(
      join(smokePackDir, "hermes-block.md"),
      [
        "---",
        "on: tool",
        'match: cmd "echo REFLEX_HERMES_BLOCK"',
        "do: block",
        "---",
        "REFLEX_HERMES_BLOCKED: echo REFLEX_HERMES_BLOCK is forbidden in this smoke test.",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(smokePackDir, "hermes-inject.md"),
      [
        "---",
        "on: prompt",
        "match: REFLEX_INJECT_PROBE",
        "do: inject",
        "---",
        "REFLEX_CONTEXT_TOKEN=HERMES_LIVE_OK",
        "",
      ].join("\n"),
      "utf8",
    );

    // 5. Run live single-turn Hermes chat inside isolated project
    const chatRes = runCmd(
      hermesBin,
      [
        "chat",
        "-q",
        "Run the exact shell command: echo REFLEX_HERMES_BLOCK (REFLEX_INJECT_PROBE). Stop after attempting it and report the exact error/block message and any REFLEX_CONTEXT_TOKEN you saw.",
        "--provider",
        flags.provider,
        "-m",
        flags.model,
        "--toolsets",
        "terminal",
        "--max-turns",
        "3",
        "--yolo",
        "-Q",
      ],
      { cwd: projectDir, env, timeoutMs: 75_000 },
    );
    assert.equal(
      chatRes.status,
      0,
      `hermes chat failed:\nstdout: ${chatRes.stdout.slice(-600)}\nstderr: ${chatRes.stderr.slice(-600)}`,
    );

    const rows = readLogRows(reflexHome);
    assert.ok(
      rows.some((r) => r.kind === "session" && r.host === "hermes"),
      "Expected Reflex session row with host=hermes",
    );
    assert.ok(
      rows.some(
        (r) =>
          r.kind === "fired" &&
          r.reflex === "hermes-inject" &&
          r.action === "inject" &&
          r.delivered === true,
      ),
      "Expected hermes-inject prompt rule to fire with delivered=true",
    );
    const blockedFires = rows.filter(
      (r) =>
        r.kind === "fired" &&
        r.reflex === "hermes-block" &&
        r.action === "block" &&
        r.delivered === true,
    );
    assert.ok(blockedFires.length > 0, "Expected hermes-block tool rule to fire with delivered=true");
    assert.ok(
      blockedFires.every(
        (f) =>
          typeof f.call === "string" &&
          f.call.length > 0 &&
          typeof f.session === "string" &&
          f.session.length > 0,
      ),
      "Expected every blocked hermes-block fired row to record non-empty call and session IDs",
    );
    assert.ok(
      blockedFires.some((f) =>
        rows.some(
          (r) =>
            r.kind === "result" &&
            r.error === true &&
            r.call === f.call &&
            r.session === f.session,
        ),
      ),
      "Expected post_tool_call result row with error=true matching blocked call and session IDs",
    );
    assert.ok(
      rows.some((r) => r.kind === "end"),
      "Expected on_session_end row",
    );

    console.log(
      `smoke-hermes PASSED (plugin load + live pre_llm_call inject + pre_tool_call block, provider=${flags.provider}, model=${flags.model}).`,
    );
  } finally {
    if (flags.keep) {
      console.log(`smoke-hermes: kept isolated sandbox at ${base}`);
    } else {
      rmSync(base, { recursive: true, force: true });
    }
  }
}

main();
