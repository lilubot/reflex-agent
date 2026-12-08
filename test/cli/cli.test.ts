import { spawnSync } from "node:child_process";
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { projectKey, sha256 } from "../../src/core/index.ts";
import { runHook as runClaudeCodeHook } from "../../src/claude-code/hook.ts";
import { runCliMain } from "../../src/cli/main.ts";
import { distDir, resolveOsHome, resolveReflexHome } from "../../src/cli/project.ts";
import { skipWithoutBuild } from "../built-artifact.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const tempRoots: string[] = [];

afterAll(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeSandbox(prefix = "reflex-cli-test-"): {
  root: string;
  osHome: string;
  home: string;
  repo: string;
  out: string;
  env: (extra?: Record<string, string | undefined>) => NodeJS.ProcessEnv;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  const osHome = join(root, "os-home");
  const home = join(root, "reflex-home");
  const repo = join(root, "repo");
  const out = join(root, "out");
  mkdirSync(osHome, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(out, { recursive: true });

  const env = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
    const merged: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: osHome,
      USERPROFILE: osHome,
      REFLEX_HOME: home,
      CLAUDE_CONFIG_DIR: join(osHome, ".claude"),
      CODEX_HOME: join(osHome, ".codex"),
      PI_CODING_AGENT_DIR: join(osHome, ".pi", "agent"),
      OMP_AGENT_DIR: join(osHome, ".omp", "agent"),
      ANTIGRAVITY_CONFIG_DIR: join(osHome, ".gemini", "config"),
      GEMINI_CONFIG: join(osHome, ".gemini", "config"),
      GEMINI_CONFIG_DIR: join(osHome, ".gemini", "config"),
      HERMES_HOME: join(osHome, ".hermes"),
      OPENCLAW_STATE_DIR: join(osHome, ".openclaw"),
      OPENCLAW_HOME: osHome,
      REFLEX_PAUSED: "",
    };
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete merged[k];
      else merged[k] = v;
    }
    return merged;
  };
  return { root, osHome, home, repo, out, env };
}

async function runInProc(
  argv: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ status: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const status = await runCliMain(argv, {
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
    cwd: opts.cwd,
    env: opts.env,
    stdinIsTTY: false,
  });
  return { status, stdout, stderr };
}

function runBuiltCli(
  argv: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): { status: number; stdout: string; stderr: string } {
  const cliPath = join(REPO_ROOT, "dist", "reflex-cli.js");
  const res = spawnSync("node", [cliPath, ...argv], {
    cwd: opts.cwd,
    env: opts.env,
    encoding: "utf8",
    timeout: 15_000,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

describe("CLI project/home resolution", () => {
  test("resolveOsHome prefers HOME/USERPROFILE and resolveReflexHome honors REFLEX_HOME", () => {
    const sb = makeSandbox();
    expect(resolveOsHome(sb.env())).toBe(resolve(sb.osHome));
    expect(resolveReflexHome(sb.env())).toBe(resolve(sb.home));
    expect(resolveReflexHome(sb.env({ REFLEX_HOME: undefined }))).toBe(join(resolve(sb.osHome), ".reflex"));
    expect(existsSync(distDir())).toBe(true);
  });
});

describe("CLI argument parser, help, version, and exit codes", () => {
  test("--version and --help return 0 with JSON and human output", async () => {
    const sb = makeSandbox();
    const ver = await runInProc(["--version"], { cwd: sb.repo, env: sb.env() });
    expect(ver.status).toBe(0);
    expect(ver.stdout.trim()).toBe("0.3.0");

    const verJson = await runInProc(["--version", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(verJson.status).toBe(0);
    expect(JSON.parse(verJson.stdout)).toEqual({ ok: true, name: "reflex", version: "0.3.0" });

    const help = await runInProc(["--help"], { cwd: sb.repo, env: sb.env() });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("reflex init --host auto --dry-run --json");
    expect(help.stdout).toContain("Exit Codes:");

    const cmdHelp = await runInProc(["init", "--help"], { cwd: sb.repo, env: sb.env() });
    expect(cmdHelp.status).toBe(0);
    expect(cmdHelp.stdout).toContain("reflex init --host auto --yes --json");
  });

  test("unknown command, unknown flag, missing flag value, and invalid choices exit 2", async () => {
    const sb = makeSandbox();
    for (const badArgs of [
      ["nonexistent-cmd"],
      ["status", "--unknown-flag"],
      ["init", "--host"],
      ["init", "--host", "bogus"],
      ["init", "--plugin", "--uninstall"],
      ["init", "--host", "pi", "--plugin"],
      ["report", "--log-dir", sb.home, "--project", sb.repo],
      ["report", "--since", "not-a-date"],
      ["report", "--followup", "["],
      ["export"],
      ["export", "--day", "2026-99-99", "--out", join(sb.out, "x.json")],
      ["export", "--day", "2026-11-28"],
      ["export", "--day", "2026-11-28", "--out", join(sb.out, "a.json"), "--out-dir", sb.out],
      ["review", "--apply", "0"],
    ]) {
      const res = await runInProc(badArgs, { cwd: sb.repo, env: sb.env() });
      expect(res.status).toBe(2);
      expect(res.stderr.trim().length).toBeGreaterThan(0);

      const jsonRes = await runInProc([...badArgs, "--json"], { cwd: sb.repo, env: sb.env() });
      expect(jsonRes.status).toBe(2);
      const parsed = JSON.parse(jsonRes.stdout) as { ok: boolean; errors: Array<{ code: string; message: string }> };
      expect(parsed.ok).toBe(false);
      expect(parsed.errors.length).toBeGreaterThan(0);
    }

    const missingValBeforeJson = await runInProc(["init", "--host", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(missingValBeforeJson.status).toBe(2);
    expect(JSON.parse(missingValBeforeJson.stdout).ok).toBe(false);
  });
});

describe("reflex init", () => {
  test("--host auto with zero installed hosts exits 0 and creates no files", async () => {
    const sb = makeSandbox();
    const res = await runInProc(["init", "--host", "auto", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; detected: string[]; changed: boolean };
    expect(parsed.ok).toBe(true);
    expect(parsed.detected).toEqual([]);
    expect(parsed.changed).toBe(false);
    expect(readdirSync(sb.osHome)).toEqual([]);
    expect(existsSync(join(sb.home, "runtime"))).toBe(false);
  });

  test("--host auto detects partial hosts, supports --dry-run, and is idempotent", async () => {
    if (skipWithoutBuild()) return; // init installs runtimes from dist/
    const sb = makeSandbox();
    const ccDir = join(sb.osHome, ".claude");
    const codexDir = join(sb.osHome, ".codex");
    mkdirSync(ccDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });

    const initialSettings = `${JSON.stringify(
      {
        theme: "light",
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo keep-cc" }] }],
        },
      },
      null,
      2,
    )}\n`;
    const settingsPath = join(ccDir, "settings.json");
    writeFileSync(settingsPath, initialSettings, "utf8");

    const dry = await runInProc(["init", "--host", "auto", "--dry-run", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(dry.status).toBe(0);
    const dryJson = JSON.parse(dry.stdout) as { ok: boolean; dryRun: boolean; detected: string[]; changed: boolean };
    expect(dryJson.ok).toBe(true);
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.detected).toEqual(["claude-code", "codex"]);
    expect(dryJson.changed).toBe(true);
    expect(readFileSync(settingsPath, "utf8")).toBe(initialSettings);
    expect(existsSync(join(codexDir, "hooks.json"))).toBe(false);
    expect(existsSync(join(sb.home, "runtime"))).toBe(false);

    const first = await runInProc(["init", "--host", "auto", "--yes"], { cwd: sb.repo, env: sb.env() });
    expect(first.status).toBe(0);
    expect(readFileSync(settingsPath, "utf8")).toContain("echo keep-cc");
    expect(readFileSync(settingsPath, "utf8")).toContain("reflex-cc.js");
    expect(existsSync(join(codexDir, "hooks.json"))).toBe(true);
    expect(existsSync(join(sb.home, "runtime", "package.json"))).toBe(true);
    expect(existsSync(join(sb.osHome, ".pi", "agent", "extensions", "reflex.js"))).toBe(false);
    expect(existsSync(join(sb.osHome, ".omp", "agent", "extensions", "reflex.js"))).toBe(false);

    const second = await runInProc(["init", "--host", "auto", "--yes", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(second.status).toBe(0);
    const secondJson = JSON.parse(second.stdout) as { ok: boolean; changed: boolean };
    expect(secondJson.changed).toBe(false);
  });

  test("individual hosts (pi, omp, claude-code, codex --plugin) and --uninstall work cleanly", async () => {
    if (skipWithoutBuild()) return;
    const sb = makeSandbox();
    const env = sb.env();

    for (const host of ["pi", "omp"] as const) {
      const dry = await runInProc(["init", "--host", host, "--dry-run", "--json"], { cwd: sb.repo, env });
      expect(dry.status).toBe(0);
      const extDir = join(sb.osHome, host === "pi" ? ".pi" : ".omp", "agent", "extensions");
      expect(existsSync(extDir)).toBe(false);

      const res = await runInProc(["init", "--host", host, "--yes", "--json"], { cwd: sb.repo, env });
      expect(res.status).toBe(0);
      expect(existsSync(join(extDir, "reflex.js"))).toBe(true);
      expect(existsSync(join(extDir, "reflex-hosts.json"))).toBe(true);
      expect(existsSync(join(extDir, "package.json"))).toBe(false);

      const un = await runInProc(["init", "--host", host, "--uninstall", "--yes"], { cwd: sb.repo, env });
      expect(un.status).toBe(0);
      expect(existsSync(join(extDir, "reflex.js"))).toBe(false);
      expect(existsSync(join(extDir, "reflex-hosts.json"))).toBe(false);
    }

    const pluginRes = await runInProc(["init", "--host", "codex", "--plugin", "--dir", sb.repo, "--yes", "--json"], {
      cwd: sb.repo,
      env,
    });
    expect(pluginRes.status).toBe(0);
    const pluginJson = JSON.parse(readFileSync(join(sb.repo, ".codex-plugin", "plugin.json"), "utf8")) as {
      hooks: string;
    };
    expect(pluginJson.hooks).toBe("./hooks.json");
    expect(existsSync(join(sb.repo, "hooks.json"))).toBe(true);
  });

  test("refuses malformed settings.json / hooks.json with exit 1 and leaves bytes & runtime untouched", async () => {
    const sb = makeSandbox();
    mkdirSync(join(sb.osHome, ".claude"), { recursive: true });
    mkdirSync(join(sb.osHome, ".codex"), { recursive: true });
    const bad = "{not-valid-json";
    const ccPath = join(sb.osHome, ".claude", "settings.json");
    const cxPath = join(sb.osHome, ".codex", "hooks.json");
    writeFileSync(ccPath, bad, "utf8");
    writeFileSync(cxPath, bad, "utf8");

    const ccRes = await runInProc(["init", "--host", "claude-code", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(ccRes.status).toBe(1);
    expect(JSON.parse(ccRes.stdout).ok).toBe(false);
    expect(readFileSync(ccPath, "utf8")).toBe(bad);
    expect(existsSync(join(sb.home, "runtime", "reflex-cc.js"))).toBe(false);

    const cxRes = await runInProc(["init", "--host", "codex", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(cxRes.status).toBe(1);
    expect(JSON.parse(cxRes.stdout).ok).toBe(false);
    expect(readFileSync(cxPath, "utf8")).toBe(bad);
    expect(existsSync(join(sb.home, "runtime", "reflex-hook.js"))).toBe(false);
  });
});

describe("parity commands (status, trust, pause, resume, check, report, learn, review, distill, global, export)", () => {
  test("status, trust, pause, resume work across rules, flows, profiles, and corrupt trust.json", async () => {
    const sb = makeSandbox();
    const reflexDir = join(sb.repo, ".reflex");
    mkdirSync(reflexDir, { recursive: true });
    writeFileSync(
      join(reflexDir, "guard.md"),
      "---\non: tool\nmatch: tool~^bash$,command~danger\ndo: block\n---\n\nBlocked.\n",
    );
    writeFileSync(
      join(reflexDir, "profiles.json"),
      JSON.stringify({ kinds: { coder: { packs: ["tdd-rail"] } } }, null, 2),
    );

    const st1 = await runInProc(["status", sb.repo, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(st1.status).toBe(0);
    const st1Json = JSON.parse(st1.stdout) as { ok: boolean; counts: { untrusted: number; loaded: number } };
    expect(st1Json.ok).toBe(true);
    expect(st1Json.counts.untrusted).toBe(2);
    expect(st1Json.counts.loaded).toBe(0);

    const trDry = await runInProc(["trust", sb.repo, "--dry-run", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(trDry.status).toBe(0);
    expect(existsSync(join(sb.home, "trust.json"))).toBe(false);

    const tr = await runInProc(["trust", sb.repo, "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(tr.status).toBe(0);
    expect(JSON.parse(tr.stdout).trusted).toBe(2);
    expect(existsSync(join(sb.home, "trust.json"))).toBe(true);

    const st2 = await runInProc(["status", sb.repo, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(st2.status).toBe(0);
    expect(JSON.parse(st2.stdout).counts.loaded).toBe(1);

    const pauseRes = await runInProc(["pause", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(pauseRes.status).toBe(0);
    expect(existsSync(join(sb.home, "claude-code", "paused"))).toBe(true);
    expect(existsSync(join(sb.home, "codex", "paused"))).toBe(true);

    const resumeRes = await runInProc(["resume", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(resumeRes.status).toBe(0);
    expect(existsSync(join(sb.home, "claude-code", "paused"))).toBe(false);
    expect(existsSync(join(sb.home, "codex", "paused"))).toBe(false);

    // Corrupt trust.json refusal
    const badTrust = "{corrupt";
    writeFileSync(join(sb.home, "trust.json"), badTrust, "utf8");
    const trFail = await runInProc(["trust", sb.repo, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(trFail.status).toBe(1);
    expect(JSON.parse(trFail.stdout).ok).toBe(false);
    expect(readFileSync(join(sb.home, "trust.json"), "utf8")).toBe(badTrust);
  });

  test("check validates rules, flows, pack.json, skips SKILL.md, and reports E2/parse errors with exit 1", async () => {
    const sb = makeSandbox();
    const compiled = join(sb.out, "compiled");
    mkdirSync(compiled, { recursive: true });
    writeFileSync(join(compiled, "SKILL.md"), "---\nname: demo\ndescription: pointer\n---\n\nSee reflex.\n");
    writeFileSync(
      join(compiled, "flow.md"),
      [
        "---",
        "flow: 1",
        "start: prompt text~\\bgo\\b",
        "---",
        "## facts",
        "done: yes",
        "",
        "## done",
        "when: done=yes",
        "terminal: done",
        "Ok.",
        "",
        "## run",
        "when: done=?",
        'act: cmd "echo hi"',
        "ok: => done=yes",
        "Run echo hi.",
        "",
      ].join("\n"),
    );

    const okRes = await runInProc(["check", compiled, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(okRes.status).toBe(0);
    const okJson = JSON.parse(okRes.stdout) as { ok: boolean; checked: number; flows: unknown[] };
    expect(okJson.ok).toBe(true);
    expect(okJson.checked).toBe(1);
    expect(okJson.flows.length).toBe(1);

    // Invalid rule (bad frontmatter) -> exit 1 + structured JSON error
    const badDir = join(sb.out, "bad");
    mkdirSync(join(badDir, ".reflex"), { recursive: true });
    writeFileSync(join(badDir, ".reflex", "broken.md"), "---\non: tool\ndo: block\n---\nMissing match.\n");
    const badRes = await runInProc(["check", badDir, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(badRes.status).toBe(1);
    const badJson = JSON.parse(badRes.stdout) as { ok: boolean; errors: Array<{ code: string; file?: string }> };
    expect(badJson.ok).toBe(false);
    expect(badJson.errors.length).toBeGreaterThan(0);

    // E2 deadlock -> exit 1
    const e2Dir = join(sb.out, "e2");
    mkdirSync(join(e2Dir, ".reflex"), { recursive: true });
    writeFileSync(
      join(e2Dir, ".reflex", "deadlock.md"),
      [
        "---",
        "flow: 1",
        "start: prompt text~\\bstart\\b",
        "---",
        "## facts",
        "a: x | y",
        "",
        "## s1",
        "when: a=?",
        'act: cmd "echo 1"',
        "ok: => a=x",
        "Run 1.",
        "",
        "## done",
        "when: a=y",
        "terminal: done",
        "Done.",
        "",
      ].join("\n"),
    );
    const e2Res = await runInProc(["check", e2Dir, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(e2Res.status).toBe(1);
    expect(JSON.parse(e2Res.stdout).errors.some((e: { code: string }) => e.code === "E2")).toBe(true);
  });

  test("report, learn, review, distill, global, and export work end-to-end", async () => {
    const sb = makeSandbox();
    const key = projectKey(sb.repo);
    const logDir = join(sb.home, "log");
    mkdirSync(logDir, { recursive: true });
    const ruleContent = "---\non: tool\nmatch: tool~^bash$,command~npm\\s+publish\ndo: inject\n---\n\nCheck.\n";
    const ruleHash = sha256(ruleContent);
    mkdirSync(join(sb.repo, ".reflex"), { recursive: true });
    writeFileSync(join(sb.repo, ".reflex", "r.md"), ruleContent);

    const day = "2026-11-28";
    const t0 = Date.parse(`${day}T12:00:00.000Z`);
    const rows = [
      { ts: t0, kind: "session", project: key, active: 1, shadow: 0, host: "claude-code", hostVersion: "2.1.0", session: "s1", root: sb.repo },
      { ts: t0 + 1000, kind: "tool", tool: "bash", command: "npm publish --dry-run", call: "c1", session: "s1", root: sb.repo },
      { ts: t0 + 2000, kind: "fired", reflex: "project/r", hash: ruleHash, event: "tool", action: "inject", shadow: false, delivered: true, snippet: "Check.", call: "c1", session: "s1", root: sb.repo },
      { ts: t0 + 3000, kind: "result", tool: "bash", error: false, text: "ok", call: "c1", session: "s1", root: sb.repo },
      { ts: t0 + 4000, kind: "end", session: "s1", root: sb.repo, tokens_in: 100, tokens_out: 20, cost_usd: 0.001, cost_basis: "actual", elapsed_ms: 4000 },
    ];
    writeFileSync(join(logDir, `${key}.jsonl`), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const rep = await runInProc(["report", "--project", sb.repo, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(rep.status).toBe(0);
    const repJson = JSON.parse(rep.stdout) as { ok: boolean; projects: number; reflexes: Array<{ hash: string }> };
    expect(repJson.ok).toBe(true);
    expect(repJson.projects).toBe(1);
    expect(repJson.reflexes[0]?.hash).toBe(ruleHash);

    for (const cmdArgs of [
      ["learn", sb.repo, "--dry-run", "--json"],
      ["review", sb.repo, "--json"],
      ["distill", sb.repo, "--json"],
      ["global", sb.repo, "--json"],
    ]) {
      const r = await runInProc(cmdArgs, { cwd: sb.repo, env: sb.env() });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout).ok).toBe(true);
    }

    const outFile = join(sb.out, "evidence.json");
    const exp = await runInProc(["export", "--day", day, "--out", outFile, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(exp.status).toBe(0);
    expect(JSON.parse(exp.stdout).count).toBe(1);
    expect(existsSync(outFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(outFile).mode & 0o777).toBe(0o600);
    }
    const ev = JSON.parse(readFileSync(outFile, "utf8")) as { schema: string; version: number };
    expect(ev.schema).toBe("reflex.evidence");
    expect(ev.version).toBe(1);

    // Unclosed UTC day -> exit 1
    const future = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const futureExp = await runInProc(["export", "--day", future, "--out", join(sb.out, "future.json"), "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(futureExp.status).toBe(1);
    expect(JSON.parse(futureExp.stdout).ok).toBe(false);
  });
});

describe("built dist/reflex-cli.js Node subprocess execution", () => {
  const requireArtifact = process.env.REFLEX_REQUIRE_ARTIFACT === "1";

  test("dist/reflex-cli.js runs under node with shebang and executes --help / --version / init --dry-run --json", () => {
    const cliPath = join(REPO_ROOT, "dist", "reflex-cli.js");
    if (!requireArtifact && !existsSync(cliPath)) return;
    expect(existsSync(cliPath)).toBe(true);
    const head = readFileSync(cliPath, "utf8").slice(0, 32);
    expect(head.startsWith("#!/usr/bin/env node\n")).toBe(true);
    if (process.platform !== "win32") {
      expect((lstatSync(cliPath).mode & 0o111) !== 0).toBe(true);
    }

    const sb = makeSandbox();
    const ver = runBuiltCli(["--version"], { cwd: sb.repo, env: sb.env() });
    expect(ver.status).toBe(0);
    expect(ver.stdout.trim()).toBe("0.3.0");

    const help = runBuiltCli(["--help"], { cwd: sb.repo, env: sb.env() });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("reflex init");

    const dryInit = runBuiltCli(["init", "--host", "auto", "--dry-run", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(dryInit.status).toBe(0);
    expect(JSON.parse(dryInit.stdout).ok).toBe(true);
  });

  test("split dist/ chunks and host bundles do not carry a #! shebang, and init syncs/prunes chunks for runtime execution", async () => {
    const dist = join(REPO_ROOT, "dist");
    const cliPath = join(dist, "reflex-cli.js");
    if (!requireArtifact && !existsSync(cliPath)) return;
    expect(existsSync(cliPath)).toBe(true);

    const chunks = readdirSync(dist).filter((f) => /^chunk-.*\.js$/.test(f));
    expect(chunks.length).toBeGreaterThan(0);
    for (const name of [...chunks, "reflex-cc.js", "reflex-hook.js", "reflex-report.js"]) {
      const p = join(dist, name);
      expect(existsSync(p)).toBe(true);
      expect(readFileSync(p, "utf8").startsWith("#!")).toBe(false);
    }

    const sb = makeSandbox();
    mkdirSync(join(sb.osHome, ".claude"), { recursive: true });
    mkdirSync(join(sb.osHome, ".codex"), { recursive: true });
    const runtimeDir = join(sb.home, "runtime");
    mkdirSync(runtimeDir, { recursive: true });
    const staleChunk = join(runtimeDir, "chunk-stale123.js");
    writeFileSync(staleChunk, "export const stale = true;\n", "utf8");

    const initRes = await runInProc(["init", "--host", "auto", "--yes", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(initRes.status).toBe(0);
    expect(existsSync(staleChunk)).toBe(false);
    for (const chunk of chunks) {
      expect(existsSync(join(runtimeDir, chunk))).toBe(true);
    }

    const ccRun = spawnSync("node", [join(runtimeDir, "reflex-cc.js"), "status", sb.repo], {
      cwd: sb.repo,
      env: sb.env(),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(ccRun.status).toBe(0);

    const cxRun = spawnSync("node", [join(runtimeDir, "reflex-hook.js"), "status", sb.repo], {
      cwd: sb.repo,
      env: sb.env(),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(cxRun.status).toBe(0);

    const ccHook = spawnSync("node", [join(runtimeDir, "reflex-cc.js"), "hook", "SessionStart"], {
      cwd: sb.repo,
      env: sb.env(),
      input: JSON.stringify({ session_id: "cli-test-cc", cwd: sb.repo }),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(ccHook.status).toBe(0);

    const cxHook = spawnSync("node", [join(runtimeDir, "reflex-hook.js"), "hook", "SessionStart"], {
      cwd: sb.repo,
      env: sb.env(),
      input: JSON.stringify({ session_id: "cli-test-cx", cwd: sb.repo }),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(cxHook.status).toBe(0);
  });
});

describe("CLI ergonomics fixes (Iter 2)", () => {
  test("learn --dry-run, review --dry-run, and read-only review make zero log/ mutations and fail closed on unreadable log/", async () => {
    const sb = makeSandbox();
    const logDir = join(sb.home, "log");
    expect(existsSync(logDir)).toBe(false);

    const learnDry = await runInProc(["learn", sb.repo, "--dry-run", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(learnDry.status).toBe(0);
    expect(JSON.parse(learnDry.stdout)).toMatchObject({ ok: true, dryRun: true, proposals: [], applications: [] });
    expect(existsSync(logDir)).toBe(false);

    const reviewDry = await runInProc(["review", sb.repo, "--dry-run", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(reviewDry.status).toBe(0);
    expect(JSON.parse(reviewDry.stdout)).toMatchObject({ ok: true, dryRun: true, proposals: [], results: [] });
    expect(existsSync(logDir)).toBe(false);

    const reviewRo = await runInProc(["review", sb.repo, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(reviewRo.status).toBe(0);
    expect(JSON.parse(reviewRo.stdout)).toMatchObject({ ok: true, dryRun: true, proposals: [], results: [] });
    expect(existsSync(logDir)).toBe(false);

    // Non-directory <home>/log fails closed with LOG_READ_ERROR (exit 1)
    writeFileSync(logDir, "not-a-directory", "utf8");
    const badLearn = await runInProc(["learn", sb.repo, "--dry-run", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(badLearn.status).toBe(1);
    expect(JSON.parse(badLearn.stdout).errors[0].code).toBe("LOG_READ_ERROR");

    const badReview = await runInProc(["review", sb.repo, "--dry-run", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(badReview.status).toBe(1);
    expect(JSON.parse(badReview.stdout).errors[0].code).toBe("LOG_READ_ERROR");
  });

  test("leading global --json and help <cmd> --json work across commands and error paths", async () => {
    const sb = makeSandbox();

    const statusLeading = await runInProc(["--json", "status", sb.repo], { cwd: sb.repo, env: sb.env() });
    expect(statusLeading.status).toBe(0);
    expect(JSON.parse(statusLeading.stdout).ok).toBe(true);

    const bareJson = await runInProc(["--json"], { cwd: sb.repo, env: sb.env() });
    expect(bareJson.status).toBe(0);
    expect(JSON.parse(bareJson.stdout)).toMatchObject({ ok: true, version: "0.3.0" });

    const helpLeading = await runInProc(["--json", "--help"], { cwd: sb.repo, env: sb.env() });
    const helpTrailing = await runInProc(["--help", "--json"], { cwd: sb.repo, env: sb.env() });
    const helpCmdJson = await runInProc(["help", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(helpLeading.status).toBe(0);
    expect(JSON.parse(helpLeading.stdout)).toEqual(JSON.parse(helpTrailing.stdout));
    expect(JSON.parse(helpCmdJson.stdout)).toEqual(JSON.parse(helpTrailing.stdout));

    const verLeading = await runInProc(["--json", "--version"], { cwd: sb.repo, env: sb.env() });
    expect(verLeading.status).toBe(0);
    expect(JSON.parse(verLeading.stdout)).toEqual({ ok: true, name: "reflex", version: "0.3.0" });

    const helpInitLeading = await runInProc(["--json", "help", "init"], { cwd: sb.repo, env: sb.env() });
    const helpInitTrailing = await runInProc(["help", "init", "--json"], { cwd: sb.repo, env: sb.env() });
    const initHelpJson = await runInProc(["init", "--help", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(helpInitLeading.status).toBe(0);
    expect(helpInitTrailing.status).toBe(0);
    expect(JSON.parse(helpInitLeading.stdout)).toEqual(JSON.parse(initHelpJson.stdout));
    expect(JSON.parse(helpInitTrailing.stdout)).toEqual(JSON.parse(initHelpJson.stdout));

    const helpUnknown = await runInProc(["help", "nonexistent", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(helpUnknown.status).toBe(2);
    expect(JSON.parse(helpUnknown.stdout).errors[0].code).toBe("UNKNOWN_COMMAND");

    const missingVal = await runInProc(["--json", "init", "--host"], { cwd: sb.repo, env: sb.env() });
    expect(missingVal.status).toBe(2);
    expect(JSON.parse(missingVal.stdout).errors[0].code).toBe("MISSING_FLAG_VALUE");

    const unknownFlag = await runInProc(["--json", "--unknown-flag"], { cwd: sb.repo, env: sb.env() });
    expect(unknownFlag.status).toBe(2);
    expect(JSON.parse(unknownFlag.stdout).errors[0].code).toBe("UNKNOWN_FLAG");
  });

  test("review --apply requires --yes and applies selected proposal when --yes is passed", async () => {
    const sb = makeSandbox();

    for (const argv of [
      ["review", sb.repo, "--apply", "1"],
      ["review", sb.repo, "--apply", "1", "--json"],
      ["review", sb.repo, "--apply", "all", "--json"],
      ["review", sb.repo, "--apply", "1", "--dry-run", "--json"],
    ]) {
      const res = await runInProc(argv, { cwd: sb.repo, env: sb.env() });
      expect(res.status).toBe(2);
      if (argv.includes("--json")) {
        expect(JSON.parse(res.stdout).errors[0].code).toBe("MISSING_REQUIRED_FLAG");
      } else {
        expect(res.stderr).toContain("MISSING_REQUIRED_FLAG");
      }
    }

    // Seed failing calls across 2+ sessions, get cluster id via `distill --json`, and write valid distill answer
    const key = projectKey(sb.repo);
    const logDir = join(sb.home, "log");
    mkdirSync(logDir, { recursive: true });
    const rows = Array.from({ length: 6 }, (_, i) => {
      const sid = `s-${i + 1}`;
      const call = `c-${i + 1}`;
      const ts = 1_764_331_200_000 + i * 10_000;
      return [
        { ts, kind: "tool", tool: "bash", command: "npm run build", call, session: sid, root: sb.repo },
        { ts: ts + 100, kind: "result", tool: "bash", error: true, text: "error: ERR_FOO bad", call, session: sid, root: sb.repo },
      ];
    }).flat();
    writeFileSync(join(logDir, `${key}.jsonl`), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const distRes = await runInProc(["distill", sb.repo, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(distRes.status).toBe(0);
    const distJson = JSON.parse(distRes.stdout) as { answerPath: string; clusters: Array<{ id: string }> };
    expect(distJson.clusters.length).toBeGreaterThan(0);

    mkdirSync(join(sb.home, "distill"), { recursive: true });
    writeFileSync(
      distJson.answerPath,
      JSON.stringify([
        {
          cluster: distJson.clusters[0]!.id,
          on: "tool",
          match: "npm\\s+run\\s+build",
          body: "Check ERR_FOO prerequisites first.",
        },
      ]),
      "utf8",
    );

    const applied = await runInProc(["review", sb.repo, "--yes", "--apply", "1", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(applied.status).toBe(0);
    const appliedJson = JSON.parse(applied.stdout) as {
      ok: boolean;
      dryRun: boolean;
      results: Array<{ outcome: { status: string } }>;
    };
    expect(appliedJson.ok).toBe(true);
    expect(appliedJson.dryRun).toBe(false);
    expect(appliedJson.results.length).toBe(1);
    expect(appliedJson.results[0]?.outcome.status).toBe("applied");
  });

  test("init --local rejects pi/omp, documents [--local], and ignores ~/.pi and ~/.omp in --host auto", async () => {
    if (skipWithoutBuild()) return;
    const sb = makeSandbox();

    const help = await runInProc(["init", "--help"], { cwd: sb.repo, env: sb.env() });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("[--local]");

    for (const host of ["pi", "omp"] as const) {
      const res = await runInProc(["init", "--local", "--host", host, "--yes", "--json"], {
        cwd: sb.repo,
        env: sb.env(),
      });
      expect(res.status).toBe(2);
      expect(JSON.parse(res.stdout).errors[0].code).toBe("UNSUPPORTED_OPTION");
      expect(existsSync(join(sb.osHome, host === "pi" ? ".pi" : ".omp"))).toBe(false);
    }

    // Create ~/.pi/agent and ~/.omp/agent in osHome, and .claude in sb.repo
    mkdirSync(join(sb.osHome, ".pi", "agent"), { recursive: true });
    mkdirSync(join(sb.osHome, ".omp", "agent"), { recursive: true });
    mkdirSync(join(sb.repo, ".claude"), { recursive: true });

    const localAuto = await runInProc(["init", "--local", "--host", "auto", "--dir", sb.repo, "--yes", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(localAuto.status).toBe(0);
    const localAutoJson = JSON.parse(localAuto.stdout) as { ok: boolean; detected: string[]; changed: boolean };
    expect(localAutoJson.detected).toEqual(["claude-code"]);
    expect(localAutoJson.changed).toBe(true);
    expect(existsSync(join(sb.repo, ".claude", "settings.json"))).toBe(true);
    expect(existsSync(join(sb.osHome, ".pi", "agent", "extensions"))).toBe(false);
    expect(existsSync(join(sb.osHome, ".omp", "agent", "extensions"))).toBe(false);

    // Empty local dir with ~/.pi existing must detect nothing
    const emptyRepo = join(sb.out, "empty-repo");
    mkdirSync(emptyRepo, { recursive: true });
    const emptyLocal = await runInProc(["init", "--local", "--host", "auto", "--dir", emptyRepo, "--yes", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(emptyLocal.status).toBe(0);
    expect(JSON.parse(emptyLocal.stdout)).toMatchObject({ ok: true, detected: [], changed: false });
    expect(existsSync(join(sb.osHome, ".pi", "agent", "extensions"))).toBe(false);
  });

  test("summarizeJournalFlows unwraps FlowFactSnapshot objects and active stack.frames in status --json", async () => {
    const sb = makeSandbox();
    mkdirSync(join(sb.repo, ".reflex"), { recursive: true });
    const twoStepFlow = [
      "---",
      "flow: 1",
      "start: prompt text~\\bstart-two\\b",
      "---",
      "## facts",
      "a: yes",
      "b: yes",
      "",
      "## step1",
      "when: a=?",
      "act: cmd \"echo step1\"",
      "ok: => a=yes",
      "Run echo step1.",
      "",
      "## step2",
      "when: a=yes, b=?",
      "act: cmd \"echo step2\"",
      "ok: => b=yes",
      "Run echo step2.",
      "",
      "## done",
      "when: a=yes, b=yes",
      "terminal: done",
      "Done.",
      "",
    ].join("\n");
    const childFlow = [
      "---",
      "flow: 1",
      "start: parent",
      "---",
      "## facts",
      "c: yes",
      "",
      "## child-step",
      "when: c=?",
      "act: cmd \"echo child\"",
      "ok: => c=yes",
      "Run echo child.",
      "",
      "## done",
      "when: c=yes",
      "terminal: done",
      "Child done.",
      "",
    ].join("\n");
    const parentFlow = [
      "---",
      "flow: 1",
      "start: prompt text~\\bstart-stack\\b",
      "---",
      "## facts",
      "p: yes",
      "",
      "## call-child",
      "when: child-sub=?",
      "run: project/child-sub",
      "Call child.",
      "",
      "## finish",
      "when: child-sub=done, p=?",
      "act: cmd \"echo parent-fin\"",
      "ok: => p=yes",
      "Finish.",
      "",
      "## done",
      "when: p=yes",
      "terminal: done",
      "Done.",
      "",
    ].join("\n");

    writeFileSync(join(sb.repo, ".reflex", "two-step.md"), twoStepFlow, "utf8");
    writeFileSync(join(sb.repo, ".reflex", "child-sub.md"), childFlow, "utf8");
    writeFileSync(join(sb.repo, ".reflex", "parent-stack.md"), parentFlow, "utf8");
    expect((await runInProc(["trust", sb.repo, "--yes"], { cwd: sb.repo, env: sb.env() })).status).toBe(0);

    // Flat multi-step flow advancing step1 -> step2
    const ccEnv = sb.env();
    await runClaudeCodeHook("SessionStart", JSON.stringify({ session_id: "s-flat", cwd: sb.repo }), { home: sb.home });
    await runClaudeCodeHook("UserPromptSubmit", JSON.stringify({ session_id: "s-flat", cwd: sb.repo, prompt: "start-two" }), { home: sb.home });
    await runClaudeCodeHook("PreToolUse", JSON.stringify({ session_id: "s-flat", cwd: sb.repo, tool_name: "Bash", tool_input: { command: "echo step1" }, tool_use_id: "c1" }), { home: sb.home });
    await runClaudeCodeHook("PostToolUse", JSON.stringify({ session_id: "s-flat", cwd: sb.repo, tool_name: "Bash", tool_input: { command: "echo step1" }, tool_use_id: "c1", tool_response: "ok" }), { home: sb.home });

    // Stacked parent -> run: project/child-sub
    await runClaudeCodeHook("SessionStart", JSON.stringify({ session_id: "s-stack", cwd: sb.repo }), { home: sb.home });
    await runClaudeCodeHook("UserPromptSubmit", JSON.stringify({ session_id: "s-stack", cwd: sb.repo, prompt: "start-stack" }), { home: sb.home });

    const statusRes = await runInProc(["status", sb.repo, "--json"], { cwd: sb.repo, env: ccEnv });
    expect(statusRes.status).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as {
      sessions: Array<{ session: string; host: string; lines: string[] }>;
    };
    const flatSession = statusJson.sessions.find((s) => s.session === "s-flat");
    expect(flatSession?.lines).toContain("flow project/two-step at step2");
    const stackSession = statusJson.sessions.find((s) => s.session === "s-stack");
    expect(stackSession?.lines).toContain("flow project/child-sub at child-step");
  });

  test("summarizeJournalFlows handles Object.prototype fact names like constructor without falling back to ?", async () => {
    const sb = makeSandbox();
    mkdirSync(join(sb.repo, ".reflex"), { recursive: true });
    const ctorFlow = [
      "---",
      "flow: 1",
      "start: prompt text~\\bctor-go\\b",
      "---",
      "## facts",
      "constructor: yes",
      "b: done",
      "",
      "## step1",
      "when: constructor=?",
      'act: cmd "echo ctor-step1"',
      "ok: => constructor=yes",
      "Run echo ctor-step1.",
      "",
      "## step2",
      "when: constructor=yes, b=?",
      'act: cmd "echo ctor-step2"',
      "ok: => b=done",
      "Run echo ctor-step2.",
      "",
      "## done",
      "when: constructor=yes, b=done",
      "terminal: done",
      "Done.",
      "",
    ].join("\n");
    writeFileSync(join(sb.repo, ".reflex", "ctor-flow.md"), ctorFlow, "utf8");
    expect((await runInProc(["trust", sb.repo, "--yes"], { cwd: sb.repo, env: sb.env() })).status).toBe(0);

    await runClaudeCodeHook("SessionStart", JSON.stringify({ session_id: "s-ctor", cwd: sb.repo }), { home: sb.home });
    await runClaudeCodeHook(
      "UserPromptSubmit",
      JSON.stringify({ session_id: "s-ctor", cwd: sb.repo, prompt: "ctor-go" }),
      { home: sb.home },
    );

    const beforeStatus = await runInProc(["status", sb.repo, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(beforeStatus.status).toBe(0);
    const beforeJson = JSON.parse(beforeStatus.stdout) as {
      sessions: Array<{ session: string; lines: string[] }>;
    };
    const beforeSession = beforeJson.sessions.find((s) => s.session === "s-ctor");
    expect(beforeSession?.lines).toContain("flow project/ctor-flow at step1");

    await runClaudeCodeHook(
      "PreToolUse",
      JSON.stringify({ session_id: "s-ctor", cwd: sb.repo, tool_name: "Bash", tool_input: { command: "echo ctor-step1" }, tool_use_id: "c1" }),
      { home: sb.home },
    );
    await runClaudeCodeHook(
      "PostToolUse",
      JSON.stringify({ session_id: "s-ctor", cwd: sb.repo, tool_name: "Bash", tool_input: { command: "echo ctor-step1" }, tool_use_id: "c1", tool_response: "ok" }),
      { home: sb.home },
    );

    const afterStatus = await runInProc(["status", sb.repo, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(afterStatus.status).toBe(0);
    const afterJson = JSON.parse(afterStatus.stdout) as {
      sessions: Array<{ session: string; lines: string[] }>;
    };
    const afterSession = afterJson.sessions.find((s) => s.session === "s-ctor");
    expect(afterSession?.lines).toContain("flow project/ctor-flow at step2");
  });

  test("reflex init refuses destination symlinks in runtime, extensions, and plugin targets before mutating", async () => {
    if (skipWithoutBuild()) return;
    const dist = distDir();
    const chunks = readdirSync(dist).filter((f) => /^chunk-.*\.js$/.test(f));
    expect(chunks.length).toBeGreaterThan(0);

    // 1. Symlinked runtime/reflex-cc.js, runtime/hosts.json, runtime/package.json, runtime/chunk-*.js, and runtime/ dir
    for (const targetName of ["reflex-cc.js", "hosts.json", "package.json", chunks[0]!]) {
      const sb = makeSandbox();
      const runtimeDir = join(sb.home, "runtime");
      mkdirSync(runtimeDir, { recursive: true });
      const outside = join(sb.out, `outside-${targetName}`);
      const sentinel = `// KEEP ${targetName}\n`;
      writeFileSync(outside, sentinel, "utf8");
      symlinkSync(outside, join(runtimeDir, targetName));

      for (const flags of [["--dry-run"], ["--yes"]]) {
        const res = await runInProc(["init", "--host", "claude-code", ...flags, "--json"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        expect(res.status).toBe(1);
        expect(JSON.parse(res.stdout).errors[0].code).toBe("SYMLINK_REFUSED");
        expect(lstatSync(join(runtimeDir, targetName)).isSymbolicLink()).toBe(true);
        expect(readFileSync(outside, "utf8")).toBe(sentinel);
        expect(existsSync(join(sb.osHome, ".claude", "settings.json"))).toBe(false);
      }
    }

    {
      const sb = makeSandbox();
      const outsideDir = join(sb.out, "outside-runtime-dir");
      mkdirSync(outsideDir, { recursive: true });
      symlinkSync(outsideDir, join(sb.home, "runtime"));
      const res = await runInProc(["init", "--host", "codex", "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
      expect(res.status).toBe(1);
      expect(JSON.parse(res.stdout).errors[0].code).toBe("SYMLINK_REFUSED");
      expect(readdirSync(outsideDir)).toEqual([]);
      expect(existsSync(join(sb.osHome, ".codex", "hooks.json"))).toBe(false);
    }

    // 2. Symlinked Pi & OMP extensions/ files and extensions/ dir (install, --dry-run, --uninstall)
    for (const host of ["pi", "omp"] as const) {
      for (const fileName of ["reflex.js", "reflex-hosts.json"]) {
        const sb = makeSandbox();
        const extDir = join(sb.osHome, host === "pi" ? ".pi" : ".omp", "agent", "extensions");
        mkdirSync(extDir, { recursive: true });
        const outside = join(sb.out, `outside-${host}-${fileName}`);
        const sentinel = `// KEEP ${host} ${fileName}\n`;
        writeFileSync(outside, sentinel, "utf8");
        symlinkSync(outside, join(extDir, fileName));

        for (const extra of [["--dry-run"], ["--yes"], ["--uninstall", "--yes"], ["--uninstall", "--dry-run"]]) {
          const res = await runInProc(["init", "--host", host, ...extra, "--json"], { cwd: sb.repo, env: sb.env() });
          expect(res.status).toBe(1);
          expect(JSON.parse(res.stdout).errors[0].code).toBe("SYMLINK_REFUSED");
          expect(lstatSync(join(extDir, fileName)).isSymbolicLink()).toBe(true);
          expect(readFileSync(outside, "utf8")).toBe(sentinel);
        }
      }

      const sbDir = makeSandbox();
      const agentDir = join(sbDir.osHome, host === "pi" ? ".pi" : ".omp", "agent");
      mkdirSync(agentDir, { recursive: true });
      const outsideExtDir = join(sbDir.out, `outside-${host}-extdir`);
      mkdirSync(outsideExtDir, { recursive: true });
      writeFileSync(join(outsideExtDir, "reflex.js"), "// KEEP EXISTING\n", "utf8");
      symlinkSync(outsideExtDir, join(agentDir, "extensions"));

      for (const extra of [["--dry-run"], ["--yes"], ["--uninstall", "--yes"]]) {
        const res = await runInProc(["init", "--host", host, ...extra, "--json"], {
          cwd: sbDir.repo,
          env: sbDir.env(),
        });
        expect(res.status).toBe(1);
        expect(JSON.parse(res.stdout).errors[0].code).toBe("SYMLINK_REFUSED");
        expect(readFileSync(join(outsideExtDir, "reflex.js"), "utf8")).toBe("// KEEP EXISTING\n");
      }
    }

    // 3. Symlinked .codex-plugin/plugin.json and .codex-plugin directory via reflex init --host codex --plugin
    {
      const sb = makeSandbox();
      mkdirSync(join(sb.repo, ".codex-plugin"), { recursive: true });
      const outside = join(sb.out, "outside-plugin.json");
      writeFileSync(outside, '{"keep":"plugin"}\n', "utf8");
      symlinkSync(outside, join(sb.repo, ".codex-plugin", "plugin.json"));

      const res = await runInProc(["init", "--host", "codex", "--plugin", "--dir", sb.repo, "--yes", "--json"], {
        cwd: sb.repo,
        env: sb.env(),
      });
      expect(res.status).toBe(1);
      expect(JSON.parse(res.stdout).errors[0].code).toBe("SYMLINK_REFUSED");
      expect(readFileSync(outside, "utf8")).toBe('{"keep":"plugin"}\n');
      expect(existsSync(join(sb.repo, "hooks.json"))).toBe(false);
    }
  });
});
