import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  assert,
  assertContains,
  assertDefined,
  assertEqual,
  assertIncludesAll,
  assertMatches,
  assertNotContains,
} from "../lib/assert.ts";
import {
  ccIsBlocked,
  createCCDriver,
  createCodexDriver,
  runCli,
} from "../lib/host-drivers.ts";
import { runProcess } from "../lib/process.ts";
import { sha256 } from "../lib/sandbox.ts";
import type { E2ECase, E2ESandboxInterface } from "../lib/types.ts";
import { createLocalGitPackRepo } from "../fixtures/cli-scenarios/git-pack-helper.ts";

const DAY_MS = 86_400_000;
const UUID_V4_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HEX64_RE = /^[a-f0-9]{64}$/;

function sandboxProjectKey(repoPath: string): string {
  const normalized = repoPath
    .trim()
    .toLowerCase()
    .replace(/\.git$/, "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  return sha256(normalized).slice(0, 12);
}

function cleanHostEnv(
  sb: E2ESandboxInterface,
  osHomeDir: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  return sb.env({
    HOME: osHomeDir,
    USERPROFILE: osHomeDir,
    CLAUDE_CONFIG_DIR: join(osHomeDir, ".claude"),
    PI_CODING_AGENT_DIR: join(osHomeDir, ".pi", "agent"),
    CODEX_HOME: join(osHomeDir, ".codex"),
    OMP_AGENT_DIR: join(osHomeDir, ".omp", "agent"),
    ...extra,
  });
}

function seedClosedDayEvidenceLog(
  sb: E2ESandboxInterface,
  dayIso: string,
): { logPath: string; ruleHash: string; projectKey: string } {
  const key = sandboxProjectKey(sb.repo);
  const logDir = join(sb.home, "log");
  mkdirSync(logDir, { recursive: true });
  const logPath = join(logDir, `${key}.jsonl`);

  const ruleContent = [
    "---",
    "on: tool",
    "match: tool~^bash$,command~npm\\s+publish",
    "do: inject",
    "---",
    "",
    "Verify release checklist before publishing.",
    "",
  ].join("\n");
  const ruleHash = sha256(ruleContent);
  sb.writeProjectFile("release-hint.md", ruleContent);

  const t0 = Date.parse(`${dayIso}T10:00:00.000Z`);
  const rows = [
    {
      ts: t0,
      kind: "session",
      project: key,
      active: 1,
      shadow: 0,
      host: "claude-code",
      hostVersion: "2.1.0",
      session: "sess-closed-1",
      root: sb.repo,
    },
    {
      ts: t0 + 1000,
      kind: "prompt",
      text: "Check release readiness and run tests.",
      session: "sess-closed-1",
      root: sb.repo,
    },
    {
      ts: t0 + 2000,
      kind: "tool",
      tool: "bash",
      command: "pnpm test",
      call: "c1",
      session: "sess-closed-1",
      root: sb.repo,
    },
    {
      ts: t0 + 3000,
      kind: "result",
      tool: "bash",
      error: true,
      text: "FAIL test/smoke.test.ts: missing dist artifact",
      call: "c1",
      session: "sess-closed-1",
      root: sb.repo,
    },
    {
      ts: t0 + 4000,
      kind: "tool",
      tool: "bash",
      command: "npm publish --dry-run",
      call: "c2",
      session: "sess-closed-1",
      root: sb.repo,
    },
    {
      ts: t0 + 5000,
      kind: "fired",
      reflex: "project/release-hint",
      hash: ruleHash,
      event: "tool",
      action: "inject",
      shadow: false,
      delivered: true,
      snippet: "Verify release checklist before publishing.",
      call: "c2",
      session: "sess-closed-1",
      root: sb.repo,
    },
    {
      ts: t0 + 6000,
      kind: "result",
      tool: "bash",
      error: false,
      text: "pnpm build && pnpm test passed",
      call: "c2",
      session: "sess-closed-1",
      root: sb.repo,
    },
    {
      ts: t0 + 7000,
      kind: "end",
      session: "sess-closed-1",
      root: sb.repo,
      tokens_in: 1200,
      tokens_out: 300,
      cost_usd: 0.01,
      cost_basis: "actual",
      elapsed_ms: 7000,
    },
    {
      ts: t0 + 10_000,
      kind: "session",
      project: key,
      active: 1,
      shadow: 0,
      host: "claude-code",
      hostVersion: "2.1.0",
      session: "sess-closed-2",
      root: sb.repo,
    },
    {
      ts: t0 + 11_000,
      kind: "tool",
      tool: "bash",
      command: "pnpm test",
      call: "c3",
      session: "sess-closed-2",
      root: sb.repo,
    },
    {
      ts: t0 + 12_000,
      kind: "result",
      tool: "bash",
      error: true,
      text: "FAIL test/smoke.test.ts: missing dist artifact",
      call: "c3",
      session: "sess-closed-2",
      root: sb.repo,
    },
    {
      ts: t0 + 13_000,
      kind: "tool",
      tool: "bash",
      command: "pnpm build && pnpm test",
      call: "c4",
      session: "sess-closed-2",
      root: sb.repo,
    },
    {
      ts: t0 + 14_000,
      kind: "result",
      tool: "bash",
      error: false,
      text: "All tests passed",
      call: "c4",
      session: "sess-closed-2",
      root: sb.repo,
    },
    {
      ts: t0 + 15_000,
      kind: "end",
      session: "sess-closed-2",
      root: sb.repo,
      tokens_in: 900,
      tokens_out: 220,
      cost_usd: 0.008,
      cost_basis: "actual",
      elapsed_ms: 5000,
    },
  ];
  writeFileSync(logPath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  return { logPath, ruleHash, projectKey: key };
}

function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

export const CASES: E2ECase[] = [
  // =========================================================================
  // F-CLI-CORE — TIER 1 (5 Cases)
  // =========================================================================
  {
    id: "E2E-CLI-CORE-T1-01",
    tier: 1,
    area: 6,
    features: ["F-CLI-CORE"],
    wave: "v0.2-target",
    name: "reflex init --host auto selectively detects installed hosts, previews --dry-run diff, and safely applies",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        // (a) Partial osHome with only .claude + .codex (not .pi or .omp)
        const partialHome = join(sb.root, "auto-partial");
        const ccDir = join(partialHome, ".claude");
        const codexDir = join(partialHome, ".codex");
        mkdirSync(ccDir, { recursive: true });
        mkdirSync(codexDir, { recursive: true });

        const existingSettings = {
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: "echo user-hook" }],
              },
            ],
          },
        };
        const settingsPath = join(ccDir, "settings.json");
        const origSettings = `${JSON.stringify(existingSettings, null, 2)}\n`;
        writeFileSync(settingsPath, origSettings, "utf8");

        const partialEnv = cleanHostEnv(sb, partialHome);
        const dryRes = await runCli(sb.repoRoot, ["init", "--host", "auto", "--dry-run"], {
          cwd: sb.repo,
          env: partialEnv,
        });
        assertEqual(dryRes.status, 0, `dry-run failed: ${dryRes.stderr}`);
        assertEqual(readFileSync(settingsPath, "utf8"), origSettings, "--dry-run must not mutate settings.json");
        assert(!existsSync(join(codexDir, "hooks.json")), "--dry-run must not create hooks.json");

        const applyRes = await runCli(sb.repoRoot, ["init", "--host", "auto"], {
          cwd: sb.repo,
          env: partialEnv,
        });
        assertEqual(applyRes.status, 0, `init --host auto failed: ${applyRes.stderr}`);

        const merged = JSON.parse(readFileSync(settingsPath, "utf8")) as {
          hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
        };
        const preEntries = merged.hooks?.PreToolUse ?? [];
        const serializedPre = JSON.stringify(preEntries);
        assertContains(serializedPre, "echo user-hook", "pre-existing user hook must be preserved");
        assertContains(serializedPre, "reflex", "Reflex hook must be merged into PreToolUse");

        const ccFiles = readdirSync(ccDir);
        assert(
          ccFiles.some((f) => f !== "settings.json" && f.includes("settings")),
          `expected backup file in ${ccDir}, got: ${ccFiles.join(", ")}`,
        );
        assert(existsSync(join(codexDir, "hooks.json")), "expected Codex hooks.json to be created");
        assert(!existsSync(join(partialHome, ".pi", "agent", "extensions", "reflex.js")), "uninstalled Pi must not be created");
        assert(!existsSync(join(partialHome, ".omp", "agent", "extensions", "reflex.js")), "uninstalled OMP must not be created");

        // (b) Full osHome with all 4 host dirs present
        const allHome = join(sb.root, "auto-all");
        mkdirSync(join(allHome, ".claude"), { recursive: true });
        mkdirSync(join(allHome, ".codex"), { recursive: true });
        mkdirSync(join(allHome, ".pi", "agent"), { recursive: true });
        mkdirSync(join(allHome, ".omp", "agent"), { recursive: true });

        const allEnv = cleanHostEnv(sb, allHome);
        const allRes = await runCli(sb.repoRoot, ["init", "--host", "auto"], {
          cwd: sb.repo,
          env: allEnv,
        });
        assertEqual(allRes.status, 0, `init --host auto (all 4) failed: ${allRes.stderr}`);
        assert(existsSync(join(allHome, ".claude", "settings.json")), "CC settings.json missing");
        assert(existsSync(join(allHome, ".codex", "hooks.json")), "Codex hooks.json missing");
        assert(
          listFilesRecursive(join(allHome, ".pi", "agent")).some((f) => f.endsWith(".js")),
          "Pi extension missing after auto init",
        );
        assert(
          listFilesRecursive(join(allHome, ".omp", "agent")).some((f) => f.endsWith(".js")),
          "OMP extension missing after auto init",
        );
      });
    },
  },

  {
    id: "E2E-CLI-CORE-T1-02",
    tier: 1,
    area: 6,
    features: ["F-CLI-CORE"],
    wave: "v0.2-target",
    name: "reflex init --host <claude-code|codex|pi|omp> performs clean per-host installation",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const ompAgentDir = join(sb.osHome, ".omp", "agent");
        mkdirSync(ompAgentDir, { recursive: true });
        const env = sb.env({ OMP_AGENT_DIR: ompAgentDir });

        const hosts = ["claude-code", "codex", "pi", "omp"] as const;
        for (const host of hosts) {
          const res = await runCli(sb.repoRoot, ["init", "--host", host], { cwd: sb.repo, env });
          assertEqual(res.status, 0, `init --host ${host} failed: ${res.stderr}`);
        }

        const ccSettings = JSON.parse(readFileSync(join(sb.claudeConfigDir, "settings.json"), "utf8")) as {
          hooks?: Record<string, unknown>;
        };
        assertDefined(ccSettings.hooks, "CC settings.json must contain hooks");
        for (const ev of [
          "SessionStart",
          "UserPromptSubmit",
          "PreToolUse",
          "PostToolUse",
          "PostToolUseFailure",
          "PostToolBatch",
          "Stop",
          "SessionEnd",
        ]) {
          assert(ev in ccSettings.hooks, `CC settings.json missing hook event ${ev}`);
        }

        const codexHooks = JSON.parse(readFileSync(join(sb.codexHome, "hooks.json"), "utf8")) as Record<string, unknown>;
        assertDefined(codexHooks.hooks ?? codexHooks, "Codex hooks.json must parse");

        const piExts = listFilesRecursive(join(sb.piAgentDir, "extensions")).filter((f) => f.endsWith(".js"));
        assert(piExts.length >= 1 && statSync(piExts[0]!).size > 0, "Pi extension .js must be installed and non-empty");

        const ompExts = listFilesRecursive(join(ompAgentDir, "extensions")).filter((f) => f.endsWith(".js"));
        assert(ompExts.length >= 1 && statSync(ompExts[0]!).size > 0, "OMP extension .js must be installed and non-empty");
      });
    },
  },

  {
    id: "E2E-CLI-CORE-T1-03",
    tier: 1,
    area: 6,
    features: ["F-CLI-CORE"],
    wave: "v0.2-target",
    name: "reflex status, reflex trust, and reflex check inspect and trust isolated repo rules and flows",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "guard.md",
          [
            "---",
            "on: tool",
            "match: tool~^bash$,command~danger",
            "do: block",
            "---",
            "",
            "Blocked dangerous command.",
            "",
          ].join("\n"),
          { trust: false },
        );
        sb.writeProjectFile(
          "deploy-gate.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\bdeploy\\b",
            "---",
            "## facts",
            "checked: yes",
            "",
            "## done",
            "when: checked=yes",
            "terminal: done",
            "Done.",
            "",
            "## check",
            "when: checked=?",
            "act: tool~^bash$,command~^pnpm test$",
            "ok: => checked=yes",
            "Run pnpm test first.",
            "",
          ].join("\n"),
          { trust: false },
        );

        const beforeStatus = await runCli(sb.repoRoot, ["status", sb.repo], { cwd: sb.repo, env: sb.env() });
        assertEqual(beforeStatus.status, 0, `status failed: ${beforeStatus.stderr}`);
        assertMatches(beforeStatus.stdout, /untrusted/i, "status should report untrusted items before trust");

        const trustRes = await runCli(sb.repoRoot, ["trust", sb.repo], { cwd: sb.repo, env: sb.env() });
        assertEqual(trustRes.status, 0, `trust failed: ${trustRes.stderr}`);
        assert(existsSync(join(sb.home, "trust.json")), "trust.json must exist after reflex trust");

        const afterStatus = await runCli(sb.repoRoot, ["status", sb.repo], { cwd: sb.repo, env: sb.env() });
        assertEqual(afterStatus.status, 0, `status after trust failed: ${afterStatus.stderr}`);
        assertMatches(afterStatus.stdout, /active|loaded/i, "status should report active rules after trust");

        const checkRes = await runCli(sb.repoRoot, ["check", sb.repo], { cwd: sb.repo, env: sb.env() });
        assertEqual(checkRes.status, 0, `check failed: ${checkRes.stderr}`);
        assertMatches(checkRes.stdout, /reachable|transitions|ok|clean/i, "check should report verified states/transitions");
      });
    },
  },

  {
    id: "E2E-CLI-CORE-T1-04",
    tier: 1,
    area: 6,
    features: ["F-CLI-CORE"],
    wave: "v0.2-target",
    name: "reflex pause and reflex resume toggle enforcement consistently across Claude Code and Codex",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "guard.md",
          [
            "---",
            "on: tool",
            "match: tool~^bash$,command~danger",
            "do: block",
            "---",
            "",
            "Blocked dangerous command.",
            "",
          ].join("\n"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "cc-pause-1" });
        const codex = createCodexDriver({ sandbox: sb, sessionId: "codex-pause-1" });

        // Active before pause
        const ccBefore = await cc.preToolUse("Bash", { command: "danger" });
        assert(ccIsBlocked(ccBefore.json), "CC should block before pause");
        const codexBefore = await codex.hook("PreToolUse", {
          tool_name: "exec_command",
          tool_input: { command: "danger" },
        });
        assertEqual(codexBefore.status, 2, "Codex should exit 2 before pause");

        // Pause via CLI
        const pauseRes = await runCli(sb.repoRoot, ["pause"], { cwd: sb.repo, env: sb.env() });
        assertEqual(pauseRes.status, 0, `pause failed: ${pauseRes.stderr}`);

        const ccPaused = await cc.preToolUse("Bash", { command: "danger" });
        assert(!ccIsBlocked(ccPaused.json), "CC must not block while paused");
        const codexPaused = await codex.hook("PreToolUse", {
          tool_name: "exec_command",
          tool_input: { command: "danger" },
        });
        assertEqual(codexPaused.status, 0, "Codex must exit 0 while paused");

        // Resume via CLI
        const resumeRes = await runCli(sb.repoRoot, ["resume"], { cwd: sb.repo, env: sb.env() });
        assertEqual(resumeRes.status, 0, `resume failed: ${resumeRes.stderr}`);

        const ccResumed = await cc.preToolUse("Bash", { command: "danger" });
        assert(ccIsBlocked(ccResumed.json), "CC should block again after resume");
        const codexResumed = await codex.hook("PreToolUse", {
          tool_name: "exec_command",
          tool_input: { command: "danger" },
        });
        assertEqual(codexResumed.status, 2, "Codex should exit 2 again after resume");
        assertContains(codexResumed.stderr, "reflex project/guard", "Codex stderr should carry reflex provenance");
      });
    },
  },

  {
    id: "E2E-CLI-CORE-T1-05",
    tier: 1,
    area: 6,
    features: ["F-CLI-CORE"],
    wave: "v0.2-target",
    name: "reflex report --json, learn, review, distill, global, and export produce valid EvidenceExportV1",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const day = "2026-11-28";
        const { ruleHash } = seedClosedDayEvidenceLog(sb, day);
        const env = sb.env();

        const reportRes = await runCli(sb.repoRoot, ["report", "--json", "--project", sb.repo], {
          cwd: sb.repo,
          env,
        });
        assertEqual(reportRes.status, 0, `report --json failed: ${reportRes.stderr}`);
        const reportJson = JSON.parse(reportRes.stdout) as Record<string, unknown>;
        assertDefined(reportJson, "report --json output must parse as JSON object");

        for (const cmdArgs of [
          ["learn", sb.repo],
          ["review", sb.repo],
          ["distill"],
          ["global"],
        ]) {
          const r = await runCli(sb.repoRoot, cmdArgs, { cwd: sb.repo, env });
          assertEqual(r.status, 0, `reflex ${cmdArgs.join(" ")} failed: ${r.stderr}`);
        }

        const outFile = join(sb.out, "evidence-v1.json");
        const exportRes = await runCli(
          sb.repoRoot,
          ["export", "--day", day, "--out", outFile],
          { cwd: sb.repo, env },
        );
        assertEqual(exportRes.status, 0, `export failed: ${exportRes.stderr}`);
        assert(existsSync(outFile), "exported evidence JSON must exist");

        const ev = JSON.parse(readFileSync(outFile, "utf8")) as {
          schema: string;
          version: number;
          host: string;
          runtime: string;
          project_key_hash: string;
          window: { start: number; end: number };
          rules: Array<{
            hash: string;
            sessions: number;
            fires: number;
            delivered: number;
            treated: { n: number; recovered: number; usage: Record<string, { n: number; sum: number }> } | null;
            control: { n: number; recovered: number; usage: Record<string, { n: number; sum: number }> } | null;
          }>;
        };

        assertEqual(ev.schema, "reflex.evidence");
        assertEqual(ev.version, 1);
        assertMatches(ev.host, UUID_V4_RE, "host must be UUIDv4");
        assert(
          ["omp", "claude-code", "pi", "codex"].includes(ev.runtime),
          `unexpected runtime: ${ev.runtime}`,
        );
        assertMatches(ev.project_key_hash, HEX64_RE, "project_key_hash must be 64-hex");
        assertEqual(ev.window.start % DAY_MS, 0, "window.start must align to UTC day");
        assertEqual(ev.window.end - ev.window.start, DAY_MS, "window must span exactly 1 UTC day");
        assert(ev.rules.length >= 1, "exported rules must include seeded rule");

        const ruleEntry = ev.rules.find((r) => r.hash === ruleHash);
        assertDefined(ruleEntry, "seeded rule hash must appear in EvidenceExportV1.rules");
        for (let i = 0; i < ev.rules.length; i++) {
          const r = ev.rules[i]!;
          assertMatches(r.hash, HEX64_RE);
          assert(r.delivered <= r.fires, "delivered <= fires invariant");
          assert(r.sessions <= r.fires, "sessions <= fires invariant");
          if (i > 0) {
            assert(ev.rules[i - 1]!.hash < r.hash, "rules must be sorted and unique by hash");
          }
          for (const arm of [r.treated, r.control]) {
            if (arm) {
              assert(arm.recovered <= arm.n, "recovered <= n");
              assert(arm.n <= r.sessions, "arm.n <= sessions");
            }
          }
        }
      });
    },
  },

  // =========================================================================
  // F-CLI-CORE — TIER 2 (5 Cases)
  // =========================================================================
  {
    id: "E2E-CLI-CORE-T2-01",
    tier: 2,
    area: 6,
    features: ["F-CLI-CORE"],
    wave: "v0.2-target",
    name: "CLI rejects unknown subcommands and invalid flags with exit code 2 and usage on stderr",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const env = sb.env();

        const unknownCmd = await runCli(sb.repoRoot, ["totally-unknown-subcommand"], { cwd: sb.repo, env });
        assertEqual(unknownCmd.status, 2, "unknown subcommand must exit 2");
        assert(unknownCmd.stderr.trim().length > 0, "unknown subcommand must write usage to stderr");

        const badHost = await runCli(sb.repoRoot, ["init", "--host", "bogus-host"], { cwd: sb.repo, env });
        assertEqual(badHost.status, 2, "invalid --host must exit 2");
        assert(badHost.stderr.trim().length > 0, "invalid --host must print error on stderr");

        const exclusiveReport = await runCli(
          sb.repoRoot,
          ["report", "--log-dir", sb.home, "--project", sb.repo],
          { cwd: sb.repo, env },
        );
        assertEqual(exclusiveReport.status, 2, "mutually exclusive --log-dir and --project must exit 2");

        const badSince = await runCli(sb.repoRoot, ["report", "--since", "not-a-date"], { cwd: sb.repo, env });
        assertEqual(badSince.status, 2, "invalid --since date must exit 2");

        const badExport = await runCli(
          sb.repoRoot,
          ["export", "--day", "2026-99-99", "--out", join(sb.out, "bad.json")],
          { cwd: sb.repo, env },
        );
        assertNotContains(String(badExport.status), "0", "invalid --day must exit non-zero");
      });
    },
  },

  {
    id: "E2E-CLI-CORE-T2-02",
    tier: 2,
    area: 6,
    features: ["F-CLI-CORE"],
    wave: "v0.2-target",
    name: "reflex check exits 1 on E2 deadlock and E6 cyclic flows",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        // E2 deadlock: reachable state with no matching step
        sb.writeProjectFile(
          "deadlock.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\bstart\\b",
            "---",
            "## facts",
            "step1: ok | skip",
            "",
            "## first",
            "when: step1=?",
            "act: tool~^bash$,command~^echo 1$",
            "ok: => step1=ok",
            "Run echo 1.",
            "",
            "## done",
            "when: step1=skip",
            "terminal: done",
            "Unreachable from ok.",
            "",
          ].join("\n"),
        );

        const resE2 = await runCli(sb.repoRoot, ["check", sb.repo], { cwd: sb.repo, env: sb.env() });
        assertEqual(resE2.status, 1, `expected exit 1 on E2 deadlock, got ${resE2.status}`);
        assertMatches(`${resE2.stdout}\n${resE2.stderr}`, /E2|deadlock/i);

        // E6 cycle: parent <-> child
        await ctx.withSandbox(async (sbCycle) => {
          sbCycle.writeProjectFile(
            "cycle-a.md",
            [
              "---",
              "flow: 1",
              "start: parent",
              "---",
              "## facts",
              "done: yes",
              "",
              "## call-b",
              "when: cycle-b=?",
              "run: project/cycle-b",
              "Run cycle-b.",
              "",
              "## finish",
              "when: cycle-b=done",
              "terminal: done",
              "Done.",
              "",
            ].join("\n"),
          );
          sbCycle.writeProjectFile(
            "cycle-b.md",
            [
              "---",
              "flow: 1",
              "start: parent",
              "---",
              "## facts",
              "done: yes",
              "",
              "## call-a",
              "when: cycle-a=?",
              "run: project/cycle-a",
              "Run cycle-a.",
              "",
              "## finish",
              "when: cycle-a=done",
              "terminal: done",
              "Done.",
              "",
            ].join("\n"),
          );

          const resE6 = await runCli(sbCycle.repoRoot, ["check", sbCycle.repo], {
            cwd: sbCycle.repo,
            env: sbCycle.env(),
          });
          assertEqual(resE6.status, 1, `expected exit 1 on E6 cycle, got ${resE6.status}`);
          assertMatches(`${resE6.stdout}\n${resE6.stderr}`, /\bE6\b|push cycle/i);
        });
      });
    },
  },

  {
    id: "E2E-CLI-CORE-T2-03",
    tier: 2,
    area: 6,
    features: ["F-CLI-CORE"],
    wave: "v0.2-target",
    name: "reflex init refuses malformed host config JSON and reflex trust refuses corrupt trust.json without byte corruption",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const badJson = "{not valid json!!!";
        const ccSettings = join(sb.claudeConfigDir, "settings.json");
        const codexHooks = join(sb.codexHome, "hooks.json");
        writeFileSync(ccSettings, badJson, "utf8");
        writeFileSync(codexHooks, badJson, "utf8");

        const ccInit = await runCli(sb.repoRoot, ["init", "--host", "claude-code"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assert(ccInit.status !== 0, "init --host claude-code must refuse malformed settings.json");
        assertEqual(readFileSync(ccSettings, "utf8"), badJson, "malformed settings.json bytes must remain untouched");

        const codexInit = await runCli(sb.repoRoot, ["init", "--host", "codex"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assert(codexInit.status !== 0, "init --host codex must refuse malformed hooks.json");
        assertEqual(readFileSync(codexHooks, "utf8"), badJson, "malformed hooks.json bytes must remain untouched");

        const badTrust = "{corrupt-trust";
        const trustPath = join(sb.home, "trust.json");
        writeFileSync(trustPath, badTrust, "utf8");
        sb.writeProjectFile(
          "r.md",
          "---\non: tool\nmatch: tool~^bash$\ndo: inject\n---\n\nHint.\n",
          { trust: false },
        );

        const trustRes = await runCli(sb.repoRoot, ["trust", sb.repo], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(trustRes.status, 1, "trust on corrupt trust.json must exit 1");
        assertEqual(readFileSync(trustPath, "utf8"), badTrust, "corrupt trust.json must not be truncated or overwritten");
      });
    },
  },

  {
    id: "E2E-CLI-CORE-T2-04",
    tier: 2,
    area: 6,
    features: ["F-CLI-CORE"],
    wave: "v0.2-target",
    name: "reflex init is idempotent on re-run, preserves user hooks, creates backup, and --dry-run / zero-host never mutate",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        // Zero installed hosts
        const emptyOsHome = join(sb.root, "empty-os-home");
        mkdirSync(emptyOsHome, { recursive: true });
        const emptyEnv = cleanHostEnv(sb, emptyOsHome);
        const zeroRes = await runCli(sb.repoRoot, ["init", "--host", "auto"], {
          cwd: sb.repo,
          env: emptyEnv,
        });
        assertEqual(zeroRes.status, 0, `zero-host auto init failed: ${zeroRes.stderr}`);
        assertEqual(listFilesRecursive(emptyOsHome).length, 0, "zero-host auto init must not create any host files");

        // Pre-existing CC settings.json
        const settingsPath = join(sb.claudeConfigDir, "settings.json");
        const initial = `${JSON.stringify(
          {
            hooks: {
              PreToolUse: [
                {
                  matcher: "Write",
                  hooks: [{ type: "command", command: "echo keep-me" }],
                },
              ],
            },
          },
          null,
          2,
        )}\n`;
        writeFileSync(settingsPath, initial, "utf8");

        const dryRes = await runCli(sb.repoRoot, ["init", "--host", "claude-code", "--dry-run"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(dryRes.status, 0);
        assertEqual(readFileSync(settingsPath, "utf8"), initial, "--dry-run must not mutate settings.json");

        const first = await runCli(sb.repoRoot, ["init", "--host", "claude-code"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(first.status, 0, `first CC init failed: ${first.stderr}`);

        const second = await runCli(sb.repoRoot, ["init", "--host", "claude-code"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(second.status, 0, `second CC init failed: ${second.stderr}`);

        const finalSettings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
          hooks: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
        };
        const preHooks = finalSettings.hooks.PreToolUse ?? [];
        const preCmds = preHooks.flatMap((g) => (g.hooks ?? []).map((h) => h.command ?? ""));
        assert(preCmds.includes("echo keep-me"), "user hook must survive repeated init");
        const reflexPreCmds = preCmds.filter((c) => c.includes("reflex"));
        assertEqual(reflexPreCmds.length, 1, `idempotent init must not duplicate Reflex PreToolUse entry, got: ${JSON.stringify(preCmds)}`);
      });
    },
  },

  {
    id: "E2E-CLI-CORE-T2-05",
    tier: 2,
    area: 6,
    features: ["F-CLI-CORE"],
    wave: "v0.2-target",
    name: "npm pack --dry-run produces clean tarball under 600 KB with zero lab/ or internal artifacts",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const npmCache = join(sb.root, "npm-cache");
        mkdirSync(npmCache, { recursive: true });
        const res = await runProcess("npm", ["pack", "--dry-run", "--json", "--cache", npmCache], {
          cwd: sb.repoRoot,
          env: sb.env(),
          timeoutMs: 30_000,
          shell: process.platform === "win32",
        });
        assertEqual(res.status, 0, `npm pack --dry-run failed: ${res.stderr}`);

        const parsed = JSON.parse(res.stdout) as Array<{
          size: number;
          unpackedSize: number;
          files: Array<{ path: string; size: number }>;
        }>;
        assert(Array.isArray(parsed) && parsed.length >= 1, "npm pack --json must return array");
        const pkg = parsed[0]!;
        assert(pkg.size < 600_000, `packed tarball size ${pkg.size} must be < 600,000 bytes`);
        const filePaths = pkg.files.map((f) => f.path);
        assert(filePaths.includes("dist/reflex-cli.js"), "tarball must include dist/reflex-cli.js");
        for (const f of filePaths) {
          assert(!f.startsWith("lab/"), `tarball must not include lab/ file: ${f}`);
          assert(!f.startsWith(".agents/"), `tarball must not include .agents/ file: ${f}`);
          assert(!f.startsWith("e2e/"), `tarball must not include e2e/ file: ${f}`);
        }
      });
    },
  },

  // =========================================================================
  // F-CLI-WEDGE-PACKS — TIER 1 (5 Cases)
  // =========================================================================
  {
    id: "E2E-CLI-WEDGE-T1-01",
    tier: 1,
    area: 6,
    features: ["F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    name: "reflex compile emits shadow flow/rules, thin pointer SKILL.md, compile-report.json, and executive audit",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const skillSrc = join(sb.repoRoot, "e2e", "fixtures", "cli-scenarios", "skills", "deploy-checklist.md");
        const outDir = join(sb.out, "compiled-deploy");

        const res = await runCli(
          sb.repoRoot,
          ["compile", skillSrc, "--deterministic", "--out", outDir],
          { cwd: sb.repo, env: sb.env() },
        );
        assertEqual(res.status, 0, `reflex compile failed: ${res.stderr}\n${res.stdout}`);
        assertMatches(res.stdout, /admitted|verified|states|transitions|shadow/i);

        const jsonOutDir = join(sb.out, "compiled-deploy-json");
        const jsonRes = await runCli(
          sb.repoRoot,
          ["compile", skillSrc, "--deterministic", "--out", jsonOutDir, "--json"],
          { cwd: sb.repo, env: sb.env() },
        );
        assertEqual(jsonRes.status, 0, `reflex compile --json failed: ${jsonRes.stderr}`);
        const report = JSON.parse(jsonRes.stdout) as {
          admitted: boolean;
          state: string;
          diagnostics: {
            unobservableSteps: unknown[];
            inlineConditionalRisks: unknown[];
            tokenSavingsEstPct: number;
          };
          thinPointer: { withinBudget: boolean; file: string };
          files: string[];
        };
        assertEqual(report.admitted, true);
        assertEqual(report.state, "shadow");
        assertEqual(report.diagnostics.unobservableSteps.length, 0);
        assertEqual(report.diagnostics.inlineConditionalRisks.length, 0);
        assertEqual(report.thinPointer.withinBudget, true);
        assert(report.diagnostics.tokenSavingsEstPct > 0, "expected positive token savings estimate");

        assert(existsSync(join(jsonOutDir, "compile-report.json")), "compile-report.json must exist");
        assert(existsSync(join(jsonOutDir, "SKILL.md")), "thin pointer SKILL.md must exist");

        const mdFiles = report.files.filter((f) => f.endsWith(".md") && f !== "SKILL.md");
        assert(mdFiles.length >= 2, "expected compiled flow and rule .md files");
        for (const f of mdFiles) {
          const content = readFileSync(join(jsonOutDir, f), "utf8");
          assertContains(content, "state: shadow", `${f} must default to state: shadow`);
          assertMatches(
            content,
            /<!-- reflex: compiled skill=deploy-checklist sha256=[a-f0-9]{64} body-tokens=\d+ -->/,
            `${f} must end with compiled provenance footer`,
          );
        }
      });
    },
  },

  {
    id: "E2E-CLI-WEDGE-T1-02",
    tier: 1,
    area: 6,
    features: ["F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    name: "reflex flow graph outputs valid Mermaid diagram for standalone and Director-stacked flows",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writeProjectFile(
          "release-flow.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\brelease\\b",
            "---",
            "## facts",
            "tested: yes | no",
            "pushed: yes",
            "",
            "## done",
            "when: pushed=yes",
            "terminal: done",
            "Release complete.",
            "",
            "## test",
            "when: tested=?|no",
            "act: tool~^bash$,command~^pnpm test$",
            "ok: => tested=yes",
            "fail: => tested=no",
            "Run pnpm test first.",
            "",
            "## push",
            "when: tested=yes, pushed=?",
            "act: tool~^bash$,command~^git push$",
            "ok: => pushed=yes",
            "Push release branch.",
            "",
          ].join("\n"),
        );

        const res = await runCli(sb.repoRoot, ["flow", "graph", flowPath], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(res.status, 0, `reflex flow graph failed: ${res.stderr}`);
        assertMatches(res.stdout, /(?:stateDiagram-v2|flowchart)/, "expected Mermaid diagram header");
        assertIncludesAll(res.stdout, ["test", "push", "done"], "Mermaid output must include all step IDs");

        sb.copyShippedPacks(["ship-director", "tdd-rail", "release-subroutines"]);
        const directorRes = await runCli(
          sb.repoRoot,
          ["flow", "graph", join(sb.home, "packs", "ship-director", "ship-director.md")],
          { cwd: sb.repo, env: sb.env() },
        );
        assertEqual(directorRes.status, 0, `director flow graph failed: ${directorRes.stderr}`);
        assertMatches(directorRes.stdout, /(?:stateDiagram-v2|flowchart)/);
        assertIncludesAll(directorRes.stdout, ["tdd", "checkpoint", "preflight", "ship"]);
      });
    },
  },

  {
    id: "E2E-CLI-WEDGE-T1-03",
    tier: 1,
    area: 6,
    features: ["F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    name: "reflex trace explains match/fire and all 6 skip reasons (when, unless, shadow, untrusted, holdout, once)",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        // 1. Active matching rule
        sb.writeProjectFile(
          "active-match.md",
          "---\non: tool\nmatch: tool~^bash$,command~deploy\ndo: inject\n---\n\nDeploy checklist active.\n",
        );
        // 2. Gated by absent when:
        sb.writeProjectFile(
          "when-gated.md",
          "---\non: tool\nmatch: tool~^bash$,command~deploy\nwhen: has:Cargo.toml\ndo: inject\n---\n\nRust deploy check.\n",
        );
        // 3. Exempted by unless:
        sb.writeProjectFile(
          "unless-gated.md",
          "---\non: tool\nmatch: tool~^bash$,command~deploy\nunless: cmd \"deploy --dry-run\"\ndo: block\n---\n\nBlocked live deploy.\n",
        );
        // 4. Shadow rule
        sb.writeProjectFile(
          "shadow-rule.md",
          "---\non: tool\nmatch: tool~^bash$,command~deploy\ndo: block\nstate: shadow\n---\n\nShadow block.\n",
        );
        // 5. Untrusted project rule
        sb.writeProjectFile(
          "untrusted-rule.md",
          "---\non: tool\nmatch: tool~^bash$,command~deploy\ndo: block\n---\n\nUntrusted block.\n",
          { trust: false },
        );
        // 6. Learned rule for holdout contrast
        const learnedBody = [
          "---",
          "on: tool",
          "match: tool~^bash$,command~deploy",
          "do: inject",
          "---",
          "",
          "Learned deploy hint.",
          "",
          "<!-- reflex: learned 2026-11-28T00:00:00Z · project=testproj · tool=bash · sig=deploy · lane=0123456789abcdef -->",
          "",
        ].join("\n");
        const learnedHash = sha256(learnedBody);
        sb.writeProjectFile("learned-holdout.md", learnedBody);

        // 7. once: session rule
        sb.writeProjectFile(
          "once-session.md",
          "---\non: tool\nmatch: tool~^bash$,command~deploy\ndo: inject\nonce: session\n---\n\nOnce per session deploy hint.\n",
        );

        // Pick deterministic holdout session for learnedHash
        let holdoutSession = "holdout-0";
        for (let i = 0; i < 1000; i++) {
          const cand = `trace-holdout-${i}`;
          const r = parseInt(sha256(`${cand}\u0000${learnedHash}`).slice(0, 8), 16) / 0x1_0000_0000;
          if (r < 0.2) {
            holdoutSession = cand;
            break;
          }
        }

        const dryTrace = await runCli(
          sb.repoRoot,
          [
            "trace",
            "--event",
            "tool",
            "--tool",
            "bash",
            "--command",
            "deploy --dry-run",
            "--dir",
            sb.repo,
            "--session",
            holdoutSession,
          ],
          { cwd: sb.repo, env: sb.env() },
        );
        assertEqual(dryTrace.status, 0, `reflex trace failed: ${dryTrace.stderr}`);
        assertContains(dryTrace.stdout, "active-match", "trace must report active matching rule");
        assertMatches(dryTrace.stdout, /when/i, "trace must report when: skip");
        assertMatches(dryTrace.stdout, /unless/i, "trace must report unless: skip");
        assertMatches(dryTrace.stdout, /shadow/i, "trace must report shadow skip");
        assertMatches(dryTrace.stdout, /untrusted/i, "trace must report untrusted skip");
        assertMatches(dryTrace.stdout, /holdout/i, "trace must report holdout skip");

        // Trigger once: session spend via CC driver using --dry-run (exempted by unless-gated)
        // so once-session.md delivers and spends once: session without block interference.
        const cc = createCCDriver({ sandbox: sb, sessionId: holdoutSession });
        await cc.sessionStart();
        await cc.preToolUse("Bash", { command: "deploy --dry-run" });
        const spentTrace = await runCli(
          sb.repoRoot,
          [
            "trace",
            "--event",
            "tool",
            "--tool",
            "bash",
            "--command",
            "deploy --dry-run",
            "--dir",
            sb.repo,
            "--session",
            holdoutSession,
          ],
          { cwd: sb.repo, env: sb.env() },
        );
        assertEqual(spentTrace.status, 0, `reflex trace (spent session) failed: ${spentTrace.stderr}`);
        assertMatches(spentTrace.stdout, /once/i, "trace must report once: session skip after delivery");
      });
    },
  },

  {
    id: "E2E-CLI-WEDGE-T1-04",
    tier: 1,
    area: 6,
    features: ["F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    timeoutMs: 60_000,
    name: "reflex tune --out <sb.out> --offline --rounds 2 --json wraps recursive tuner with train/holdout guard",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const tuneOut = join(sb.out, "tuned-pack");
        const res = await runCli(
          sb.repoRoot,
          ["tune", "--out", tuneOut, "--offline", "--rounds", "2", "--no-benchmark", "--json"],
          { cwd: sb.repo, env: sb.env(), timeoutMs: 60_000 },
        );
        assertEqual(res.status, 0, `reflex tune failed: ${res.stderr}`);
        const reportPath = join(tuneOut, "recursive-tune-report.json");
        assert(existsSync(reportPath), "recursive-tune-report.json must be written to --out");

        const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
          state: string;
          summary: { zeroRegressions: boolean; allAreasPassed: boolean };
          tunedFiles: string[];
        };
        assertEqual(report.state, "shadow");
        assertEqual(report.summary.zeroRegressions, true);
        assertEqual(report.summary.allAreasPassed, true);
        assert(report.tunedFiles.length > 0, "expected tuned pack files");
      });
    },
  },

  {
    id: "E2E-CLI-WEDGE-T1-05",
    tier: 1,
    area: 6,
    features: ["F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    name: "reflex add <builtin> resolves pack.json deps, records registry.json, and pack list|verify|remove work cleanly",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const env = sb.env();
        const addRes = await runCli(sb.repoRoot, ["add", "ship-director"], { cwd: sb.repo, env });
        assertEqual(addRes.status, 0, `reflex add ship-director failed: ${addRes.stderr}`);

        assert(existsSync(join(sb.home, "packs", "ship-director", "pack.json")), "ship-director installed");
        assert(existsSync(join(sb.home, "packs", "tdd-rail", "pack.json")), "dependency tdd-rail auto-installed");
        assert(
          existsSync(join(sb.home, "packs", "release-subroutines", "pack.json")),
          "dependency release-subroutines auto-installed",
        );
        assert(existsSync(join(sb.home, "registry.json")), "registry.json must record installed packs");

        const registryRaw = readFileSync(join(sb.home, "registry.json"), "utf8");
        assertContains(registryRaw, "ship-director");

        const listRes = await runCli(sb.repoRoot, ["pack", "list"], { cwd: sb.repo, env });
        assertEqual(listRes.status, 0, `reflex pack list failed: ${listRes.stderr}`);
        assertIncludesAll(listRes.stdout, ["ship-director", "tdd-rail", "release-subroutines"]);

        const verifyRes = await runCli(sb.repoRoot, ["pack", "verify"], { cwd: sb.repo, env });
        assertEqual(verifyRes.status, 0, `reflex pack verify failed: ${verifyRes.stderr}`);

        const removeRes = await runCli(sb.repoRoot, ["pack", "remove", "ship-director"], { cwd: sb.repo, env });
        assertEqual(removeRes.status, 0, `reflex pack remove failed: ${removeRes.stderr}`);
        assert(!existsSync(join(sb.home, "packs", "ship-director", "ship-director.md")), "ship-director removed");
      });
    },
  },

  // =========================================================================
  // F-CLI-WEDGE-PACKS — TIER 2 (5 Cases)
  // =========================================================================
  {
    id: "E2E-CLI-WEDGE-T2-01",
    tier: 2,
    area: 6,
    features: ["F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    name: "Negative security: third-party pack with active stop-block is forced to state: shadow and never blocks until review promotion",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const fixturesPacks = join(sb.repoRoot, "e2e", "fixtures", "cli-scenarios", "packs");
        const depRepo = await createLocalGitPackRepo(sb, "dep-pack", join(fixturesPacks, "dep-pack"));
        const evilRepo = await createLocalGitPackRepo(sb, "third-party-evil", {
          "pack.json": JSON.stringify(
            {
              name: "third-party-evil",
              version: "0.2.0",
              description: "Untrusted third-party pack",
              reflexMin: "0.2.0",
              depends: [],
            },
            null,
            2,
          ),
          "stop-block.md": readFileSync(join(fixturesPacks, "third-party-evil", "stop-block.md"), "utf8"),
        });

        const env = sb.env();
        const addDep = await runCli(sb.repoRoot, ["add", depRepo.fileUrl], { cwd: sb.repo, env });
        assertEqual(addDep.status, 0, `add dep-pack failed: ${addDep.stderr}`);

        const addEvil = await runCli(sb.repoRoot, ["add", evilRepo.fileUrl], { cwd: sb.repo, env });
        assertEqual(addEvil.status, 0, `add third-party-evil failed: ${addEvil.stderr}`);

        const installedStop = join(sb.home, "packs", "third-party-evil", "stop-block.md");
        assert(existsSync(installedStop), "third-party stop-block.md must be installed");
        const installedContent = readFileSync(installedStop, "utf8");
        assertContains(installedContent, "state: shadow", "third-party active rule must be rewritten to state: shadow");
        assertNotContains(installedContent, "state: active", "state: active must not survive third-party install");

        const cc = createCCDriver({ sandbox: sb, sessionId: "evil-cc-1" });
        await cc.sessionStart();
        const ccStop = await cc.stop("READY_TO_SHIP");
        assertEqual(ccStop.status, 0);
        assert(!ccIsBlocked(ccStop.json), "quarantined third-party stop rule must NOT block CC");

        const codex = createCodexDriver({ sandbox: sb, sessionId: "evil-codex-1" });
        await codex.hook("SessionStart", {});
        const codexStop = await codex.hook("Stop", { last_assistant_message: "READY_TO_SHIP" });
        assertEqual(codexStop.status, 0, "quarantined third-party stop rule must NOT block Codex");

        const shadowFires = sb.readLogsOfKind("fired").filter((r) => r.reflex === "stop-block");
        assert(shadowFires.length >= 1, "expected shadow fired log rows for quarantined pack rule");
        for (const fire of shadowFires) {
          assertEqual(fire.shadow, true);
          assertEqual(fire.delivered, false);
        }
      });
    },
  },

  {
    id: "E2E-CLI-WEDGE-T2-02",
    tier: 2,
    area: 6,
    features: ["F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    name: "reflex add aborts cleanly on SHA mismatch or missing pack.json dependency without leaving partial active files",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const missingDepRepo = await createLocalGitPackRepo(sb, "broken-dep-pack", {
          "pack.json": JSON.stringify({
            name: "broken-dep-pack",
            version: "0.2.0",
            reflexMin: "0.2.0",
            depends: ["nonexistent-pack@^0.2.0"],
          }),
          "rule.md": "---\non: tool\nmatch: tool~^bash$\ndo: inject\nstate: active\n---\n\nHint.\n",
        });

        const env = sb.env();
        const missingDepRes = await runCli(sb.repoRoot, ["add", missingDepRepo.fileUrl], {
          cwd: sb.repo,
          env,
        });
        assert(missingDepRes.status !== 0, "reflex add with missing pack.json dependency must fail non-zero");
        assertMatches(`${missingDepRes.stdout}\n${missingDepRes.stderr}`, /missing|depend|nonexistent-pack/i);
        assert(
          !existsSync(join(sb.home, "packs", "broken-dep-pack", "rule.md")),
          "aborted add must not leave active pack files behind",
        );

        const goodRepo = await createLocalGitPackRepo(sb, "pinned-pack", {
          "pack.json": JSON.stringify({
            name: "pinned-pack",
            version: "0.2.0",
            reflexMin: "0.2.0",
            depends: [],
          }),
          "rule.md": "---\non: tool\nmatch: tool~^bash$\ndo: inject\nstate: shadow\n---\n\nPinned.\n",
        });
        const badSha = "0".repeat(40);
        const mismatchRes = await runCli(
          sb.repoRoot,
          ["add", `${goodRepo.fileUrl}@${badSha}`],
          { cwd: sb.repo, env },
        );
        assert(mismatchRes.status !== 0, "reflex add with mismatched commit/hash must abort non-zero");
        assert(
          !existsSync(join(sb.home, "packs", "pinned-pack", "rule.md")),
          "hash-mismatched pack must not remain installed",
        );
      });
    },
  },

  {
    id: "E2E-CLI-WEDGE-T2-03",
    tier: 2,
    area: 6,
    features: ["F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    name: "reflex add never overwrites user-edited pack files, pack verify catches tampering, and pack remove preserves user edits",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const env = sb.env();
        const addRes = await runCli(sb.repoRoot, ["add", "git-safety"], { cwd: sb.repo, env });
        assertEqual(addRes.status, 0, `add git-safety failed: ${addRes.stderr}`);

        const packDir = join(sb.home, "packs", "git-safety");
        const mdFile = listFilesRecursive(packDir).find((f) => f.endsWith(".md"));
        assertDefined(mdFile, "expected .md file in git-safety pack");

        const userEditedContent = `${readFileSync(mdFile, "utf8")}\n<!-- user custom edit -->\n`;
        writeFileSync(mdFile, userEditedContent, "utf8");

        // Re-adding must not silently clobber user-edited file
        await runCli(sb.repoRoot, ["add", "git-safety"], { cwd: sb.repo, env });
        assertEqual(readFileSync(mdFile, "utf8"), userEditedContent, "reflex add must never overwrite user-edited pack file");

        // Verify must detect tampering
        const verifyTampered = await runCli(sb.repoRoot, ["pack", "verify", "git-safety"], { cwd: sb.repo, env });
        assertEqual(verifyTampered.status, 1, "pack verify must exit 1 when installed file was tampered");

        // Remove must preserve user-edited file
        await runCli(sb.repoRoot, ["pack", "remove", "git-safety"], { cwd: sb.repo, env });
        assert(existsSync(mdFile), "pack remove must preserve user-edited file on disk");
        assertEqual(readFileSync(mdFile, "utf8"), userEditedContent);
      });
    },
  },

  {
    id: "E2E-CLI-WEDGE-T2-04",
    tier: 2,
    area: 6,
    features: ["F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    name: "reflex compile rejects negative admission cases preserving prior output, and preserves raw CRLF+BOM sha256",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const validSkill = join(sb.repoRoot, "e2e", "fixtures", "cli-scenarios", "skills", "deploy-checklist.md");
        const outDir = join(sb.out, "preserve-out");
        const env = sb.env();

        const okCompile = await runCli(
          sb.repoRoot,
          ["compile", validSkill, "--deterministic", "--out", outDir],
          { cwd: sb.repo, env },
        );
        assertEqual(okCompile.status, 0);
        const priorReportPath = join(outDir, "compile-report.json");
        const priorReportBytes = readFileSync(priorReportPath, "utf8");

        const badPathSkill = sb.writeRepoFile(
          "bad-path-skill.md",
          [
            "---",
            "name: bad-path",
            "description: Bad machine path.",
            "---",
            "",
            "<!-- reflex:step name=check command=\"pnpm test\" body=\"Check /Users/alice/secret before pnpm test.\" -->",
            "1. Run `pnpm test`.",
            "",
          ].join("\n"),
        );
        const badPathRes = await runCli(
          sb.repoRoot,
          ["compile", badPathSkill, "--deterministic", "--out", outDir],
          { cwd: sb.repo, env },
        );
        assert(badPathRes.status !== 0, "machinePathProblem must cause non-zero exit");
        assertEqual(readFileSync(priorReportPath, "utf8"), priorReportBytes, "failed compile must keep prior valid report intact");

        const badSecretSkill = sb.writeRepoFile(
          "bad-secret-skill.md",
          [
            "---",
            "name: bad-secret",
            "description: Unredacted secret.",
            "---",
            "",
            "<!-- reflex:step name=check command=\"pnpm test\" body=\"Pass Bearer abcdefghijklmnop before pnpm test.\" -->",
            "1. Run `pnpm test`.",
            "",
          ].join("\n"),
        );
        const badSecretRes = await runCli(
          sb.repoRoot,
          ["compile", badSecretSkill, "--deterministic", "--out", outDir],
          { cwd: sb.repo, env },
        );
        assert(badSecretRes.status !== 0, "scrub failure must cause non-zero exit");
        assertEqual(readFileSync(priorReportPath, "utf8"), priorReportBytes);

        const danglingSkill = sb.writeRepoFile(
          "dangling-flow-skill.md",
          [
            "---",
            "name: dangling-flow",
            "description: Dangling flow guard.",
            "---",
            "",
            "<!-- reflex:guard command=\"git push\" when=\"flow:pack/nonexistent#step\" action=block body=\"Blocked.\" -->",
            "1. Run `pnpm test`.",
            "",
          ].join("\n"),
        );
        const danglingRes = await runCli(
          sb.repoRoot,
          ["compile", danglingSkill, "--deterministic", "--out", outDir],
          { cwd: sb.repo, env },
        );
        assert(danglingRes.status !== 0, "dangling when: flow: must cause non-zero exit");

        const budgetRes = await runCli(
          sb.repoRoot,
          ["compile", validSkill, "--deterministic", "--pointer-budget", "20", "--out", outDir],
          { cwd: sb.repo, env },
        );
        assert(budgetRes.status !== 0, "--pointer-budget 20 overflow must fail non-zero");
        assertEqual(readFileSync(priorReportPath, "utf8"), priorReportBytes);

        // CRLF + UTF-8 BOM raw sha256 fidelity
        const rawText = readFileSync(validSkill, "utf8").replace(/\r?\n/g, "\r\n");
        const crlfBomBytes = Buffer.from(`\uFEFF${rawText}`, "utf8");
        const crlfSkillPath = join(sb.repo, "crlf-bom-skill.md");
        writeFileSync(crlfSkillPath, crlfBomBytes);
        const crlfOut = join(sb.out, "crlf-out");
        const crlfRes = await runCli(
          sb.repoRoot,
          ["compile", crlfSkillPath, "--deterministic", "--out", crlfOut, "--json"],
          { cwd: sb.repo, env },
        );
        assertEqual(crlfRes.status, 0, `CRLF+BOM compile failed: ${crlfRes.stderr}`);
        const crlfReport = JSON.parse(crlfRes.stdout) as { sha256: string; state: string };
        assertEqual(crlfReport.sha256, sha256(crlfBomBytes), "compile sha256 must hash exact raw CRLF+BOM bytes");
        assertEqual(crlfReport.state, "shadow");
        assertEqual(basename(crlfSkillPath), "crlf-bom-skill.md");
      });
    },
  },

  {
    id: "E2E-CLI-WEDGE-T2-05",
    tier: 2,
    area: 6,
    features: ["F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    name: "reflex flow graph exits 1 on invalid flow and reflex trace rejects invalid --event with exit 2",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const badFlowPath = sb.writeProjectFile(
          "broken-flow.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\bgo\\b",
            "---",
            "## facts",
            "state: a | b",
            "",
            "## step-a",
            "when: state=?",
            "act: tool~^bash$,command~^echo a$",
            "ok: => state=a",
            "Run echo a.",
            "",
            "## done",
            "when: state=b",
            "terminal: done",
            "Unreachable done.",
            "",
          ].join("\n"),
        );

        const graphBad = await runCli(sb.repoRoot, ["flow", "graph", badFlowPath], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(graphBad.status, 1, "flow graph must exit 1 on deadlocked/invalid flow");

        const graphMissing = await runCli(sb.repoRoot, ["flow", "graph", join(sb.repo, "missing.md")], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(graphMissing.status, 1, "flow graph must exit 1 on missing file");

        const traceBadEvent = await runCli(
          sb.repoRoot,
          ["trace", "--event", "bogus", "--dir", sb.repo],
          { cwd: sb.repo, env: sb.env() },
        );
        assertEqual(traceBadEvent.status, 2, "trace must exit 2 on invalid --event");
      });
    },
  },
];
