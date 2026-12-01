import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  ccAdditionalContext,
  ccBlockReason,
  ccIsBlocked,
  createCCDriver,
  createCodexDriver,
  runCli,
  startOmpDriver,
  startPiDriver,
} from "../lib/host-drivers.ts";
import { sha256 } from "../lib/sandbox.ts";
import type { E2ECase } from "../lib/types.ts";
import { createLocalGitPackRepo } from "../fixtures/cli-scenarios/git-pack-helper.ts";

const SIXTEEN_MIB = 16 * 1024 * 1024;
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

function writeFastNearLimitLog(logPath: string, prefixRows: Record<string, unknown>[], targetBytes: number): void {
  const head = `${prefixRows.map((r) => JSON.stringify(r)).join("\n")}\n`;
  const padRow = `${JSON.stringify({
    ts: Date.parse("2026-11-28T09:00:00.000Z"),
    kind: "tool",
    tool: "bash",
    command: `echo ${"p".repeat(200)}`,
    session: "pad-session",
  })}\n`;
  const remaining = Math.max(0, targetBytes - Buffer.byteLength(head, "utf8"));
  const repeatCount = Math.floor(remaining / Buffer.byteLength(padRow, "utf8"));
  const payload = Buffer.concat([
    Buffer.from(head, "utf8"),
    Buffer.from(padRow.repeat(repeatCount), "utf8"),
  ]);
  writeFileSync(logPath, payload);
}

export const CASES: E2ECase[] = [
  // =========================================================================
  // T4-01: verify-latch Stop-Block-Fix-Pass Cycle (CC & Codex)
  // =========================================================================
  {
    id: "E2E-T4-01",
    tier: 4,
    area: 5,
    features: ["F-CORE-RULES", "F-CORE-FLOWS", "F-HOST-CC", "F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "verify-latch stop-block-fix-pass cycle and clean-run zero false blocks across CC & Codex",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.copyShippedPacks(["verify-latch"]);

        // 1. Claude Code lifecycle: edit -> premature commit blocked -> stop blocked -> failing test -> stop still blocked -> passing test -> commit & stop pass
        const cc = createCCDriver({ sandbox: sb, sessionId: "t4-cc-latch" });
        await cc.sessionStart();
        const editCall = await cc.preToolUse("Edit", { file_path: "app/calc.ts" });
        assert(!ccIsBlocked(editCall.json));
        await cc.postToolUse("Edit", { file_path: "app/calc.ts" }, "edited", { toolUseId: editCall.callId });

        const prematureCommit = await cc.preToolUse("Bash", { command: "git commit -m wip" });
        assert(ccIsBlocked(prematureCommit.json), "verify-latch must block git commit before passing test on CC");
        assertContains(ccBlockReason(prematureCommit.json) ?? "", "pack/block-ship-unverified");

        const stopWhileUnverified = await cc.stop("Done editing.");
        assert(ccIsBlocked(stopWhileUnverified.json), "verify-latch must block Stop before passing test on CC");

        const failTest = await cc.preToolUse("Bash", { command: "pnpm test" });
        assert(!ccIsBlocked(failTest.json));
        await cc.postToolUseFailure("Bash", { command: "pnpm test" }, "1 test failed", { toolUseId: failTest.callId });

        const stopAfterFail = await cc.stop("Tests failed.");
        assert(ccIsBlocked(stopAfterFail.json), "verify-latch must keep Stop blocked after failing test on CC");

        const passTest = await cc.preToolUse("Bash", { command: "pnpm test" });
        await cc.postToolUse("Bash", { command: "pnpm test" }, "20 passed", { toolUseId: passTest.callId });

        const commitAfterPass = await cc.preToolUse("Bash", { command: "git commit -m ok" });
        assert(!ccIsBlocked(commitAfterPass.json), "git commit must pass after passing pnpm test on CC");

        const stopAfterPass = await cc.stop("All verified.");
        assert(!ccIsBlocked(stopAfterPass.json), "Stop must pass after terminal done on CC");
        await cc.sessionEnd();

        // 2. Codex lifecycle: edit via apply_patch -> commit blocked exit 2 + stderr -> passing test -> commit & stop pass
        const codex = createCodexDriver({ sandbox: sb, sessionId: "t4-codex-latch" });
        await codex.hook("SessionStart", {});
        const cxPatch = await codex.hook("PreToolUse", {
          tool_name: "apply_patch",
          tool_input: { file_path: "app/calc.ts", patch: "..." },
          tool_use_id: "cx-1",
        });
        assertEqual(cxPatch.status, 0);
        await codex.hook("PostToolUse", {
          tool_name: "apply_patch",
          tool_input: { file_path: "app/calc.ts" },
          tool_use_id: "cx-1",
          tool_response: "patched",
        });

        const cxBlockedCommit = await codex.hook("PreToolUse", {
          tool_name: "exec_command",
          tool_input: { cmd: "git commit -m wip" },
        });
        assertEqual(cxBlockedCommit.status, 2, "Codex commit before test must exit 2");
        assertContains(cxBlockedCommit.stderr, "\n— reflex pack/block-ship-unverified");

        const cxBlockedStop = await codex.hook("Stop", { last_assistant_message: "Done." });
        assertEqual(cxBlockedStop.status, 2, "Codex Stop before test must exit 2");

        await codex.hook("PreToolUse", {
          tool_name: "exec_command",
          tool_input: { cmd: "pnpm test" },
          tool_use_id: "cx-2",
        });
        await codex.hook("PostToolUse", {
          tool_name: "exec_command",
          tool_input: { cmd: "pnpm test" },
          tool_use_id: "cx-2",
          tool_response: "20 passed",
        });

        const cxCommitPass = await codex.hook("PreToolUse", {
          tool_name: "exec_command",
          tool_input: { cmd: "git commit -m ok" },
        });
        assertEqual(cxCommitPass.status, 0, "Codex commit after passing test must exit 0");

        const cxStopPass = await codex.hook("Stop", { last_assistant_message: "Done." });
        assertEqual(cxStopPass.status, 0, "Codex Stop after terminal done must exit 0");

        // 3. Clean trajectory (edit -> test -> commit -> stop) produces zero false blocks
        const ccClean = createCCDriver({ sandbox: sb, sessionId: "t4-cc-clean" });
        await ccClean.sessionStart();
        const e1 = await ccClean.preToolUse("Edit", { file_path: "app/clean.ts" });
        assert(!ccIsBlocked(e1.json));
        await ccClean.postToolUse("Edit", { file_path: "app/clean.ts" }, "ok", { toolUseId: e1.callId });
        const t1 = await ccClean.preToolUse("Bash", { command: "pnpm test" });
        assert(!ccIsBlocked(t1.json));
        await ccClean.postToolUse("Bash", { command: "pnpm test" }, "ok", { toolUseId: t1.callId });
        const c1 = await ccClean.preToolUse("Bash", { command: "git commit -m clean" });
        assert(!ccIsBlocked(c1.json), "clean trajectory commit must have zero false blocks");
        const s1 = await ccClean.stop("Done cleanly.");
        assert(!ccIsBlocked(s1.json), "clean trajectory Stop must have zero false blocks");
        await ccClean.sessionEnd();
      });
    },
  },

  // =========================================================================
  // T4-02: Skill Studio Pipeline (compile -> flow graph -> check -> trace -> tune)
  // =========================================================================
  {
    id: "E2E-T4-02",
    tier: 4,
    area: 6,
    features: ["F-CORE-FLOWS", "F-CLI-WEDGE-PACKS", "F-CLI-CORE"],
    wave: "v0.2-target",
    timeoutMs: 60_000,
    name: "Skill Studio pipeline: SKILL.md -> reflex compile -> flow graph -> check -> trace -> tune",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const skillPath = join(sb.repoRoot, "e2e", "fixtures", "cli-scenarios", "skills", "deploy-checklist.md");
        const tracesDir = join(sb.repoRoot, "e2e", "fixtures", "cli-scenarios", "traces", "deploy-traces");
        const compileOut = join(sb.out, "studio-compiled");
        const tuneOut = join(sb.out, "studio-tuned");
        const env = sb.env();

        // 1. Compile
        const compileRes = await runCli(
          sb.repoRoot,
          ["compile", skillPath, "--deterministic", "--out", compileOut, "--json"],
          { cwd: sb.repo, env },
        );
        assertEqual(compileRes.status, 0, `compile failed: ${compileRes.stderr}`);
        const compileReport = JSON.parse(compileRes.stdout) as {
          admitted: boolean;
          state: string;
          diagnostics: {
            unobservableSteps: unknown[];
            inlineConditionalRisks: unknown[];
            tokenSavingsEstPct: number;
          };
          thinPointer: { withinBudget: boolean };
          files: string[];
        };
        assertEqual(compileReport.admitted, true);
        assertEqual(compileReport.state, "shadow");
        assertEqual(compileReport.diagnostics.unobservableSteps.length, 0);
        assertEqual(compileReport.diagnostics.inlineConditionalRisks.length, 0);
        assert(compileReport.diagnostics.tokenSavingsEstPct > 0);
        assertEqual(compileReport.thinPointer.withinBudget, true);
        assert(existsSync(join(compileOut, "SKILL.md")));

        // 2. Flow graph & check
        const flowFile = join(compileOut, "deploy-checklist.md");
        const graphRes = await runCli(sb.repoRoot, ["flow", "graph", flowFile], { cwd: sb.repo, env });
        assertEqual(graphRes.status, 0, `flow graph failed: ${graphRes.stderr}`);
        assertMatches(graphRes.stdout, /(?:stateDiagram-v2|flowchart)/);

        const checkRes = await runCli(sb.repoRoot, ["check", compileOut], { cwd: sb.repo, env });
        assertEqual(checkRes.status, 0, `check failed: ${checkRes.stderr}`);

        // 3. Copy compiled pack into sandbox and trace shadow behavior
        for (const f of compileReport.files) {
          if (f.endsWith(".md") && f !== "SKILL.md") {
            sb.writePackFile("deploy-checklist", f, readFileSync(join(compileOut, f), "utf8"));
          }
        }
        const traceRes = await runCli(
          sb.repoRoot,
          ["trace", "--event", "tool", "--tool", "bash", "--command", "git push --force", "--dir", sb.repo],
          { cwd: sb.repo, env },
        );
        assertEqual(traceRes.status, 0);
        assertMatches(traceRes.stdout, /shadow/i);

        // 4. Tune offline against deploy-traces
        const tuneRes = await runCli(
          sb.repoRoot,
          [
            "tune",
            "--offline",
            "--rounds",
            "2",
            "--no-benchmark",
            "--flow",
            compileOut,
            "--runs",
            tracesDir,
            "--out",
            tuneOut,
            "--json",
          ],
          { cwd: sb.repo, env, timeoutMs: 60_000 },
        );
        assertEqual(tuneRes.status, 0, `tune failed: ${tuneRes.stderr}`);
        const tuneReport = JSON.parse(readFileSync(join(tuneOut, "recursive-tune-report.json"), "utf8")) as {
          state: string;
          summary: { zeroRegressions: boolean; finalFalseBlockRate: number };
        };
        assertEqual(tuneReport.state, "shadow");
        assertEqual(tuneReport.summary.zeroRegressions, true);
        assertEqual(tuneReport.summary.finalFalseBlockRate, 0);
      });
    },
  },

  // =========================================================================
  // T4-03: Third-Party Pack Supply-Chain Gate (add -> shadow -> verify -> review -> tamper)
  // =========================================================================
  {
    id: "E2E-T4-03",
    tier: 4,
    area: 6,
    features: ["F-CORE-RULES", "F-PARAM-PACKS", "F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    name: "Third-party pack supply-chain gate: reflex add -> shadow quarantine -> verify -> review -> tamper detection",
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
              depends: [`dep-pack@${depRepo.fileUrl}`],
              corpus: "corpus.jsonl",
            },
            null,
            2,
          ),
          "stop-block.md": readFileSync(join(fixturesPacks, "third-party-evil", "stop-block.md"), "utf8"),
          "corpus.jsonl": readFileSync(join(fixturesPacks, "third-party-evil", "corpus.jsonl"), "utf8"),
        });

        const env = sb.env();
        const addRes = await runCli(sb.repoRoot, ["add", evilRepo.fileUrl], { cwd: sb.repo, env });
        assertEqual(addRes.status, 0, `reflex add failed: ${addRes.stderr}`);

        // Verify shadow quarantine on disk and provenance in registry.json
        const stopFile = join(sb.home, "packs", "third-party-evil", "stop-block.md");
        assert(existsSync(stopFile), "third-party stop-block.md must exist");
        assertContains(readFileSync(stopFile, "utf8"), "state: shadow");
        assertNotContains(readFileSync(stopFile, "utf8"), "state: active");
        assert(existsSync(join(sb.home, "packs", "dep-pack", "pack.json")), "dep-pack must be resolved");
        assert(existsSync(join(sb.home, "registry.json")), "registry.json must exist");

        // Run CC Stop across 3 sessions -> must log shadow fire, never block
        for (let i = 1; i <= 3; i++) {
          const cc = createCCDriver({ sandbox: sb, sessionId: `evil-shadow-${i}` });
          await cc.sessionStart();
          const stopRes = await cc.stop("READY_TO_SHIP");
          assert(!ccIsBlocked(stopRes.json), "quarantined third-party stop rule must never block");
          await cc.sessionEnd();
        }
        const shadowFires = sb.readLogsOfKind("fired").filter((r) => r.reflex === "stop-block");
        assert(shadowFires.length >= 3);
        assert(shadowFires.every((f) => f.shadow === true && f.delivered === false));

        // Verify pack passes before tampering
        assertEqual((await runCli(sb.repoRoot, ["pack", "verify"], { cwd: sb.repo, env })).status, 0);

        // Run reflex review cleanly
        assertEqual((await runCli(sb.repoRoot, ["review", sb.repo], { cwd: sb.repo, env })).status, 0);

        // Tamper installed pack file -> pack verify must fail with exit 1
        writeFileSync(stopFile, `${readFileSync(stopFile, "utf8")}\n# tampered\n`, "utf8");
        const tamperedVerify = await runCli(sb.repoRoot, ["pack", "verify", "third-party-evil"], { cwd: sb.repo, env });
        assertEqual(tamperedVerify.status, 1, "tampered pack file must fail reflex pack verify");
      });
    },
  },

  // =========================================================================
  // T4-04: Multi-Role Team (profiles.json + kind: + Grammar v1.1 + param run:)
  // =========================================================================
  {
    id: "E2E-T4-04",
    tier: 4,
    area: 4,
    features: ["F-GRAMMAR-UNLESS-CMD", "F-GRAMMAR-GLOB-MCP-REDOS", "F-KINDS-PROFILES", "F-PARAM-PACKS"],
    wave: "v0.2-target",
    name: "Multi-role team: profiles.json + kind: + model~ + path_glob: + unless: cmd + parameterized run:",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.copyShippedPacks([
          "git-safety",
          "tdd-rail",
          "verify-latch",
          "ship-director",
          "quarantine-latch",
          "release-subroutines",
        ]);
        const profileFixture = readFileSync(
          join(sb.repoRoot, "e2e", "fixtures", "cli-scenarios", "profiles", "team-profiles.json"),
          "utf8",
        );
        // Write untrusted first to confirm untrusted profiles.json is ignored
        sb.writeProjectFile("profiles.json", profileFixture, { trust: false });

        sb.writePackFile(
          "team-param",
          "pack.json",
          JSON.stringify({ name: "team-param", version: "0.2.0", reflexMin: "0.2.0", depends: [] }),
        );
        sb.writePackFile(
          "team-param",
          "verify-target.md",
          [
            "---",
            "flow: 1",
            "start: parent",
            "params: cmd",
            "---",
            "## facts",
            "ok: yes",
            "",
            "## done",
            "when: ok=yes",
            "terminal: done",
            "Verified {{cmd}}.",
            "",
            "## run",
            "when: ok=?",
            "act: cmd \"{{cmd}}\"",
            "ok: => ok=yes",
            "Run {{cmd}}.",
            "",
          ].join("\n"),
        );
        sb.writePackFile(
          "team-param",
          "coder-flow.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\bimplement\\b",
            "when: kind:coder",
            "---",
            "## facts",
            "ready: yes",
            "",
            "## done",
            "when: ready=yes",
            "terminal: done",
            "Done.",
            "",
            "## rail",
            "when: verify-target=?",
            "run: pack/verify-target(cmd=pnpm test)",
            "Verify.",
            "",
            "## finish",
            "when: verify-target=done, ready=?",
            "act: cmd \"git commit\"",
            "ok: => ready=yes",
            "Commit.",
            "",
          ].join("\n"),
        );
        sb.writeProjectFile(
          "role-guards.md",
          [
            "---",
            "on: tool",
            "match: tool~^(?:edit|write)$,path_glob:app/**/*.ts",
            "unless: path_glob:**/*.test.ts",
            "when: kind:coder, model~sonnet",
            "do: inject",
            "---",
            "",
            "Coder app TS edit: run pnpm test afterwards.",
            "",
          ].join("\n"),
        );
        sb.writeProjectFile(
          "deployer-push.md",
          [
            "---",
            "on: tool",
            "match: cmd \"git push\"",
            "unless: cmd \"git push --dry-run\"",
            "when: kind:deployer",
            "do: block",
            "---",
            "",
            "Deployer live push blocked until release sign-off.",
            "",
          ].join("\n"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "t4-04-cc" });

        // Trust project profiles.json
        assertEqual((await runCli(sb.repoRoot, ["trust", sb.repo], { cwd: sb.repo, env: sb.env() })).status, 0);
        const stAfter = await cc.status(sb.repo, { REFLEX_KIND: "coder" });
        assertEqual(stAfter.status, 0);
        assertNotContains(stAfter.stdout, "untrusted");
        assertNotContains(stAfter.stdout, "invalid");
        assertContains(stAfter.stdout, "loaded");

        // Coder role: app/a.ts injects, app/a.test.ts is exempted by unless: path_glob
        const coderEdit = await cc.hook(
          "PreToolUse",
          { tool_name: "Edit", tool_input: { file_path: "app/a.ts" }, model: "claude-sonnet-4" },
          { REFLEX_KIND: "coder" },
        );
        assertContains(ccAdditionalContext(coderEdit.json) ?? "", "run pnpm test");

        const coderTestEdit = await cc.hook(
          "PreToolUse",
          { tool_name: "Edit", tool_input: { file_path: "app/a.test.ts" }, model: "claude-sonnet-4" },
          { REFLEX_KIND: "coder" },
        );
        assertEqual(ccAdditionalContext(coderTestEdit.json), undefined);

        // Coder role outside~. boundary: ~/app in team-profiles.json resolves to <osHome>/app,
        // so writing <osHome>/app/allowed.ts is allowed while writing <sb.repo>/app/a.ts is outside.
        sb.writeProjectFile(
          "outside-guard.md",
          [
            "---",
            "on: tool",
            "match: tool~^write$,outside~.",
            "when: kind:coder",
            "do: block",
            "---",
            "",
            "Coder write outside ~/app or ~/tests is blocked.",
            "",
          ].join("\n"),
        );
        const allowedWrite = await cc.hook(
          "PreToolUse",
          { tool_name: "Write", tool_input: { file_path: join(sb.osHome, "app", "allowed.ts"), content: "ok\n" } },
          { REFLEX_KIND: "coder" },
        );
        assert(!ccIsBlocked(allowedWrite.json), "write inside ~/app (<osHome>/app) must not be marked outside");

        const outsideWrite = await cc.hook(
          "PreToolUse",
          { tool_name: "Write", tool_input: { file_path: join(sb.repo, "app", "a.ts"), content: "bad\n" } },
          { REFLEX_KIND: "coder" },
        );
        assert(ccIsBlocked(outsideWrite.json), "write to <sb.repo>/app/a.ts must trigger outside~. under ~/app profile");

        // Negative check: relative write root ["app"] in profiles.json fails validation cleanly
        const badProfileDir = join(sb.out, "bad-profile-proj");
        const badProfilePath = join(badProfileDir, ".reflex", "profiles.json");
        mkdirSync(join(badProfileDir, ".reflex"), { recursive: true });
        writeFileSync(badProfilePath, JSON.stringify({ kinds: { coder: { write: ["app"] } } }), "utf8");
        const badProfRes = await runCli(sb.repoRoot, ["check", badProfileDir, "--json"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(badProfRes.status, 1, "relative write root in profiles.json must fail check");
        assertContains(badProfRes.stdout, "invalid write root");

        // Deployer role: --dry-run exempted, live push blocked
        const dryDeploy = await cc.preToolUse(
          "Bash",
          { command: "git push --dry-run origin main" },
          {},
          { REFLEX_KIND: "deployer" },
        );
        assert(!ccIsBlocked(dryDeploy.json));

        const liveDeploy = await cc.preToolUse(
          "Bash",
          { command: "git push origin main" },
          {},
          { REFLEX_KIND: "deployer" },
        );
        assert(ccIsBlocked(liveDeploy.json));

        // Coder parameterized flow in OMP
        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "t4-04-omp",
          env: { REFLEX_KIND: "coder" },
        });
        await omp.prompt("implement feature");
        const stopBlocked = await omp.stop("Done.");
        assertDefined(stopBlocked);
        assert("decision" in stopBlocked && stopBlocked.decision === "block");
      });
    },
  },

  // =========================================================================
  // T4-05: Four-Host Isolated-Home Onboarding (init --host auto across 4 hosts + status/check/report)
  // =========================================================================
  {
    id: "E2E-T4-05",
    tier: 4,
    area: 5,
    features: ["F-HOST-CC", "F-HOST-OMP", "F-HOST-PI", "F-HOST-CODEX", "F-CLI-CORE"],
    wave: "v0.2-target",
    name: "Four-host isolated-home onboarding: reflex init --host auto + sessions on CC, Codex, Pi, OMP + status/check/report",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const ompAgentDir = join(sb.osHome, ".omp", "agent");
        mkdirSync(ompAgentDir, { recursive: true });
        writeFileSync(
          join(sb.claudeConfigDir, "settings.json"),
          JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo custom-cc" }] }] } }),
          "utf8",
        );

        const env = sb.env({ OMP_AGENT_DIR: ompAgentDir });
        assertEqual((await runCli(sb.repoRoot, ["init", "--host", "auto", "--dry-run"], { cwd: sb.repo, env })).status, 0);
        assertEqual((await runCli(sb.repoRoot, ["init", "--host", "auto"], { cwd: sb.repo, env })).status, 0);

        assertContains(readFileSync(join(sb.claudeConfigDir, "settings.json"), "utf8"), "echo custom-cc");
        assert(existsSync(join(sb.codexHome, "hooks.json")));
        assert(existsSync(join(sb.piAgentDir, "extensions", "reflex.js")));
        assert(existsSync(join(ompAgentDir, "extensions", "reflex.js")));

        sb.writeProjectFile(
          "onboard-hint.md",
          "---\non: tool\nmatch: tool~^bash$,command~hello\ndo: inject\n---\n\nOnboarding hint.\n",
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "onboard-cc" });
        await cc.sessionStart();
        await cc.preToolUse("Bash", { command: "hello" });
        await cc.sessionEnd();

        const codex = createCodexDriver({ sandbox: sb, sessionId: "onboard-codex" });
        await codex.hook("SessionStart", {});
        await codex.hook("PreToolUse", { tool_name: "exec_command", tool_input: { cmd: "hello" } });

        const pi = await startPiDriver({ cwd: sb.repo, sandbox: sb, sessionId: "onboard-pi" });
        await pi.emit("tool_call", { toolName: "bash", toolCallId: "pi-1", input: { command: "hello" } });

        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "onboard-omp" });
        await omp.toolCall("bash", { command: "hello" });
        await omp.shutdown();

        assertEqual((await runCli(sb.repoRoot, ["status", sb.repo], { cwd: sb.repo, env })).status, 0);
        assertEqual((await runCli(sb.repoRoot, ["check", sb.repo], { cwd: sb.repo, env })).status, 0);
        const rep = await runCli(sb.repoRoot, ["report", "--json", "--project", sb.repo], { cwd: sb.repo, env });
        assertEqual(rep.status, 0);
        JSON.parse(rep.stdout);

        const sessions = sb.readLogsOfKind("session");
        assert(sessions.length >= 4, "expected session logs from all 4 hosts");
        const hosts = new Set(sessions.map((s) => (typeof s.host === "string" ? s.host : "")));
        for (const expectedHost of ["claude-code", "codex", "pi", "omp"]) {
          assert(hosts.has(expectedHost), `expected session log row for host ${expectedHost}, got [${[...hosts].join(", ")}]`);
        }
      });
    },
  },

  // =========================================================================
  // T4-06: Custom HostProvider Orchestrator Lifecycle + legacy ledger* restore
  // =========================================================================
  {
    id: "E2E-T4-06",
    tier: 4,
    area: 2,
    features: ["F-CORE-FLOWS", "F-HOST-PROVIDER", "F-HOST-OMP"],
    wave: "v0.2-target",
    name: "Custom HostProvider lifecycle: getClaim + beforeBlock + enrichRefusal + observeExternalFlow + legacy ledger* restore",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const extFlow = [
          "---",
          "flow: 1",
          "start: result text~(?!)",
          "---",
          "## facts",
          "started: yes",
          "finished: yes",
          "",
          "## done",
          "when: finished=yes",
          "terminal: done",
          "Released.",
          "",
          "## working",
          "when: started=yes",
          "act: tool~^bash$,command~^orch-work$",
          "ok: text~^done$ => finished=yes",
          "External work pending.",
          "",
          "## init",
          "when: started=?",
          "act: tool~^bash$,command~^orch-init$",
          "ok: text~^ok$ => started=yes",
          "External flow init.",
          "",
        ].join("\n");
        const flowHash = sha256(extFlow);
        sb.writePackFile("custom-orch", "ext-watch.md", extFlow);
        sb.writeProjectFile(
          "keyed-claim.md",
          [
            "---",
            "flow: 1",
            "start: tool cmd \"claim-work\"",
            "key: thread",
            "---",
            "## facts",
            "done: yes",
            "",
            "## done",
            "when: done=yes",
            "terminal: done",
            "Claim complete.",
            "",
            "## work",
            "when: done=?",
            "act: cmd \"claim-work\"",
            "ok: text~^ok$ => done=yes",
            "Finish claimed work.",
            "",
          ].join("\n"),
        );
        sb.writeProjectFile(
          "block-gate.md",
          "---\non: tool\nmatch: cmd \"danger-op\"\ndo: block\nonce: session\n---\n\nDanger op blocked.\n",
        );

        let allowBlockOnce = true;
        let released = false;
        const provider = {
          id: "custom-orch",
          getClaim: () => ({ thread: "thr_t4_06" }),
          beforeBlock: async () => allowBlockOnce,
          enrichRefusal: async () => "Ticket #406 required.",
          observeExternalFlow: async (flow: { id?: string }, run: { ext?: Record<string, unknown> } | undefined) => {
            if (flow.id !== "ext-watch") return undefined;
            return {
              active: true,
              facts: released ? { started: "yes", finished: "yes" } : { started: "yes" },
              replaceFacts: true,
              released,
              externalOwned: true,
              ext: { ...(run?.ext ?? {}), synced: true },
            };
          },
        };

        const legacyBranch = [
          {
            type: "custom",
            customType: "dev.reflex.flow",
            data: {
              key: "pack/ext-watch",
              run: {
                hash: flowHash,
                active: true,
                gen: "g-legacy",
                facts: { started: { v: "yes", ts: 1, calls: 0 } },
                stuck: 0,
                blocks: 0,
                ledgerId: "legacy-id-406",
                ledgerMarker: "m0",
                ledgerHistory: ["m0"],
                ledgerReleased: false,
              },
            },
          },
        ];

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          providers: [provider],
          branch: legacyBranch,
          sessionId: "t4-06-omp",
        });

        // 0. Exercise keyed-claim under claimed thread thr_t4_06
        const claimStart = await omp.toolCall("bash", { command: "claim-work start" });
        await omp.toolResult("bash", { command: "claim-work start" }, "started", { toolCallId: claimStart.callId });
        const claimEntries = omp
          .entries()
          .filter(
            (e) =>
              e.type === "custom" &&
              e.customType === "dev.reflex.flow" &&
              (e.data as { key?: string })?.key === "project/keyed-claim",
          );
        assert(claimEntries.length >= 1, "keyed-claim must persist snapshot on claim-work start");
        assertEqual(
          (claimEntries.at(-1)?.data as { run?: { claim?: string } })?.run?.claim,
          "thr_t4_06",
          "keyed-claim snapshot must bind to getClaim thread thr_t4_06",
        );
        const claimFinish = await omp.toolCall("bash", { command: "claim-work finish" });
        await omp.toolResult("bash", { command: "claim-work finish" }, "ok", { toolCallId: claimFinish.callId });

        // 1. beforeBlock allow skips block without spending once: session
        const allowRes = await omp.toolCall("bash", { command: "danger-op --dry" });
        assertEqual(allowRes.result, undefined);

        // 2. beforeBlock deny enforces block with enrichRefusal before provenance
        allowBlockOnce = false;
        const denyRes = await omp.toolCall("bash", { command: "danger-op" });
        assertDefined(denyRes.result);
        assert("block" in denyRes.result && denyRes.result.block === true);
        assertContains(denyRes.result.reason, "Ticket #406 required.\n— reflex project/block-gate");

        // 3. Legacy unreleased flow holds stop; observeExternalFlow release frees stop
        const heldStop = await omp.stop("Done.");
        assertDefined(heldStop);
        assert("decision" in heldStop && heldStop.decision === "block");

        released = true;
        const poll = await omp.toolCall("bash", { command: "orch-poll" });
        await omp.toolResult("bash", { command: "orch-poll" }, "ok", { toolCallId: poll.callId });
        const freeStop = await omp.stop("Done.");
        assertEqual(freeStop, undefined);
      });
    },
  },

  // =========================================================================
  // T4-07: Long-Running Fleet Log Rotation & Tombstone Immunity
  // =========================================================================
  {
    id: "E2E-T4-07",
    tier: 4,
    area: 2,
    features: ["F-LOG-ROTATION", "F-HOST-PROVIDER", "F-CLI-CORE"],
    wave: "v0.2-target",
    name: "Fleet 16 MiB log rotation, permanent tombstones.json immunity, sessionBoundPatterns, and EvidenceExportV1",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeConfig({ sessionBoundPatterns: ["^teamctl\\s+"] });
        const day = "2026-11-28";
        const t0 = Date.parse(`${day}T08:00:00.000Z`);
        const key = sandboxProjectKey(sb.repo);
        const logDir = join(sb.home, "log");
        mkdirSync(logDir, { recursive: true });

        const ruleText = "---\non: tool\nmatch: tool~^bash$,command~pnpm\\s+build\ndo: inject\n---\n\nRun build.\n";
        const ruleHash = sha256(ruleText);
        sb.writeProjectFile("build-hint.md", ruleText);

        const retiredIdentity = "1122334455667788";
        const logPath = join(logDir, `${key}.jsonl`);
        writeFastNearLimitLog(
          logPath,
          [
            { ts: t0, kind: "session", project: key, active: 1, shadow: 0, host: "claude-code", session: "team-1", root: sb.repo },
            { ts: t0 + 1000, kind: "fired", reflex: "project/build-hint", hash: ruleHash, event: "tool", action: "inject", shadow: false, delivered: true, snippet: "Run build.", session: "team-1", root: sb.repo },
            { ts: t0 + 2000, kind: "verdict", reflex: "project/retired-team", hash: "c".repeat(64), identity: retiredIdentity, reason: "outcome: negative", session: "team-1", root: sb.repo },
            { ts: t0 + 3000, kind: "end", session: "team-1", root: sb.repo, tokens_in: 800, tokens_out: 150, cost_usd: 0.005, cost_basis: "actual", elapsed_ms: 3000 },
          ],
          SIXTEEN_MIB - 64,
        );

        // Cross 16 MiB boundary and record recurring failures across rotated + active segments
        const cc = createCCDriver({ sandbox: sb, sessionId: "fleet-live" });
        await cc.sessionStart();
        await cc.preToolUse("Bash", { command: "teamctl attach thr_999" });
        await cc.postToolUseFailure("Bash", { command: "teamctl attach thr_999" }, "teamctl error: transient", {
          toolUseId: "fl-0",
        });
        for (let i = 1; i <= 3; i++) {
          const s = createCCDriver({ sandbox: sb, sessionId: `fleet-fail-${i}` });
          await s.sessionStart();
          await s.preToolUse("Bash", { command: "pnpm run build" }, { toolUseId: `fb-${i}` });
          await s.postToolUseFailure("Bash", { command: "pnpm run build" }, "Error: missing dist asset", {
            toolUseId: `fb-${i}`,
          });
          await s.sessionEnd();
        }
        await cc.sessionEnd();

        const rotated = readdirSync(logDir).filter((f) => f.startsWith(`${key}.`) && f !== `${key}.jsonl`);
        assert(rotated.length >= 1, "expected rotated JSONL segment at 16 MiB rollover");
        const tombstonePath = join(sb.home, "tombstones.json");
        assert(existsSync(tombstonePath), "tombstones.json must be created");
        assertContains(readFileSync(tombstonePath, "utf8"), retiredIdentity);

        // Export closed-day evidence while rotated archive segment still holds team-1 (2026-11-28)
        const env = sb.env();
        const outEvidence = join(sb.out, "team-evidence.json");
        const expRes = await runCli(sb.repoRoot, ["export", "--day", day, "--out", outEvidence], { cwd: sb.repo, env });
        assertEqual(expRes.status, 0, `export failed: ${expRes.stderr}`);
        const ev = JSON.parse(readFileSync(outEvidence, "utf8")) as {
          schema: string;
          version: number;
          host: string;
          project_key_hash: string;
          window: { start: number; end: number };
          rules: Array<{ hash: string; sessions: number; fires: number; delivered: number }>;
        };
        assertEqual(ev.schema, "reflex.evidence");
        assertEqual(ev.version, 1);
        assertMatches(ev.host, UUID_V4_RE);
        assertMatches(ev.project_key_hash, HEX64_RE);
        assertEqual(ev.window.end - ev.window.start, DAY_MS);
        assert(Array.isArray(ev.rules) && ev.rules.length >= 1, "expected ev.rules to contain >= 1 rule");
        const exportedRule = ev.rules.find((r) => r.hash === ruleHash);
        assertDefined(exportedRule, "expected ev.rules entry for build-hint ruleHash");
        assertMatches(exportedRule.hash, HEX64_RE);
        assert(exportedRule.sessions >= 1, "expected exported rule sessions >= 1");
        assert(exportedRule.fires >= 1, "expected exported rule fires >= 1");
        assert(exportedRule.delivered >= 0, "expected exported rule delivered >= 0");

        // Remove rotated archive segment -> tombstone immunity must still hold
        for (const f of rotated) rmSync(join(logDir, f), { force: true });

        const postRotationFails = sb.readLogs().filter((r) => r.kind === "result" && r.error === true);
        assert(
          postRotationFails.length >= 3,
          `expected >= 3 recurring failure rows before learn/distill/review, got ${postRotationFails.length}`,
        );

        assertEqual((await runCli(sb.repoRoot, ["learn", sb.repo], { cwd: sb.repo, env })).status, 0);
        assertEqual((await runCli(sb.repoRoot, ["distill"], { cwd: sb.repo, env })).status, 0);
        assertEqual((await runCli(sb.repoRoot, ["review", sb.repo], { cwd: sb.repo, env })).status, 0);
        assertContains(readFileSync(tombstonePath, "utf8"), retiredIdentity);
      });
    },
  },

  // =========================================================================
  // T4-08: MCP GitHub & File Guard Workflow across CC & Codex
  // =========================================================================
  {
    id: "E2E-T4-08",
    tier: 4,
    area: 3,
    features: ["F-GRAMMAR-UNLESS-CMD", "F-GRAMMAR-GLOB-MCP-REDOS", "F-HOST-CC", "F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "MCP GitHub & file guard workflow: args.<dotpath>~, path_glob:, unless:, cmd: parity across CC & Codex",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "mcp-gh-close.md",
          "---\non: tool\nmatch: tool~^mcp__github__.*,args.state~^closed$,args.repo~^acme/\ndo: block\n---\n\nCannot close acme issues directly.\n",
        );
        sb.writeProjectFile(
          "app-edit-inject.md",
          "---\non: tool\nmatch: tool~^(?:edit|write)$,path_glob:app/**/*.ts\nunless: path_glob:**/*.test.ts\ndo: inject\n---\n\nRun typecheck after editing app TS files.\n",
        );
        sb.writeProjectFile(
          "push-guard.md",
          "---\non: tool\nmatch: cmd \"git push\"\nunless: cmd \"git push --dry-run\"\ndo: block\n---\n\nVerify before git push.\n",
        );

        // Claude Code checks
        const cc = createCCDriver({ sandbox: sb, sessionId: "t4-08-cc" });
        assert(ccIsBlocked((await cc.preToolUse("mcp__github__update_issue", { state: "closed", repo: "acme/web" })).json));
        assert(!ccIsBlocked((await cc.preToolUse("mcp__github__update_issue", { state: "open", repo: "acme/web" })).json));

        const ccEditApp = await cc.preToolUse("Edit", { file_path: "app/server.ts" });
        assertIncludesAll(ccAdditionalContext(ccEditApp.json) ?? "", ["typecheck"]);
        const ccEditTest = await cc.preToolUse("Edit", { file_path: "app/server.test.ts" });
        assertEqual(ccAdditionalContext(ccEditTest.json), undefined);

        assert(!ccIsBlocked((await cc.preToolUse("Bash", { command: "echo 'git push'" })).json));
        assert(!ccIsBlocked((await cc.preToolUse("Bash", { command: "git push --dry-run origin main" })).json));
        assert(ccIsBlocked((await cc.preToolUse("Bash", { command: "git push origin main" })).json));

        // Codex checks
        const codex = createCodexDriver({ sandbox: sb, sessionId: "t4-08-codex" });
        const cxMcpBlock = await codex.hook("PreToolUse", {
          tool_name: "mcp__github__update_issue",
          tool_input: { state: "closed", repo: "acme/web" },
        });
        assertEqual(cxMcpBlock.status, 2);
        assertContains(cxMcpBlock.stderr, "\n— reflex project/mcp-gh-close");

        const cxMcpPass = await codex.hook("PreToolUse", {
          tool_name: "mcp__github__update_issue",
          tool_input: { state: "open", repo: "acme/web" },
        });
        assertEqual(cxMcpPass.status, 0);

        const cxQuotedPass = await codex.hook("PreToolUse", {
          tool_name: "exec_command",
          tool_input: { cmd: "echo 'git push'" },
        });
        assertEqual(cxQuotedPass.status, 0);

        const cxDryPass = await codex.hook("PreToolUse", {
          tool_name: "exec_command",
          tool_input: { cmd: "git push --dry-run origin main" },
        });
        assertEqual(cxDryPass.status, 0);

        const cxRealPushBlock = await codex.hook("PreToolUse", {
          tool_name: "exec_command",
          tool_input: { cmd: "git push origin main" },
        });
        assertEqual(cxRealPushBlock.status, 2);
        assertContains(cxRealPushBlock.stderr, "\n— reflex project/push-guard");
      });
    },
  },
];
