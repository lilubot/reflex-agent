import { afterAll, afterEach, describe, expect, test } from "bun:test";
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
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { HOST_ORDER, HOST_REGISTRY } from "../../src/hosts/registry.ts";
import { KNOWN_HOSTS, type KnownHostName } from "../../src/types.ts";
import { skipWithoutBuild } from "../built-artifact.ts";
import { createTempSandbox, writeSharedFixture, type TempSandbox } from "../hosts/shared-fixture.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const DIST_DIR = join(REPO_ROOT, "dist");
const CLI_PATH = join(DIST_DIR, "reflex-cli.js");
const HOOK_CLI_PATH = join(DIST_DIR, "reflex-hook.js");
const sentinelOsHome = mkdtempSync(join(tmpdir(), "reflex-init-sentinel-"));

function snapshotTarget(p: string): { exists: boolean; mtimeMs?: number; size?: number; entries?: string[] } {
  if (!existsSync(p)) return { exists: false };
  const st = statSync(p);
  return st.isDirectory()
    ? { exists: true, entries: readdirSync(p).sort() }
    : { exists: true, mtimeMs: st.mtimeMs, size: st.size };
}

const SENTINEL_HOME_TARGETS = [
  join(sentinelOsHome, ".gemini", "config", "plugins", "reflex"),
  join(sentinelOsHome, ".hermes", "plugins", "reflex"),
  join(sentinelOsHome, ".openclaw"),
  join(sentinelOsHome, ".claude", "settings.json"),
  join(sentinelOsHome, ".codex", "hooks.json"),
  join(sentinelOsHome, ".pi", "agent", "extensions", "reflex.js"),
  join(sentinelOsHome, ".omp", "agent", "extensions", "reflex.js"),
  join(sentinelOsHome, ".reflex"),
];
const initialSentinelSnapshots = SENTINEL_HOME_TARGETS.map((p) => [p, snapshotTarget(p)] as const);

const sandboxes: TempSandbox[] = [];

function makeSandbox(prefix = "reflex-init-hosts-"): TempSandbox {
  const sb = createTempSandbox(prefix);
  sandboxes.push(sb);
  return sb;
}

afterEach(() => {
  while (sandboxes.length > 0) {
    sandboxes.pop()!.cleanup();
  }
});

afterAll(() => {
  try {
    for (const [target, before] of initialSentinelSnapshots) {
      expect([target, snapshotTarget(target)]).toEqual([target, before]);
    }
  } finally {
    rmSync(sentinelOsHome, { recursive: true, force: true });
  }
});

function runCli(
  argv: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; cliPath?: string },
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("node", [opts.cliPath ?? CLI_PATH, ...argv], {
    cwd: opts.cwd,
    env: opts.env,
    encoding: "utf8",
    timeout: 20_000,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function runHookCli(
  argv: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; input?: string },
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("node", [HOOK_CLI_PATH, ...argv], {
    cwd: opts.cwd,
    env: opts.env,
    input: opts.input,
    encoding: "utf8",
    timeout: 20_000,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function createHostDir(sb: TempSandbox, host: KnownHostName, local = false): string {
  if (local) {
    switch (host) {
      case "claude-code": {
        const d = join(sb.repo, ".claude");
        mkdirSync(d, { recursive: true });
        return d;
      }
      case "codex": {
        const d = join(sb.repo, ".codex");
        mkdirSync(d, { recursive: true });
        return d;
      }
      case "antigravity": {
        const d = join(sb.repo, ".agents");
        mkdirSync(d, { recursive: true });
        return d;
      }
      case "hermes": {
        const d = join(sb.repo, ".hermes");
        mkdirSync(d, { recursive: true });
        return d;
      }
      default:
        throw new Error(`Host ${host} does not support --local`);
    }
  }
  const map: Record<KnownHostName, string> = {
    "claude-code": sb.claudeDir,
    codex: sb.codexDir,
    pi: sb.piDir,
    omp: sb.ompDir,
    antigravity: sb.antigravityDir,
    hermes: sb.hermesDir,
    openclaw: sb.openclawDir,
  };
  mkdirSync(map[host], { recursive: true });
  return map[host];
}

function expectedGlobalInstallFiles(sb: TempSandbox, host: KnownHostName): string[] {
  switch (host) {
    case "claude-code":
      return [join(sb.claudeDir, "settings.json"), join(sb.home, "runtime", "reflex-cc.js")];
    case "codex":
      return [join(sb.codexDir, "hooks.json"), join(sb.home, "runtime", "reflex-hook.js")];
    case "pi":
      return [join(sb.piDir, "extensions", "reflex.js"), join(sb.piDir, "extensions", "reflex-hosts.json")];
    case "omp":
      return [join(sb.ompDir, "extensions", "reflex.js"), join(sb.ompDir, "extensions", "reflex-hosts.json")];
    case "antigravity":
      return [
        join(sb.antigravityDir, "plugins", "reflex", "plugin.json"),
        join(sb.antigravityDir, "plugins", "reflex", "hooks.json"),
        join(sb.home, "runtime", "reflex-hook.js"),
      ];
    case "hermes":
      return [
        join(sb.hermesDir, "plugins", "reflex", "plugin.yaml"),
        join(sb.hermesDir, "plugins", "reflex", "__init__.py"),
        join(sb.home, "runtime", "reflex-hook.js"),
      ];
    case "openclaw":
      return [
        join(sb.openclawDir, "extensions", "reflex", "openclaw.plugin.json"),
        join(sb.openclawDir, "extensions", "reflex", "package.json"),
        join(sb.openclawDir, "extensions", "reflex", "reflex-openclaw.js"),
        join(sb.openclawDir, "extensions", "reflex", "hosts.json"),
      ];
  }
}

function findCommand(
  candidates: readonly string[],
  args: readonly string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv },
): string | undefined {
  for (const cmd of candidates) {
    const res = spawnSync(cmd, args, {
      cwd: opts?.cwd,
      env: opts?.env,
      encoding: "utf8",
      timeout: 5_000,
    });
    if (res.status === 0) return cmd;
  }
  return undefined;
}

describe.skipIf(skipWithoutBuild())("built dist/reflex-cli.js init across all 7 KNOWN_HOSTS", () => {
  test.each(KNOWN_HOSTS)("%s: global --dry-run, --yes, idempotent repeat, and --uninstall", (host) => {
    const sb = makeSandbox(`reflex-cli-${host}-`);
    createHostDir(sb, host, false);

    // Dry run must not write any artifacts
    const dry = runCli(["init", "--host", host, "--dry-run", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(dry.status).toBe(0);
    const dryJson = JSON.parse(dry.stdout) as {
      ok: boolean;
      dryRun: boolean;
      changed: boolean;
      hosts: Array<{ host: string; changed: boolean; dryRun: boolean }>;
    };
    expect(dryJson.ok).toBe(true);
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.changed).toBe(true);
    expect(dryJson.hosts[0]?.host).toBe(host);
    for (const f of expectedGlobalInstallFiles(sb, host)) {
      expect(existsSync(f)).toBe(false);
    }

    // Real install
    const inst = runCli(["init", "--host", host, "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(inst.status).toBe(0);
    const instJson = JSON.parse(inst.stdout) as { ok: boolean; changed: boolean; dryRun: boolean };
    expect(instJson.ok).toBe(true);
    expect(instJson.changed).toBe(true);
    expect(instJson.dryRun).toBe(false);
    for (const f of expectedGlobalInstallFiles(sb, host)) {
      expect(existsSync(f)).toBe(true);
    }

    // Idempotent repeat install
    const repeat = runCli(["init", "--host", host, "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(repeat.status).toBe(0);
    expect(JSON.parse(repeat.stdout)).toMatchObject({ ok: true, changed: false, dryRun: false });

    // Uninstall dry run
    const unDry = runCli(["init", "--host", host, "--uninstall", "--dry-run", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(unDry.status).toBe(0);
    expect(JSON.parse(unDry.stdout)).toMatchObject({ ok: true, mode: "uninstall", changed: true, dryRun: true });
    expect(existsSync(expectedGlobalInstallFiles(sb, host)[0]!)).toBe(true);

    // Uninstall real + idempotent repeat uninstall
    const un = runCli(["init", "--host", host, "--uninstall", "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(un.status).toBe(0);
    expect(JSON.parse(un.stdout)).toMatchObject({ ok: true, mode: "uninstall", changed: true, dryRun: false });
    const primaryTarget = expectedGlobalInstallFiles(sb, host)[0]!;
    if (host === "claude-code" || host === "codex") {
      expect(existsSync(primaryTarget)).toBe(true);
      expect(readFileSync(primaryTarget, "utf8")).not.toContain("reflex");
    } else {
      expect(existsSync(primaryTarget)).toBe(false);
    }

    const unRepeat = runCli(["init", "--host", host, "--uninstall", "--yes", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(unRepeat.status).toBe(0);
    expect(JSON.parse(unRepeat.stdout)).toMatchObject({ ok: true, mode: "uninstall", changed: false, dryRun: false });
  });

  test("auto detection detects all 7 hosts when present and preserves unrelated files on uninstall", () => {
    const sb = makeSandbox("reflex-cli-auto-all-");
    for (const host of HOST_ORDER) {
      createHostDir(sb, host, false);
    }
    writeFileSync(join(sb.claudeDir, "settings.json"), '{"theme":"dark"}\n', "utf8");
    writeFileSync(join(sb.codexDir, "hooks.json"), '{"other":{"Stop":[]}}\n', "utf8");
    writeFileSync(join(sb.antigravityDir, "keep-config.txt"), "ok", "utf8");

    const autoInst = runCli(["init", "--host", "auto", "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(autoInst.status).toBe(0);
    const instJson = JSON.parse(autoInst.stdout) as { ok: boolean; detected: string[]; changed: boolean };
    expect(instJson.ok).toBe(true);
    expect(instJson.changed).toBe(true);
    expect(new Set(instJson.detected)).toEqual(new Set(KNOWN_HOSTS));

    const autoUn = runCli(["init", "--host", "auto", "--uninstall", "--yes", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(autoUn.status).toBe(0);
    expect(JSON.parse(autoUn.stdout)).toMatchObject({ ok: true, mode: "uninstall", changed: true });
    expect(JSON.parse(readFileSync(join(sb.claudeDir, "settings.json"), "utf8"))).toEqual({ theme: "dark" });
    expect(JSON.parse(readFileSync(join(sb.codexDir, "hooks.json"), "utf8"))).toEqual({
      hooks: {},
      other: { Stop: [] },
    });
  });

  test("openclaw detection and init honor OPENCLAW_STATE_DIR directly and OPENCLAW_HOME as parent home", () => {
    const sb = makeSandbox("reflex-cli-openclaw-env-");

    // 1. OPENCLAW_STATE_DIR overrides OPENCLAW_HOME directly
    const stateDir = join(sb.root, "oc-state-direct");
    const ocParent = join(sb.root, "oc-parent-home");
    mkdirSync(stateDir, { recursive: true });
    const stateEnv = sb.env({ OPENCLAW_STATE_DIR: stateDir, OPENCLAW_HOME: ocParent });
    expect(HOST_REGISTRY.openclaw.detect(stateEnv, sb.repo, false)).toEqual({
      dir: resolve(stateDir),
      detected: true,
    });
    const stateInst = runCli(["init", "--host", "openclaw", "--yes", "--json"], {
      cwd: sb.repo,
      env: stateEnv,
    });
    expect(stateInst.status).toBe(0);
    expect(existsSync(join(stateDir, "extensions", "reflex", "openclaw.plugin.json"))).toBe(true);
    expect(existsSync(join(ocParent, ".openclaw"))).toBe(false);

    // 2. OPENCLAW_HOME without OPENCLAW_STATE_DIR resolves to <OPENCLAW_HOME>/.openclaw
    const ocHomeState = join(ocParent, ".openclaw");
    mkdirSync(ocHomeState, { recursive: true });
    const homeEnv = sb.env({ OPENCLAW_STATE_DIR: undefined, OPENCLAW_HOME: ocParent });
    expect(HOST_REGISTRY.openclaw.detect(homeEnv, sb.repo, false)).toEqual({
      dir: resolve(ocHomeState),
      detected: true,
    });
    const homeInst = runCli(["init", "--host", "openclaw", "--yes", "--json"], {
      cwd: sb.repo,
      env: homeEnv,
    });
    expect(homeInst.status).toBe(0);
    expect(existsSync(join(ocHomeState, "extensions", "reflex", "openclaw.plugin.json"))).toBe(true);
  });

  test.each(["claude-code", "codex", "antigravity", "hermes"] as const)(
    "%s: --local --dir <repo> install, idempotency, and uninstall",
    (host) => {
      const sb = makeSandbox(`reflex-cli-local-${host}-`);
      createHostDir(sb, host, true);

      const inst = runCli(["init", "--local", "--host", host, "--dir", sb.repo, "--yes", "--json"], {
        cwd: sb.repo,
        env: sb.env(),
      });
      expect(inst.status).toBe(0);
      expect(JSON.parse(inst.stdout)).toMatchObject({ ok: true, changed: true });

      const repeat = runCli(["init", "--local", "--host", host, "--dir", sb.repo, "--yes", "--json"], {
        cwd: sb.repo,
        env: sb.env(),
      });
      expect(repeat.status).toBe(0);
      expect(JSON.parse(repeat.stdout)).toMatchObject({ ok: true, changed: false });

      const un = runCli(["init", "--local", "--host", host, "--dir", sb.repo, "--uninstall", "--yes", "--json"], {
        cwd: sb.repo,
        env: sb.env(),
      });
      expect(un.status).toBe(0);
      expect(JSON.parse(un.stdout)).toMatchObject({ ok: true, mode: "uninstall", changed: true });
    },
  );
});

describe.skipIf(skipWithoutBuild())("standalone --plugin --dir <out> generation & host-native validation", () => {
  test("codex --plugin --dir <out> creates .codex-plugin/plugin.json and hooks.json", () => {
    const sb = makeSandbox("reflex-plugin-codex-");
    const res = runCli(["init", "--host", "codex", "--plugin", "--dir", sb.out, "--yes", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(res.status).toBe(0);
    expect(existsSync(join(sb.out, ".codex-plugin", "plugin.json"))).toBe(true);
    expect(existsSync(join(sb.out, "hooks.json"))).toBe(true);
    const pluginJson = JSON.parse(readFileSync(join(sb.out, ".codex-plugin", "plugin.json"), "utf8")) as {
      name: string;
    };
    expect(pluginJson.name).toBe("reflex");
  });

  test("antigravity --plugin --dir <out> passes strict antigravity plugin validate (when CLI present)", () => {
    const sb = makeSandbox("reflex-plugin-ag-");
    const res = runCli(["init", "--host", "antigravity", "--plugin", "--dir", sb.out, "--yes", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(res.status).toBe(0);
    expect(existsSync(join(sb.out, "plugin.json"))).toBe(true);
    expect(existsSync(join(sb.out, "hooks.json"))).toBe(true);
    expect(existsSync(join(sb.out, "skills", "reflex", "SKILL.md"))).toBe(true);

    const hooks = JSON.parse(readFileSync(join(sb.out, "hooks.json"), "utf8")) as { reflex?: Record<string, unknown> };
    expect(hooks.reflex).toBeDefined();

    const agCli = findCommand(["antigravity"], ["--version"], { cwd: sb.repo, env: sb.env() });
    if (agCli) {
      const val = spawnSync(agCli, ["plugin", "validate", "--strict", "--json", sb.out], {
        cwd: sb.repo,
        env: sb.env(),
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(val.status).toBe(0);
      const report = JSON.parse(val.stdout) as { ok?: boolean; valid?: boolean; errors?: unknown[]; warnings?: unknown[] };
      expect(report.errors ?? []).toEqual([]);
      expect(report.warnings ?? []).toEqual([]);
    }
  });

  test("hermes --plugin --dir <out> creates plugin.yaml + __init__.py and round-trips via python3 (when present)", () => {
    const sb = makeSandbox("reflex-plugin-hm-");
    writeSharedFixture(sb.home);

    const res = runCli(["init", "--host", "hermes", "--plugin", "--dir", sb.out, "--yes", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(res.status).toBe(0);
    expect(existsSync(join(sb.out, "plugin.yaml"))).toBe(true);
    expect(existsSync(join(sb.out, "__init__.py"))).toBe(true);
    const yaml = readFileSync(join(sb.out, "plugin.yaml"), "utf8");
    expect(yaml).toContain("manifest_version: 2");
    expect(yaml).toContain("pre_tool_call");

    const py = findCommand(["python3", "python"], ["--version"], { cwd: sb.repo, env: sb.env() });
    if (py) {
      const pyScript = [
        "import importlib.util, json, os, sys",
        "plugin_dir, repo = sys.argv[1], sys.argv[2]",
        "spec = importlib.util.spec_from_file_location('reflex_hermes_plugin', os.path.join(plugin_dir, '__init__.py'))",
        "mod = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(mod)",
        "hooks = {}",
        "class Ctx:",
        "  def register_hook(self, name, fn): hooks[name] = fn",
        "mod.register(Ctx())",
        "blk = hooks['pre_tool_call'](session_id='py-e2e', cwd=repo, tool_name='terminal', args={'command': 'npm install bad'})",
        "inj = hooks['pre_llm_call'](session_id='py-e2e', cwd=repo, user_message='deploy now')",
        "print(json.dumps({'hooks': sorted(hooks.keys()), 'blk': blk, 'inj': inj}))",
      ].join("\n");
      const runPy = spawnSync(py, ["-c", pyScript, sb.out, sb.repo], {
        cwd: sb.repo,
        env: sb.env({ REFLEX_HOOK_SCRIPT: join(sb.home, "runtime", "reflex-hook.js") }),
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(runPy.status).toBe(0);
      const parsed = JSON.parse(runPy.stdout) as {
        hooks: string[];
        blk: { action: string; message: string };
        inj: { context: string };
      };
      expect(parsed.hooks).toEqual([
        "on_session_end",
        "on_session_start",
        "post_llm_call",
        "post_tool_call",
        "pre_llm_call",
        "pre_tool_call",
      ]);
      expect(parsed.blk.action).toBe("block");
      expect(parsed.blk.message).toContain("Use pnpm instead of npm or npx.");
      expect(parsed.inj.context).toContain("Check release checklist before deploying.");
    }
  });

  test("openclaw --plugin --dir <out> creates self-contained ESM bundle that loads and executes in Node", () => {
    const sb = makeSandbox("reflex-plugin-oc-");
    writeSharedFixture(sb.home);

    const res = runCli(["init", "--host", "openclaw", "--plugin", "--dir", sb.out, "--yes", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(res.status).toBe(0);
    expect(existsSync(join(sb.out, "openclaw.plugin.json"))).toBe(true);
    expect(existsSync(join(sb.out, "package.json"))).toBe(true);
    expect(existsSync(join(sb.out, "reflex-openclaw.js"))).toBe(true);
    expect(existsSync(join(sb.out, "hosts.json"))).toBe(true);

    const entryUrl = pathToFileURL(join(sb.out, "reflex-openclaw.js")).href;
    const nodeScript = [
      `import plugin from ${JSON.stringify(entryUrl)};`,
      "const handlers = new Map();",
      "const api = { pluginConfig: { home: process.env.REFLEX_HOME }, on(ev, fn) { handlers.set(ev, fn); } };",
      "plugin.register(api);",
      "const ctx = { sessionKey: 'oc-node-e2e', workspaceDir: process.cwd(), agentId: 'main' };",
      "const blk = await handlers.get('before_tool_call')({ toolName: 'exec', params: { command: 'npm install x' }, toolCallId: '1' }, ctx);",
      "const inj = await handlers.get('before_prompt_build')({ prompt: 'deploy prod' }, ctx);",
      "console.log(JSON.stringify({ id: plugin.id, events: [...handlers.keys()], blk, inj }));",
    ].join("\n");

    const runNode = spawnSync("node", ["--input-type=module", "-e", nodeScript], {
      cwd: sb.repo,
      env: sb.env(),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(runNode.status).toBe(0);
    const out = JSON.parse(runNode.stdout) as {
      id: string;
      events: string[];
      blk: { block: boolean; blockReason: string };
      inj: { prependContext: string };
    };
    expect(out.id).toBe("reflex");
    expect(out.events).toEqual([
      "session_start",
      "before_prompt_build",
      "before_tool_call",
      "after_tool_call",
      "agent_end",
      "session_end",
    ]);
    expect(out.blk.block).toBe(true);
    expect(out.blk.blockReason).toContain("Use pnpm instead of npm or npx.");
    expect(out.inj.prependContext).toContain("Check release checklist before deploying.");
  });
});

describe.skipIf(skipWithoutBuild())("init failure matrix, pause/resume/status, and dist/reflex-hook.js CLI", () => {
  test("missing harness (--host auto empty) exits 0 with detected: [] and zero writes", () => {
    const sb = makeSandbox("reflex-empty-auto-");
    const res = runCli(["init", "--host", "auto", "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({
      ok: true,
      mode: "install",
      host: "auto",
      dryRun: false,
      detected: [],
      hosts: [],
      changed: false,
    });
    expect(readdirSync(sb.home)).toEqual([]);
    expect(readdirSync(sb.osHome)).toEqual([]);
  });

  test("missing dist bundle fails with MISSING_DIST_BUNDLE (exit 1) before mutating host files", () => {
    const sb = makeSandbox("reflex-missing-bundle-");
    const fakeDist = join(sb.out, "partial-dist");
    mkdirSync(fakeDist, { recursive: true });
    copyFileSync(join(DIST_DIR, "reflex-cli.js"), join(fakeDist, "reflex-cli.js"));
    copyFileSync(join(DIST_DIR, "hosts.json"), join(fakeDist, "hosts.json"));
    for (const f of readdirSync(DIST_DIR)) {
      if (/^chunk-.*\.js$/.test(f)) copyFileSync(join(DIST_DIR, f), join(fakeDist, f));
    }
    writeFileSync(join(fakeDist, "package.json"), '{"type":"module"}\n', "utf8");

    for (const host of KNOWN_HOSTS) {
      createHostDir(sb, host, false);
      const res = runCli(["init", "--host", host, "--yes", "--json"], {
        cwd: sb.repo,
        env: sb.env(),
        cliPath: join(fakeDist, "reflex-cli.js"),
      });
      expect(res.status).toBe(1);
      expect(JSON.parse(res.stdout).errors[0].code).toBe("MISSING_DIST_BUNDLE");
    }
    expect(existsSync(join(sb.claudeDir, "settings.json"))).toBe(false);
    expect(existsSync(join(sb.codexDir, "hooks.json"))).toBe(false);
    expect(existsSync(join(sb.antigravityDir, "plugins"))).toBe(false);
    expect(existsSync(join(sb.hermesDir, "plugins"))).toBe(false);
    expect(existsSync(join(sb.openclawDir, "extensions"))).toBe(false);
  });

  test("invalid flag combinations exit 2 with structured errors", () => {
    const sb = makeSandbox("reflex-invalid-flags-");

    const excl = runCli(["init", "--plugin", "--uninstall", "--host", "codex", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(excl.status).toBe(2);
    expect(JSON.parse(excl.stdout).errors[0].code).toBe("MUTUALLY_EXCLUSIVE_FLAGS");

    for (const h of ["pi", "omp", "openclaw"] as const) {
      const badLocal = runCli(["init", "--local", "--host", h, "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
      expect(badLocal.status).toBe(2);
      expect(JSON.parse(badLocal.stdout).errors[0].code).toBe("UNSUPPORTED_OPTION");
    }

    for (const h of ["claude-code", "pi", "omp"] as const) {
      const badPlugin = runCli(["init", "--plugin", "--host", h, "--dir", sb.out, "--yes", "--json"], {
        cwd: sb.repo,
        env: sb.env(),
      });
      expect(badPlugin.status).toBe(2);
      expect(JSON.parse(badPlugin.stdout).errors[0].code).toBe("UNSUPPORTED_OPTION");
    }
  });

  test("malformed existing configs fail closed without backup or mutation", () => {
    const sb = makeSandbox("reflex-malformed-configs-");
    for (const host of ["claude-code", "codex", "antigravity", "openclaw"] as const) {
      createHostDir(sb, host, false);
    }
    writeFileSync(join(sb.claudeDir, "settings.json"), "{bad", "utf8");
    writeFileSync(join(sb.codexDir, "hooks.json"), "{bad", "utf8");
    mkdirSync(join(sb.antigravityDir, "plugins", "reflex"), { recursive: true });
    writeFileSync(join(sb.antigravityDir, "plugins", "reflex", "hooks.json"), "{bad", "utf8");
    mkdirSync(join(sb.openclawDir, "extensions", "reflex"), { recursive: true });
    writeFileSync(join(sb.openclawDir, "extensions", "reflex", "openclaw.plugin.json"), "{bad", "utf8");

    for (const host of ["claude-code", "codex", "antigravity", "openclaw"] as const) {
      const res = runCli(["init", "--host", host, "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
      expect(res.status).toBe(1);
    }

    expect(readFileSync(join(sb.claudeDir, "settings.json"), "utf8")).toBe("{bad");
    expect(readFileSync(join(sb.codexDir, "hooks.json"), "utf8")).toBe("{bad");
    expect(readFileSync(join(sb.antigravityDir, "plugins", "reflex", "hooks.json"), "utf8")).toBe("{bad");
    expect(readFileSync(join(sb.openclawDir, "extensions", "reflex", "openclaw.plugin.json"), "utf8")).toBe("{bad");
    expect(readdirSync(sb.claudeDir).filter((f) => f.includes(".bak"))).toEqual([]);
    expect(readdirSync(sb.codexDir).filter((f) => f.includes(".bak"))).toEqual([]);
    expect(readdirSync(join(sb.antigravityDir, "plugins", "reflex")).filter((f) => f.includes(".bak"))).toEqual([]);
    expect(readdirSync(join(sb.openclawDir, "extensions", "reflex")).filter((f) => f.includes(".bak"))).toEqual([]);
  });

  test("symlink refusal (SYMLINK_REFUSED) protects antigravity, hermes, and openclaw targets", () => {
    const sb = makeSandbox("reflex-symlink-hosts-");
    const outside = join(sb.out, "outside.txt");
    writeFileSync(outside, "KEEP_ME", "utf8");

    // Antigravity symlinked hooks.json
    mkdirSync(join(sb.antigravityDir, "plugins", "reflex"), { recursive: true });
    symlinkSync(outside, join(sb.antigravityDir, "plugins", "reflex", "hooks.json"));
    const agRes = runCli(["init", "--host", "antigravity", "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(agRes.status).toBe(1);
    expect(JSON.parse(agRes.stdout).errors[0].code).toBe("SYMLINK_REFUSED");
    expect(lstatSync(join(sb.antigravityDir, "plugins", "reflex", "hooks.json")).isSymbolicLink()).toBe(true);

    // Hermes symlinked __init__.py
    mkdirSync(join(sb.hermesDir, "plugins", "reflex"), { recursive: true });
    symlinkSync(outside, join(sb.hermesDir, "plugins", "reflex", "__init__.py"));
    const hmRes = runCli(["init", "--host", "hermes", "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(hmRes.status).toBe(1);
    expect(JSON.parse(hmRes.stdout).errors[0].code).toBe("SYMLINK_REFUSED");
    expect(lstatSync(join(sb.hermesDir, "plugins", "reflex", "__init__.py")).isSymbolicLink()).toBe(true);

    // OpenClaw symlinked openclaw.plugin.json
    mkdirSync(join(sb.openclawDir, "extensions", "reflex"), { recursive: true });
    symlinkSync(outside, join(sb.openclawDir, "extensions", "reflex", "openclaw.plugin.json"));
    const ocRes = runCli(["init", "--host", "openclaw", "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(ocRes.status).toBe(1);
    expect(JSON.parse(ocRes.stdout).errors[0].code).toBe("SYMLINK_REFUSED");
    expect(lstatSync(join(sb.openclawDir, "extensions", "reflex", "openclaw.plugin.json")).isSymbolicLink()).toBe(true);

    expect(readFileSync(outside, "utf8")).toBe("KEEP_ME");
  });

  test("pause, resume, and status --json operate across all 5 hook/plugin hosts", () => {
    const sb = makeSandbox("reflex-pause-status-");
    const hookHosts = Object.values(HOST_REGISTRY).filter((d) => d.hasGlobalPause).map((d) => d.id);
    expect(hookHosts).toEqual(["claude-code", "codex", "antigravity", "hermes", "openclaw"]);

    for (const h of hookHosts) {
      const pause = runCli(["pause", "--host", h, "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
      expect(pause.status).toBe(0);
      expect(JSON.parse(pause.stdout)).toMatchObject({ ok: true, action: "pause", hosts: [h] });

      const st = runCli(["status", sb.repo, "--json"], { cwd: sb.repo, env: sb.env() });
      expect(st.status).toBe(0);
      const stJson = JSON.parse(st.stdout) as {
        paused: Record<string, boolean>;
        capabilities: Record<string, unknown>;
      };
      expect(Object.keys(stJson.capabilities).sort()).toEqual([...KNOWN_HOSTS].sort());
      if (h === "claude-code") expect(stJson.paused.claudeCode).toBe(true);
      else expect(stJson.paused[h]).toBe(true);

      const resume = runCli(["resume", "--host", h, "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
      expect(resume.status).toBe(0);
      expect(JSON.parse(resume.stdout)).toMatchObject({ ok: true, action: "resume", hosts: [h] });
    }
  });

  test("dist/reflex-hook.js --host <codex|antigravity|hermes> handles status, trust, pause, resume, hook, and invalid --host", () => {
    const sb = makeSandbox("reflex-hook-cli-");
    mkdirSync(join(sb.repo, ".reflex"), { recursive: true });
    writeFileSync(
      join(sb.repo, ".reflex", "block-npm.md"),
      "---\non: tool\nmatch: cmd \"npm\"\ndo: block\n---\nBlocked by project.\n",
      "utf8",
    );

    const badHost = runHookCli(["--host", "unknown-host", "status"], { cwd: sb.repo, env: sb.env() });
    expect(badHost.status).toBe(2);

    const missingVal = runHookCli(["--host"], { cwd: sb.repo, env: sb.env() });
    expect(missingVal.status).toBe(2);

    expect(runHookCli(["--host", "hermes", "hooks-json"], { cwd: sb.repo, env: sb.env() }).status).toBe(2);
    expect(runHookCli(["--host", "hermes", "plugin-json"], { cwd: sb.repo, env: sb.env() }).status).toBe(2);
    expect(runHookCli(["--host", "antigravity", "plugin-json"], { cwd: sb.repo, env: sb.env() }).status).toBe(0);
    expect(runHookCli(["--host", "codex", "hooks-json"], { cwd: sb.repo, env: sb.env() }).status).toBe(0);

    for (const host of ["codex", "antigravity", "hermes"] as const) {
      const stBefore = runHookCli(["--host", host, "status", sb.repo], { cwd: sb.repo, env: sb.env() });
      expect(stBefore.status).toBe(0);
      expect(stBefore.stdout).toContain("1 untrusted");
    }

    const tr = runHookCli(["--host", "antigravity", "trust", sb.repo], { cwd: sb.repo, env: sb.env() });
    expect(tr.status).toBe(0);
    expect(tr.stdout).toContain("trusted 1 file(s)");

    // Hook execution per host
    const cxBlk = runHookCli(["--host", "codex", "hook", "PreToolUse"], {
      cwd: sb.repo,
      env: sb.env(),
      input: JSON.stringify({
        session_id: "cli-cx",
        cwd: sb.repo,
        tool_name: "Bash",
        tool_input: { command: "npm install x" },
      }),
    });
    expect(cxBlk.status).toBe(2);
    expect(cxBlk.stderr).toContain("Blocked by project.");

    const agBlk = runHookCli(["--host", "antigravity", "hook", "PreToolUse"], {
      cwd: sb.repo,
      env: sb.env(),
      input: JSON.stringify({
        conversationId: "cli-ag",
        workspacePaths: [sb.repo],
        toolCall: { name: "run_command", args: { CommandLine: "npm install x" } },
      }),
    });
    expect(agBlk.status).toBe(0);
    expect(JSON.parse(agBlk.stdout)).toMatchObject({ decision: "deny" });

    const hmBlk = runHookCli(["--host", "hermes", "hook", "pre_tool_call"], {
      cwd: sb.repo,
      env: sb.env(),
      input: JSON.stringify({
        session_id: "cli-hm",
        cwd: sb.repo,
        tool_name: "terminal",
        args: { command: "npm install x" },
      }),
    });
    expect(hmBlk.status).toBe(0);
    expect(JSON.parse(hmBlk.stdout)).toMatchObject({ action: "block" });

    // Pause / resume per host
    for (const host of ["codex", "antigravity", "hermes"] as const) {
      expect(runHookCli(["--host", host, "pause"], { cwd: sb.repo, env: sb.env() }).status).toBe(0);
      expect(runHookCli(["--host", host, "status", sb.repo], { cwd: sb.repo, env: sb.env() }).stdout).toContain("(paused)");
      expect(runHookCli(["--host", host, "resume"], { cwd: sb.repo, env: sb.env() }).status).toBe(0);
    }
  });
});
