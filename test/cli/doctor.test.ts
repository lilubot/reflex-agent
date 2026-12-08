import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { antigravityHooksJson, antigravityPluginManifest } from "../../src/antigravity/settings.ts";
import { claudeCodeDialect } from "../../src/claude-code/adapter.ts";
import {
  formatDoctorReport,
  runDoctor,
  runDryFireProbes,
  type DoctorReport,
} from "../../src/cli/doctor.ts";
import { runCliMain } from "../../src/cli/main.ts";
import { hermesPluginPython, hermesPluginYaml } from "../../src/hermes/settings.ts";
import { HOST_ORDER } from "../../src/hosts/registry.ts";
import { DEFAULT_CONFIG, KNOWN_HOSTS, type KnownHostName } from "../../src/types.ts";
import { BUILT_CLI, skipWithoutBuild } from "../built-artifact.ts";

const tempRoots: string[] = [];

interface DoctorSandbox {
  root: string;
  osHome: string;
  home: string;
  repo: string;
  claudeDir: string;
  codexDir: string;
  piDir: string;
  ompDir: string;
  antigravityDir: string;
  hermesDir: string;
  openclawDir: string;
  env: (extra?: Record<string, string | undefined>) => NodeJS.ProcessEnv;
}

function makeSandbox(prefix = "reflex-doctor-test-"): DoctorSandbox {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  const osHome = join(root, "os-home");
  const home = join(root, "reflex-home");
  const repo = join(root, "repo");
  const claudeDir = join(osHome, ".claude");
  const codexDir = join(osHome, ".codex");
  const piDir = join(osHome, ".pi", "agent");
  const ompDir = join(osHome, ".omp", "agent");
  const antigravityDir = join(osHome, ".gemini", "config");
  const hermesDir = join(osHome, ".hermes");
  const openclawDir = join(osHome, ".openclaw");

  mkdirSync(osHome, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });

  const env = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
    const merged: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: resolve(osHome),
      USERPROFILE: resolve(osHome),
      REFLEX_HOME: resolve(home),
      CLAUDE_CONFIG_DIR: resolve(claudeDir),
      CODEX_HOME: resolve(codexDir),
      PI_CODING_AGENT_DIR: resolve(piDir),
      OMP_AGENT_DIR: resolve(ompDir),
      ANTIGRAVITY_CONFIG_DIR: resolve(antigravityDir),
      GEMINI_CONFIG: resolve(antigravityDir),
      GEMINI_CONFIG_DIR: resolve(antigravityDir),
      HERMES_HOME: resolve(hermesDir),
      OPENCLAW_STATE_DIR: resolve(openclawDir),
      OPENCLAW_HOME: resolve(osHome),
      REFLEX_PAUSED: "",
    };
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete merged[k];
      else merged[k] = v;
    }
    return merged;
  };

  return {
    root,
    osHome,
    home,
    repo,
    claudeDir,
    codexDir,
    piDir,
    ompDir,
    antigravityDir,
    hermesDir,
    openclawDir,
    env,
  };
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

function listTreeRelative(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = full.slice(base.length + 1);
    out.push(rel);
    if (entry.isDirectory()) {
      out.push(...listTreeRelative(full, base));
    }
  }
  return out.sort();
}

function snapshotTreeHashes(dir: string, base = dir): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = full.slice(base.length + 1);
    const st = lstatSync(full);
    if (st.isDirectory()) {
      Object.assign(out, snapshotTreeHashes(full, base));
    } else if (st.isFile()) {
      out[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
    }
  }
  return out;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("reflex doctor", () => {
  test("healthy empty sandbox exits 0, lists all 7 hosts, supports --help and --json, and writes nothing to disk", async () => {
    const sb = makeSandbox();
    const env = sb.env();

    const helpRes = await runInProc(["doctor", "--help"], { cwd: sb.repo, env });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("reflex doctor");
    expect(helpRes.stdout).toContain("--dir");
    expect(helpRes.stdout).toContain("--home");

    const beforeOsHome = listTreeRelative(sb.osHome);
    const beforeHome = listTreeRelative(sb.home);
    const beforeRepo = listTreeRelative(sb.repo);

    const jsonRes = await runInProc(["doctor", "--dir", sb.repo, "--json"], { cwd: sb.repo, env });
    expect(jsonRes.status).toBe(0);
    const report = JSON.parse(jsonRes.stdout) as DoctorReport;
    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(report.node.ok).toBe(true);
    expect(report.node.required).toBe(">=22");
    expect(report.home.path).toBe(resolve(sb.home));
    expect(report.home.symlinked).toBe(false);
    expect(report.hosts.map((h) => h.host)).toEqual([...HOST_ORDER]);
    expect([...report.hosts.map((h) => h.host)].sort()).toEqual([...KNOWN_HOSTS].sort());
    for (const h of report.hosts) {
      expect(h.detected).toBe(false);
      expect(h.installed).toBe(false);
    }
    expect(report.probes).toEqual([]);

    const humanRes = await runInProc(["doctor", "--dir", sb.repo], { cwd: sb.repo, env });
    expect(humanRes.status).toBe(0);
    expect(humanRes.stdout).toContain("reflex doctor —");
    expect(humanRes.stdout).toContain("Environment");
    expect(humanRes.stdout).toContain("Runtime Bundles");
    expect(humanRes.stdout).toContain("Hosts (7 registered)");
    expect(humanRes.stdout).toContain("Project");
    expect(humanRes.stdout).toContain("Dry-Fire Probes");

    expect(listTreeRelative(sb.osHome)).toEqual(beforeOsHome);
    expect(listTreeRelative(sb.home)).toEqual(beforeHome);
    expect(listTreeRelative(sb.repo)).toEqual(beforeRepo);
  });

  test("Node.js version check fails closed when below engines.node (>=22) and passes at >=22", () => {
    const sb = makeSandbox();
    const env = sb.env();

    const oldNode = runDoctor({
      cwd: sb.repo,
      dir: sb.repo,
      env,
      nodeVersion: "20.18.1",
      enginesNode: ">=22",
    });
    expect(oldNode.ok).toBe(false);
    expect(oldNode.exitCode).toBe(1);
    expect(oldNode.node.ok).toBe(false);
    expect(oldNode.node.status).toBe("error");
    expect(oldNode.errors.some((e) => e.code === "NODE_VERSION_UNSUPPORTED")).toBe(true);

    const exactNode = runDoctor({
      cwd: sb.repo,
      dir: sb.repo,
      env,
      nodeVersion: "22.0.0",
      enginesNode: ">=22",
    });
    expect(exactNode.node.ok).toBe(true);
    expect(exactNode.node.status).toBe("ok");
  });

  test("REFLEX_HOME safety detects symlinked home, symlinked runtime, corrupt config.json, and corrupt trust.json with exit 1", async () => {
    const sb = makeSandbox();
    const env = sb.env();

    // 1. Corrupt config.json (malformed JSON)
    writeFileSync(join(sb.home, "config.json"), "{ not-valid-json", "utf8");
    const badCfg = await runInProc(["doctor", "--dir", sb.repo, "--json"], { cwd: sb.repo, env });
    expect(badCfg.status).toBe(1);
    const badCfgJson = JSON.parse(badCfg.stdout) as DoctorReport;
    expect(badCfgJson.ok).toBe(false);
    expect(badCfgJson.home.config.status).toBe("error");
    expect(badCfgJson.errors.some((e) => e.code === "CORRUPT_CONFIG")).toBe(true);

    // 2. Non-object config.json root
    writeFileSync(join(sb.home, "config.json"), "[1, 2, 3]\n", "utf8");
    const arrCfg = await runInProc(["doctor", "--dir", sb.repo, "--json"], { cwd: sb.repo, env });
    expect(arrCfg.status).toBe(1);
    expect((JSON.parse(arrCfg.stdout) as DoctorReport).errors.some((e) => e.code === "CORRUPT_CONFIG")).toBe(true);

    // 3. Valid CRLF + UTF-8 BOM config.json and trust.json -> healthy
    writeFileSync(join(sb.home, "config.json"), '\uFEFF{\r\n  "autonomy": "review"\r\n}\r\n', "utf8");
    writeFileSync(
      join(sb.home, "trust.json"),
      '\uFEFF{\r\n  "hashes": {\r\n    "abc": "allow",\r\n    "def": "deny"\r\n  }\r\n}\r\n',
      "utf8",
    );
    const validRes = await runInProc(["doctor", "--dir", sb.repo, "--json"], { cwd: sb.repo, env });
    expect(validRes.status).toBe(0);
    const validReport = JSON.parse(validRes.stdout) as DoctorReport;
    expect(validReport.home.config.status).toBe("ok");
    expect(validReport.home.trust.status).toBe("ok");
    expect(validReport.home.trust.allowed).toBe(1);
    expect(validReport.home.trust.denied).toBe(1);

    // 4. Corrupt trust.json (missing hashes object)
    writeFileSync(join(sb.home, "trust.json"), '{"hashes": []}\n', "utf8");
    const badTrust = await runInProc(["doctor", "--dir", sb.repo, "--json"], { cwd: sb.repo, env });
    expect(badTrust.status).toBe(1);
    expect((JSON.parse(badTrust.stdout) as DoctorReport).errors.some((e) => e.code === "CORRUPT_TRUST")).toBe(true);
    writeFileSync(join(sb.home, "trust.json"), '{"hashes": {}}\n', "utf8");

    // 5. Symlinked REFLEX_HOME via --home flag
    const realTarget = join(sb.root, "real-home-target");
    const linkedHome = join(sb.root, "symlinked-home");
    mkdirSync(realTarget, { recursive: true });
    symlinkSync(realTarget, linkedHome, "dir");

    const symHomeRes = await runInProc(["doctor", "--dir", sb.repo, "--home", linkedHome, "--json"], {
      cwd: sb.repo,
      env,
    });
    expect(symHomeRes.status).toBe(1);
    const symHomeJson = JSON.parse(symHomeRes.stdout) as DoctorReport;
    expect(symHomeJson.ok).toBe(false);
    expect(symHomeJson.home.symlinked).toBe(true);
    expect(symHomeJson.errors.some((e) => e.code === "SYMLINK_REFUSED")).toBe(true);

    // 6. Symlinked <home>/runtime directory
    const rtTarget = join(sb.root, "rt-target");
    mkdirSync(rtTarget, { recursive: true });
    symlinkSync(rtTarget, join(sb.home, "runtime"), "dir");
    const symRtRes = await runInProc(["doctor", "--dir", sb.repo, "--json"], { cwd: sb.repo, env });
    expect(symRtRes.status).toBe(1);
    const symRtJson = JSON.parse(symRtRes.stdout) as DoctorReport;
    expect(symRtJson.home.runtimeDir.symlinked).toBe(true);
    expect(symRtJson.errors.some((e) => e.code === "SYMLINK_REFUSED")).toBe(true);
  });

  test("dist/ vs <home>/runtime/ SHA-256 parity detects match, drift, stale chunks, and symlinked bundle", () => {
    const sb = makeSandbox();
    const env = sb.env();
    const mockDist = join(sb.root, "mock-dist");
    const runtimeDir = join(sb.home, "runtime");
    mkdirSync(mockDist, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });

    const ccBody = "export const cc = 1;\n";
    const hookBody = "export const hook = 1;\n";
    const hostsBody = '{"schemaVersion":1,"rules":[]}\n';
    const chunkBody = "export const shared = 1;\n";

    writeFileSync(join(mockDist, "reflex-cc.js"), ccBody, "utf8");
    writeFileSync(join(mockDist, "reflex-hook.js"), hookBody, "utf8");
    writeFileSync(join(mockDist, "hosts.json"), hostsBody, "utf8");
    writeFileSync(join(mockDist, "chunk-aaaa1111.js"), chunkBody, "utf8");

    writeFileSync(join(runtimeDir, "reflex-cc.js"), ccBody, "utf8");
    writeFileSync(join(runtimeDir, "reflex-hook.js"), hookBody, "utf8");
    writeFileSync(join(runtimeDir, "hosts.json"), hostsBody, "utf8");
    writeFileSync(join(runtimeDir, "chunk-aaaa1111.js"), chunkBody, "utf8");
    writeFileSync(join(runtimeDir, "package.json"), '{"type":"module"}\n', "utf8");

    const matchReport = runDoctor({ cwd: sb.repo, dir: sb.repo, env, distDir: mockDist });
    expect(matchReport.ok).toBe(true);
    expect(matchReport.bundles.status).toBe("ok");
    expect(matchReport.bundles.files.map((f) => [f.file, f.status])).toEqual([
      ["reflex-cc.js", "match"],
      ["reflex-hook.js", "match"],
      ["hosts.json", "match"],
      ["chunk-aaaa1111.js", "match"],
    ]);
    const hookEntry = matchReport.bundles.files.find((f) => f.file === "reflex-hook.js")!;
    expect(hookEntry.distSha256).toBe(sha256Text(hookBody));
    expect(hookEntry.installedSha256).toBe(sha256Text(hookBody));

    // Drift reflex-hook.js + add stale chunk
    writeFileSync(join(runtimeDir, "reflex-hook.js"), "export const hook = 2;\n", "utf8");
    writeFileSync(join(runtimeDir, "chunk-stale999.js"), "export const old = 0;\n", "utf8");
    const driftReport = runDoctor({ cwd: sb.repo, dir: sb.repo, env, distDir: mockDist });
    expect(driftReport.ok).toBe(true);
    expect(driftReport.exitCode).toBe(0);
    expect(driftReport.bundles.status).toBe("warn");
    expect(driftReport.bundles.files.find((f) => f.file === "reflex-hook.js")?.status).toBe("mismatch");
    expect(driftReport.bundles.files.find((f) => f.file === "chunk-stale999.js")?.status).toBe("stale-installed");
    expect(driftReport.issues.some((i) => i.code === "BUNDLE_PARITY_MISMATCH")).toBe(true);

    // Replace reflex-cc.js with a symlink -> blocking error
    const realFile = join(sb.root, "external-cc.js");
    writeFileSync(realFile, ccBody, "utf8");
    rmSync(join(runtimeDir, "reflex-cc.js"));
    symlinkSync(realFile, join(runtimeDir, "reflex-cc.js"), "file");
    const symReport = runDoctor({ cwd: sb.repo, dir: sb.repo, env, distDir: mockDist });
    expect(symReport.ok).toBe(false);
    expect(symReport.exitCode).toBe(1);
    expect(symReport.bundles.files.find((f) => f.file === "reflex-cc.js")?.status).toBe("symlink");
    expect(symReport.errors.some((e) => e.code === "SYMLINK_REFUSED")).toBe(true);
  });

  test("all 7 hosts detection/install, project rules/flows/untrusted/invalid summary, and dry-fire probes across all 5 hook dialects", async () => {
    const sb = makeSandbox();
    const env = sb.env();

    // Create all 7 host directories in isolated sandbox osHome
    for (const dir of [
      sb.claudeDir,
      sb.codexDir,
      sb.piDir,
      sb.ompDir,
      sb.antigravityDir,
      sb.hermesDir,
      sb.openclawDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }

    // Install all 7 hosts via `reflex init --host auto --yes` if dist/ is built (required when REFLEX_REQUIRE_ARTIFACT=1)
    const distBuilt = !skipWithoutBuild();
    if (distBuilt) {
      const initRes = await runInProc(["init", "--host", "auto", "--yes", "--json"], { cwd: sb.repo, env });
      expect(initRes.status).toBe(0);
      const initJson = JSON.parse(initRes.stdout) as { ok: boolean; detected: string[] };
      expect(initJson.ok).toBe(true);
      expect(initJson.detected.sort()).toEqual([...KNOWN_HOSTS].sort());
    }

    // Populate project rules & flows:
    // - 1 trusted active rule blocking `npm install`
    // - 1 trusted shadow rule
    // - 1 trusted flow
    // - 1 untrusted rule (added after `reflex trust`)
    // - 1 invalid rule
    const dotReflex = join(sb.repo, ".reflex");
    mkdirSync(dotReflex, { recursive: true });
    writeFileSync(
      join(dotReflex, "block-npm.md"),
      ["---", "on: tool", 'match: cmd "npm install"', "do: block", "---", "Use pnpm instead of npm install.", ""].join(
        "\n",
      ),
      "utf8",
    );
    writeFileSync(
      join(dotReflex, "shadow-git.md"),
      ["---", "on: tool", 'match: cmd "git status"', "do: inject", "state: shadow", "---", "Shadow hint.", ""].join(
        "\n",
      ),
      "utf8",
    );
    writeFileSync(
      join(dotReflex, "verify-flow.md"),
      [
        "---",
        "flow: 1",
        "start: tool tool~^edit$",
        "---",
        "## facts",
        "tested: yes",
        "",
        "## run-tests",
        "when: tested=?",
        'act: cmd "pnpm test"',
        "ok: => tested=yes",
        "Run tests.",
        "",
        "## done",
        "when: tested=yes",
        "terminal: done",
        "Done.",
        "",
      ].join("\n"),
      "utf8",
    );

    const trustRes = await runInProc(["trust", sb.repo, "--yes", "--json"], { cwd: sb.repo, env });
    expect(trustRes.status).toBe(0);

    // Add untrusted + invalid rules after trusting
    writeFileSync(
      join(dotReflex, "untrusted-rule.md"),
      ["---", "on: tool", 'match: cmd "yarn"', "do: block", "---", "Untrusted rule.", ""].join("\n"),
      "utf8",
    );
    writeFileSync(join(dotReflex, "broken-rule.md"), "---\non: bogus_event\n---\nInvalid.\n", "utf8");

    const beforeHomeFiles = listTreeRelative(sb.home);
    const beforeRepoFiles = listTreeRelative(sb.repo);
    const beforeOsHomeFiles = listTreeRelative(sb.osHome);
    const beforeHomeHashes = snapshotTreeHashes(sb.home);
    const beforeRepoHashes = snapshotTreeHashes(sb.repo);
    const beforeOsHomeHashes = snapshotTreeHashes(sb.osHome);

    const docRes = await runInProc(["doctor", "--dir", sb.repo, "--json"], { cwd: sb.repo, env });
    expect(docRes.status).toBe(0);
    const report = JSON.parse(docRes.stdout) as DoctorReport;
    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);

    // All 7 hosts detected (and installed if dist/ built)
    expect(report.hosts).toHaveLength(7);
    for (const h of report.hosts) {
      expect(h.detected).toBe(true);
      if (distBuilt) {
        expect(h.installed).toBe(true);
        expect(h.status).toBe("ok");
      }
    }
    if (distBuilt) {
      expect(report.bundles.status).toBe("ok");
      expect(report.bundles.files.some((f) => f.file === "reflex-cc.js" && f.status === "match")).toBe(true);
      expect(report.bundles.files.some((f) => f.file === "reflex-hook.js" && f.status === "match")).toBe(true);
      expect(report.bundles.files.some((f) => f.file === "hosts.json" && f.status === "match")).toBe(true);
      expect(report.bundles.files.some((f) => /^chunk-.*\.js$/.test(f.file) && f.status === "match")).toBe(true);
    }

    // Project summary
    expect(report.project.rules).toEqual({ total: 2, active: 1, shadow: 1 });
    expect(report.project.flows).toBe(1);
    expect(report.project.untrusted.total).toBe(1);
    expect(report.project.untrusted.rules).toBe(1);
    expect(report.project.invalid).toBe(1);
    expect(report.issues.some((i) => i.code === "UNTRUSTED_RULES")).toBe(true);
    expect(report.issues.some((i) => i.code === "INVALID_RULES")).toBe(true);

    // Synthetic in-memory dry-fire probes across all 5 hook dialects
    const hookDialects: KnownHostName[] = ["claude-code", "codex", "antigravity", "hermes", "openclaw"];
    expect(report.probes).toHaveLength(hookDialects.length * 2);
    for (const host of hookDialects) {
      const npmProbe = report.probes.find((p) => p.host === host && p.command === "npm install");
      const gitProbe = report.probes.find((p) => p.host === host && p.command === "git push --force");
      expect(npmProbe).toBeDefined();
      expect(gitProbe).toBeDefined();

      expect(npmProbe!.status).toBe("ok");
      expect(npmProbe!.normalizedTool).toBe("bash");
      expect(npmProbe!.projectAction).toBe("block");
      expect(npmProbe!.matchedRules).toContain("project/block-npm");
      expect(npmProbe!.syntheticAction).toBe("block");
      expect(npmProbe!.wireFormatOk).toBe(true);

      expect(gitProbe!.status).toBe("ok");
      expect(gitProbe!.normalizedTool).toBe("bash");
      expect(gitProbe!.projectAction).toBe("allow");
      expect(gitProbe!.syntheticAction).toBe("block");
      expect(gitProbe!.wireFormatOk).toBe(true);
    }

    // Read-only invariant: dry-fire probes & doctor wrote zero files and preserved existing file contents
    expect(listTreeRelative(sb.home)).toEqual(beforeHomeFiles);
    expect(listTreeRelative(sb.repo)).toEqual(beforeRepoFiles);
    expect(listTreeRelative(sb.osHome)).toEqual(beforeOsHomeFiles);
    expect(snapshotTreeHashes(sb.home)).toEqual(beforeHomeHashes);
    expect(snapshotTreeHashes(sb.repo)).toEqual(beforeRepoHashes);
    expect(snapshotTreeHashes(sb.osHome)).toEqual(beforeOsHomeHashes);

    // Human-readable output renders tables & issues cleanly
    const rendered = formatDoctorReport(report);
    expect(rendered).toContain("claude-code");
    expect(rendered).toContain("antigravity");
    expect(rendered).toContain("hermes");
    expect(rendered).toContain("openclaw");
    expect(rendered).toContain("git push --force");
    expect(rendered).toContain("npm install");
    expect(rendered).toContain("UNTRUSTED_RULES");
    expect(rendered).toContain("INVALID_RULES");

    // Verify host pause detection & corrupt host config blocking error
    if (distBuilt) {
      const pauseRes = await runInProc(["pause", "--host", "codex", "--yes", "--json"], { cwd: sb.repo, env });
      expect(pauseRes.status).toBe(0);
      const pausedDoc = await runInProc(["doctor", "--dir", sb.repo, "--json"], { cwd: sb.repo, env });
      expect(pausedDoc.status).toBe(0);
      const pausedReport = JSON.parse(pausedDoc.stdout) as DoctorReport;
      const codexHost = pausedReport.hosts.find((h) => h.host === "codex");
      expect(codexHost?.paused).toBe(true);
      expect(pausedReport.issues.some((i) => i.code === "HOST_PAUSED")).toBe(true);
    }

    // Corrupt Claude settings.json -> blocking error exit 1
    writeFileSync(join(sb.claudeDir, "settings.json"), "{ broken json", "utf8");
    const corruptHostDoc = await runInProc(["doctor", "--dir", sb.repo, "--json"], { cwd: sb.repo, env });
    expect(corruptHostDoc.status).toBe(1);
    const corruptHostReport = JSON.parse(corruptHostDoc.stdout) as DoctorReport;
    expect(corruptHostReport.ok).toBe(false);
    expect(corruptHostReport.hosts.find((h) => h.host === "claude-code")?.status).toBe("error");
    expect(corruptHostReport.errors.some((e) => e.code === "HOST_CONFIG_CORRUPT")).toBe(true);
  });

  test("installed hook host with missing runtime bundle reports MISSING_RUNTIME_BUNDLE blocking error", async () => {
    const sb = makeSandbox();
    const env = sb.env();
    mkdirSync(sb.claudeDir, { recursive: true });
    writeFileSync(
      join(sb.claudeDir, "settings.json"),
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: "*",
                hooks: [{ type: "command", command: `node '${join(sb.home, "runtime", "reflex-cc.js")}' hook PreToolUse` }],
              },
            ],
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const res = await runInProc(["doctor", "--dir", sb.repo, "--json"], { cwd: sb.repo, env });
    expect(res.status).toBe(1);
    const report = JSON.parse(res.stdout) as DoctorReport;
    expect(report.ok).toBe(false);
    expect(report.hosts.find((h) => h.host === "claude-code")?.installed).toBe(true);
    expect(report.errors.some((e) => e.code === "MISSING_RUNTIME_BUNDLE")).toBe(true);
  });

  test("built dist/reflex-cli.js executes doctor under node in isolated sandbox", () => {
    if (skipWithoutBuild()) return;
    const sb = makeSandbox("reflex-doctor-node-");
    mkdirSync(sb.claudeDir, { recursive: true });
    mkdirSync(sb.hermesDir, { recursive: true });

    const res = spawnSync("node", [BUILT_CLI, "doctor", "--dir", sb.repo, "--home", sb.home, "--json"], {
      cwd: sb.repo,
      env: sb.env(),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(res.status).toBe(0);
    const report = JSON.parse(res.stdout) as DoctorReport;
    expect(report.ok).toBe(true);
    expect(report.node.runtime).toBe("node");
    expect(report.node.ok).toBe(true);
    expect(report.probes.map((p) => p.host)).toEqual(["claude-code", "claude-code", "hermes", "hermes"]);
  });

  test("Node.js version check evaluates upper bounds and rejects unsupported range syntax", () => {
    const sb = makeSandbox();
    const env = sb.env();
    const fakeDist = join(sb.root, "fake-dist");
    mkdirSync(fakeDist, { recursive: true });

    const aboveUpper = runDoctor({
      cwd: sb.repo,
      dir: sb.repo,
      home: sb.home,
      env,
      distDir: fakeDist,
      nodeVersion: "24.0.0",
      enginesNode: ">=22 <24",
    });
    expect(aboveUpper.ok).toBe(false);
    expect(aboveUpper.node.ok).toBe(false);
    expect(aboveUpper.errors.some((e) => e.code === "NODE_VERSION_UNSUPPORTED")).toBe(true);

    const insideRange = runDoctor({
      cwd: sb.repo,
      dir: sb.repo,
      home: sb.home,
      env,
      distDir: fakeDist,
      nodeVersion: "22.14.0",
      enginesNode: ">=22 <24",
    });
    expect(insideRange.node.ok).toBe(true);

    const unsupportedSyntax = runDoctor({
      cwd: sb.repo,
      dir: sb.repo,
      home: sb.home,
      env,
      distDir: fakeDist,
      nodeVersion: "22.14.0",
      enginesNode: ">=22 - 24",
    });
    expect(unsupportedSyntax.ok).toBe(false);
    expect(unsupportedSyntax.node.ok).toBe(false);
    expect(unsupportedSyntax.errors.some((e) => e.code === "NODE_VERSION_UNSUPPORTED")).toBe(true);
  });

  test("unreadable Claude settings.json emits READ_ERROR without aborting doctor", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const sb = makeSandbox();
    const env = sb.env();
    mkdirSync(sb.claudeDir, { recursive: true });
    const settingsPath = join(sb.claudeDir, "settings.json");
    writeFileSync(settingsPath, '{"hooks":{}}\n', "utf8");
    chmodSync(settingsPath, 0o000);
    try {
      const report = runDoctor({
        cwd: sb.repo,
        dir: sb.repo,
        home: sb.home,
        env,
        nodeVersion: "22.14.0",
        enginesNode: ">=22",
      });
      expect(report.ok).toBe(false);
      expect(report.exitCode).toBe(1);
      const cc = report.hosts.find((h) => h.host === "claude-code");
      expect(cc?.status).toBe("error");
      expect(cc?.issues.some((i) => i.code === "READ_ERROR")).toBe(true);
      expect(formatDoctorReport(report)).toContain("READ_ERROR");
    } finally {
      chmodSync(settingsPath, 0o644);
    }
  });

  test("installed core bundle without dist counterpart reports BUNDLE_PARITY_MISMATCH warning", () => {
    const sb = makeSandbox();
    const env = sb.env();
    const fakeDist = join(sb.root, "partial-dist");
    const runtimeDir = join(sb.home, "runtime");
    mkdirSync(fakeDist, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });

    writeFileSync(join(fakeDist, "reflex-hook.js"), "// hook\n", "utf8");
    writeFileSync(join(fakeDist, "hosts.json"), "{}\n", "utf8");
    // reflex-cc.js is installed in runtimeDir but absent from dist/
    writeFileSync(join(runtimeDir, "reflex-cc.js"), "// stale cc\n", "utf8");
    writeFileSync(join(runtimeDir, "reflex-hook.js"), "// hook\n", "utf8");
    writeFileSync(join(runtimeDir, "hosts.json"), "{}\n", "utf8");
    writeFileSync(join(runtimeDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");

    const report = runDoctor({
      cwd: sb.repo,
      dir: sb.repo,
      home: sb.home,
      env,
      distDir: fakeDist,
      nodeVersion: "22.14.0",
      enginesNode: ">=22",
    });
    expect(report.bundles.status).toBe("warn");
    expect(report.bundles.files.find((f) => f.file === "reflex-cc.js")?.status).toBe("missing-dist");
    expect(report.issues.some((i) => i.code === "BUNDLE_PARITY_MISMATCH")).toBe(true);
  });

  test("Antigravity doctor check requires an actual hook registration shape", () => {
    const sb = makeSandbox();
    const env = sb.env();
    const fakeDist = join(sb.root, "ag-dist");
    const runtimeDir = join(sb.home, "runtime");
    const pluginDir = join(sb.antigravityDir, "plugins", "reflex");
    mkdirSync(fakeDist, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });
    mkdirSync(pluginDir, { recursive: true });

    for (const f of ["reflex-cc.js", "reflex-hook.js", "hosts.json"]) {
      writeFileSync(join(fakeDist, f), `// ${f}\n`, "utf8");
      writeFileSync(join(runtimeDir, f), `// ${f}\n`, "utf8");
    }
    writeFileSync(join(runtimeDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");
    writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify(antigravityPluginManifest()), "utf8");

    // 1. Empty reflex object must not count as installed
    writeFileSync(join(pluginDir, "hooks.json"), JSON.stringify({ reflex: {} }), "utf8");
    const emptyRes = runDoctor({ cwd: sb.repo, dir: sb.repo, home: sb.home, env, distDir: fakeDist, nodeVersion: "22.14.0", enginesNode: ">=22" });
    expect(emptyRes.hosts.find((h) => h.host === "antigravity")?.installed).toBe(false);

    // 2. Stray filename elsewhere in hooks.json must not count as installed
    writeFileSync(join(pluginDir, "hooks.json"), JSON.stringify({ note: "reflex-hook.js" }), "utf8");
    const strayRes = runDoctor({ cwd: sb.repo, dir: sb.repo, home: sb.home, env, distDir: fakeDist, nodeVersion: "22.14.0", enginesNode: ">=22" });
    expect(strayRes.hosts.find((h) => h.host === "antigravity")?.installed).toBe(false);

    // 3. Valid installer registration shape counts as installed
    writeFileSync(join(pluginDir, "hooks.json"), antigravityHooksJson(join(runtimeDir, "reflex-hook.js")), "utf8");
    const validRes = runDoctor({ cwd: sb.repo, dir: sb.repo, home: sb.home, env, distDir: fakeDist, nodeVersion: "22.14.0", enginesNode: ">=22" });
    expect(validRes.hosts.find((h) => h.host === "antigravity")?.installed).toBe(true);
  });

  test("Hermes doctor check rejects malformed YAML manifests while accepting valid LF and CRLF manifests", () => {
    const sb = makeSandbox();
    const env = sb.env();
    const fakeDist = join(sb.root, "hm-dist");
    const runtimeDir = join(sb.home, "runtime");
    const pluginDir = join(sb.hermesDir, "plugins", "reflex");
    mkdirSync(fakeDist, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });
    mkdirSync(pluginDir, { recursive: true });

    for (const f of ["reflex-cc.js", "reflex-hook.js", "hosts.json"]) {
      writeFileSync(join(fakeDist, f), `// ${f}\n`, "utf8");
      writeFileSync(join(runtimeDir, f), `// ${f}\n`, "utf8");
    }
    writeFileSync(join(runtimeDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");
    writeFileSync(join(pluginDir, "__init__.py"), hermesPluginPython(join(runtimeDir, "reflex-hook.js")), "utf8");

    // 1. Malformed manifest with unterminated YAML sequence must be rejected
    writeFileSync(
      join(pluginDir, "plugin.yaml"),
      "name: reflex\nmanifest_version: 2\nprovides_hooks: [on_session_start\n",
      "utf8",
    );
    const badRes = runDoctor({ cwd: sb.repo, dir: sb.repo, home: sb.home, env, distDir: fakeDist, nodeVersion: "22.14.0", enginesNode: ">=22" });
    const badHermes = badRes.hosts.find((h) => h.host === "hermes");
    expect(badHermes?.installed).toBe(false);
    expect(badHermes?.issues.some((i) => i.code === "HOST_CONFIG_CORRUPT")).toBe(true);

    // 2. Valid LF manifest passes
    writeFileSync(join(pluginDir, "plugin.yaml"), hermesPluginYaml(), "utf8");
    const lfRes = runDoctor({ cwd: sb.repo, dir: sb.repo, home: sb.home, env, distDir: fakeDist, nodeVersion: "22.14.0", enginesNode: ">=22" });
    expect(lfRes.hosts.find((h) => h.host === "hermes")?.installed).toBe(true);
    expect(lfRes.hosts.find((h) => h.host === "hermes")?.status).toBe("ok");

    // 3. Valid CRLF manifest passes
    writeFileSync(join(pluginDir, "plugin.yaml"), hermesPluginYaml().replaceAll("\n", "\r\n"), "utf8");
    const crlfRes = runDoctor({ cwd: sb.repo, dir: sb.repo, home: sb.home, env, distDir: fakeDist, nodeVersion: "22.14.0", enginesNode: ">=22" });
    expect(crlfRes.hosts.find((h) => h.host === "hermes")?.installed).toBe(true);
    expect(crlfRes.hosts.find((h) => h.host === "hermes")?.status).toBe("ok");
  });

  test("formatDoctorReport displays rule untrusted count on Rules row separately from Flows row", () => {
    const sb = makeSandbox();
    const env = sb.env();
    const dotReflex = join(sb.repo, ".reflex");
    mkdirSync(dotReflex, { recursive: true });
    writeFileSync(
      join(dotReflex, "untrusted-flow.md"),
      [
        "---",
        "flow: 1",
        "start: tool tool~^edit$",
        "---",
        "## facts",
        "tested: yes",
        "",
        "## run-tests",
        "when: tested=?",
        'act: cmd "pnpm test"',
        "ok: => tested=yes",
        "Run tests.",
        "",
        "## done",
        "when: tested=yes",
        "terminal: done",
        "Done.",
        "",
      ].join("\n"),
      "utf8",
    );

    const report = runDoctor({
      cwd: sb.repo,
      dir: sb.repo,
      home: sb.home,
      env,
      nodeVersion: "22.14.0",
      enginesNode: ">=22",
    });
    expect(report.project.untrusted.rules).toBe(0);
    expect(report.project.untrusted.flows).toBe(1);
    const rendered = formatDoctorReport(report);
    const rulesLine = rendered.split("\n").find((l) => /^\s*Rules\s+/.test(l));
    const flowsLine = rendered.split("\n").find((l) => /^\s*Flows\s+/.test(l));
    expect(rulesLine).toContain("0 untrusted");
    expect(flowsLine).toContain("1 untrusted");
  });

  test("symlinked config.json is refused and never read into project config", () => {
    const sb = makeSandbox();
    const env = sb.env();
    const targetCfg = join(sb.root, "external-config.json");
    writeFileSync(targetCfg, JSON.stringify({ learnedInRepo: true }), "utf8");
    symlinkSync(targetCfg, join(sb.home, "config.json"));

    // Place a rule under <repo>/.reflex/learned/ which is ONLY loaded if learnedInRepo=true is read from config.json
    const learnedDir = join(sb.repo, ".reflex", "learned");
    mkdirSync(learnedDir, { recursive: true });
    writeFileSync(
      join(learnedDir, "from-symlinked-config.md"),
      ["---", "on: tool", 'match: cmd "npm install"', "do: block", "---", "Should not load.", ""].join("\n"),
      "utf8",
    );

    const report = runDoctor({
      cwd: sb.repo,
      dir: sb.repo,
      home: sb.home,
      env,
      nodeVersion: "22.14.0",
      enginesNode: ">=22",
    });
    expect(report.ok).toBe(false);
    expect(report.home.config.status).toBe("error");
    expect(report.errors.some((e) => e.code === "SYMLINK_REFUSED" && e.file === join(sb.home, "config.json"))).toBe(true);
    expect(report.project.rules.total).toBe(0);
    expect(report.project.untrusted.total).toBe(0);
  });

  test("dry-fire probe failure before evaluate reports projectAction as not-evaluated", () => {
    const sb = makeSandbox();
    const env = sb.env();
    const hostCheck = {
      host: "claude-code" as const,
      displayName: "Claude Code",
      kind: "hook" as const,
      dir: sb.claudeDir,
      detected: true,
      local: false,
      installed: false,
      paused: false,
      status: "ok" as const,
      detail: "detected",
      issues: [],
    };
    const { probes, issues } = runDryFireProbes(
      [hostCheck],
      sb.repo,
      [],
      { ...DEFAULT_CONFIG, sessionBoundPatterns: [...DEFAULT_CONFIG.sessionBoundPatterns] },
      env,
      {
        "claude-code": {
          dialect: {
            ...claudeCodeDialect,
            parseInput: () => undefined,
          },
          event: "PreToolUse",
          buildPayload: () => ({}),
          checkBlockWire: () => false,
        },
      },
    );
    expect(issues.some((i) => i.code === "DRY_FIRE_PROBE_FAILED")).toBe(true);
    expect(probes.length).toBeGreaterThan(0);
    for (const p of probes) {
      expect(p.status).toBe("error");
      expect(p.projectAction).toBe("not-evaluated");
    }

    const baseReport = runDoctor({ cwd: sb.repo, dir: sb.repo, home: sb.home, env, nodeVersion: "22.14.0", enginesNode: ">=22" });
    const rendered = formatDoctorReport({ ...baseReport, probes });
    expect(rendered).toContain("not-evaluated");
  });
});
