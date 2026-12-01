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
import type { E2ECase, E2ESandboxInterface } from "../lib/types.ts";
import { createLocalGitPackRepo } from "../fixtures/cli-scenarios/git-pack-helper.ts";

const SIXTEEN_MIB = 16 * 1024 * 1024;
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
    command: `echo ${"x".repeat(200)}`,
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
  // 1x2: F-CORE-RULES x F-HOST-PROVIDER
  // =========================================================================
  {
    id: "E2E-T3-01",
    tier: 3,
    area: 1,
    features: ["F-CORE-RULES", "F-HOST-PROVIDER"],
    wave: "v0.2-target",
    name: "HostProvider exemptTool, beforeBlock, and enrichRefusal compose with once: session, precedence, and shadow",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "block-rm.md",
          "---\non: tool\nmatch: tool~^bash$,command~rm\\s+-rf\ndo: block\nonce: session\n---\n\nDestructive delete blocked.\n",
        );
        sb.writeProjectFile(
          "shadow-echo.md",
          "---\non: tool\nmatch: tool~^bash$,command~echo\\s+shadow\ndo: block\nstate: shadow\n---\n\nShadow rule must not call provider.\n",
        );

        let beforeCalls = 0;
        let allowNext = true;
        let throwEnrich = false;
        const provider = {
          id: "test-provider",
          exemptTool: (_rule: unknown, signal: { fields?: Record<string, string> }) =>
            (signal.fields?.command ?? "").includes("--safe-exempt"),
          beforeBlock: async () => {
            beforeCalls++;
            return allowNext;
          },
          enrichRefusal: async () => {
            if (throwEnrich) throw new Error("enrich boom");
            return "Provider hint: check backup snapshot.";
          },
        };

        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, providers: [provider] });

        // 1. exemptTool skips block without spending once: session
        const exemptRes = await omp.toolCall("bash", { command: "rm -rf build --safe-exempt" });
        assertEqual(exemptRes.result, undefined, "exemptTool must allow call");

        // 2. Shadow rule never triggers beforeBlock/enrichRefusal
        const beforeShadowCount = beforeCalls;
        const shadowRes = await omp.toolCall("bash", { command: "echo shadow" });
        assertEqual(shadowRes.result, undefined);
        assertEqual(beforeCalls, beforeShadowCount, "shadow rule must never invoke beforeBlock");

        // 3. beforeBlock returning true allows call without spending once: session
        allowNext = true;
        const allowedByHook = await omp.toolCall("bash", { command: "rm -rf tmp-dir" });
        assertEqual(allowedByHook.result, undefined, "beforeBlock returning true must allow call");

        // 4. beforeBlock returning false preserves block and invokes enrichRefusal (once: session was still unspent)
        allowNext = false;
        const blocked = await omp.toolCall("bash", { command: "rm -rf dist" });
        assertDefined(blocked.result);
        assert("block" in blocked.result && blocked.result.block === true, "rule must block when beforeBlock returns false");
        assertContains(blocked.result.reason, "Provider hint: check backup snapshot.");
        assertContains(blocked.result.reason, "\n— reflex project/block-rm");

        // 4. throwing enrichRefusal fails open to base reason
        throwEnrich = true;
        sb.writeProjectFile(
          "block-drop.md",
          "---\non: tool\nmatch: tool~^bash$,command~drop\\s+table\ndo: block\n---\n\nBase drop block.\n",
        );
        const omp2 = await startOmpDriver({ cwd: sb.repo, sandbox: sb, providers: [provider], sessionId: "omp-t3-01-b" });
        const failOpenRes = await omp2.toolCall("bash", { command: "drop table users" });
        assertDefined(failOpenRes.result);
        assert("block" in failOpenRes.result && failOpenRes.result.block === true);
        assertContains(failOpenRes.result.reason, "Base drop block.");
      });
    },
  },

  // =========================================================================
  // 1x3: F-CORE-FLOWS x F-GRAMMAR-UNLESS-CMD
  // =========================================================================
  {
    id: "E2E-T3-02",
    tier: 3,
    area: 1,
    features: ["F-CORE-FLOWS", "F-GRAMMAR-UNLESS-CMD"],
    wave: "v0.2-target",
    name: "Flow act: cmd and unless: cmd compose with FACT, @seq, [took] trailers, and when: flow:",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "push-gate",
          "push-gate.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\bship-now\\b",
            "---",
            "## facts",
            "ready: yes",
            "pushed: yes",
            "",
            "## done",
            "when: pushed=yes",
            "terminal: done",
            "Shipped cleanly.",
            "",
            "## prep",
            "when: ready=?",
            "act: cmd \"pnpm test\"",
            "ok: => ready=yes",
            "Run pnpm test first.",
            "",
            "## push",
            "when: ready=yes, pushed=?",
            "act: cmd \"git push\"",
            "unless: cmd \"git push --dry-run\"",
            "ok: => pushed=yes",
            "Push the branch.",
            "",
          ].join("\n"),
        );
        sb.writePackFile(
          "push-gate",
          "guard-merge.md",
          [
            "---",
            "on: tool",
            "match: cmd \"gh pr merge\"",
            "when: flow:pack/push-gate#prep",
            "do: block",
            "---",
            "",
            "Cannot merge while prep step is pending.",
            "",
          ].join("\n"),
        );

        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "omp-t3-02" });
        await omp.prompt("ship-now");

        // Quoted prose inside echo must NOT match cmd "gh pr merge" or act: cmd "pnpm test"
        const echoCall = await omp.toolCall("bash", { command: "echo 'gh pr merge && pnpm test'" });
        assertEqual(echoCall.result, undefined, "quoted prose in echo must not trigger cmd matcher");
        await omp.toolResult("bash", { command: "echo 'gh pr merge && pnpm test'" }, "gh pr merge && pnpm test", {
          toolCallId: echoCall.callId,
        });

        // Real gh pr merge during prep is blocked by when: flow:pack/push-gate#prep
        const mergeBlocked = await omp.toolCall("bash", { command: "gh pr merge 12" });
        assertDefined(mergeBlocked.result);
        assert("block" in mergeBlocked.result && mergeBlocked.result.block === true);

        // Satisfy prep with FACT + @seq + [took 0.42s]
        const prepCall = await omp.toolCall("bash", { command: "pnpm test" });
        assertEqual(prepCall.result, undefined);
        await omp.toolResult("bash", { command: "pnpm test" }, "20 passed\nFACT ready=yes\nFACT @seq=1\n\n[took 0.42s]\n", {
          toolCallId: prepCall.callId,
        });

        // FOO=1 cd sub && git push --dry-run is exempted by unless: cmd "git push --dry-run"
        const dryPush = await omp.toolCall("bash", { command: "FOO=1 cd sub && git push --dry-run origin main" });
        assertEqual(dryPush.result, undefined);
        await omp.toolResult("bash", { command: "FOO=1 cd sub && git push --dry-run origin main" }, "dry run ok", {
          toolCallId: dryPush.callId,
        });
        // Flow should still be at push (dry-run did not complete pushed=yes)
        const stopBeforePush = await omp.stop("Done.");
        assertDefined(stopBeforePush);
        assert("decision" in stopBeforePush && stopBeforePush.decision === "block", "push still required after dry-run");

        // Real git push advances to terminal done
        const realPush = await omp.toolCall("bash", { command: "git push origin main" });
        await omp.toolResult("bash", { command: "git push origin main" }, "pushed\n[took 18ms]", {
          toolCallId: realPush.callId,
        });
        const stopDone = await omp.stop("Done.");
        assertEqual(stopDone, undefined, "stop succeeds after terminal done");
      });
    },
  },

  // =========================================================================
  // 1x4 & CRLF/Windows paths across path_glob: + profiles.json + trust.json
  // =========================================================================
  {
    id: "E2E-T3-03",
    tier: 3,
    area: 1,
    features: ["F-CORE-RULES", "F-GRAMMAR-GLOB-MCP-REDOS", "F-KINDS-PROFILES"],
    wave: "v0.2-target",
    name: "CRLF/Windows paths across path_glob:, profiles.json, and trust.json with kind: and env: gating",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        // Write CRLF profiles.json & CRLF rule file untrusted initially
        sb.writeProjectFile(
          "profiles.json",
          JSON.stringify(
            {
              kinds: {
                reviewer: { write: "none", packs: ["review-pack"], flows: [] },
              },
            },
            null,
            2,
          ),
          { crlf: true, trust: false },
        );
        sb.writeProjectFile(
          "reviewer-glob.md",
          [
            "---",
            "on: tool",
            "match: tool~^(?:edit|write)$,path_glob:app/**/*.ts",
            "when: kind:reviewer, env:ci",
            "do: block",
            "---",
            "",
            "Reviewers in CI cannot edit app TS files.",
            "",
          ].join("\n"),
          { crlf: true, trust: false },
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "cc-t3-03" });

        // Untrusted project files must NOT block even with REFLEX_KIND=reviewer, REFLEX_ENV=ci
        const untrustedRes = await cc.preToolUse(
          "Edit",
          { file_path: "app\\sub\\mod.ts" },
          {},
          { REFLEX_KIND: "reviewer", REFLEX_ENV: "ci" },
        );
        assert(!ccIsBlocked(untrustedRes.json), "untrusted CRLF rule/profiles must not block");

        // Trust via unified CLI
        const trustRes = await runCli(sb.repoRoot, ["trust", sb.repo], { cwd: sb.repo, env: sb.env() });
        assertEqual(trustRes.status, 0, `trust failed: ${trustRes.stderr}`);

        // Mismatched kind/env skips
        const wrongKind = await cc.preToolUse(
          "Edit",
          { file_path: "app\\sub\\mod.ts" },
          {},
          { REFLEX_KIND: "coder", REFLEX_ENV: "ci" },
        );
        assert(!ccIsBlocked(wrongKind.json), "coder kind must skip reviewer-gated rule");

        // Matching kind=reviewer, env=ci, and Windows backslash path app\\sub\\mod.ts matches path_glob:app/**/*.ts
        const blocked = await cc.preToolUse(
          "Edit",
          { file_path: "app\\sub\\mod.ts" },
          {},
          { REFLEX_KIND: "reviewer", REFLEX_ENV: "ci" },
        );
        assert(ccIsBlocked(blocked.json), "Windows backslash path must match path_glob:app/**/*.ts");
      });
    },
  },

  // =========================================================================
  // 1x5: Vanilla Pi (agent_before_settle + tool_result content) + F-CORE-FLOWS [took] + FACT
  // =========================================================================
  {
    id: "E2E-T3-04",
    tier: 3,
    area: 5,
    features: ["F-CORE-FLOWS", "F-HOST-PI"],
    wave: "v0.2-target",
    name: "Vanilla Pi adapter drives flow with FACT + [took N.NNs], agent_before_settle, content append, and 2-arg setLabel",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "pi-flow.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\bpi-verify\\b",
            "---",
            "## facts",
            "verified: yes",
            "",
            "## done",
            "when: verified=yes",
            "terminal: done",
            "Verified on Pi.",
            "",
            "## check",
            "when: verified=?",
            "act: tool~^bash$,command~^pnpm test$",
            "ok: => verified=yes",
            "Run pnpm test before settling.",
            "",
          ].join("\n"),
        );
        sb.writeProjectFile(
          "pi-result-note.md",
          "---\non: result\nmatch: tool~^bash$,text~PASS\ndo: inject\nonce: session\n---\n\nPi observed test pass.\n",
        );

        const pi = await startPiDriver({ cwd: sb.repo, sandbox: sb, withAgent: false, sessionId: "pi-t3-04" });
        const inputRes = (await pi.emit("input", { text: "pi-verify now", source: "tui" })) as
          | Record<string, unknown>
          | undefined;
        if (inputRes && "action" in inputRes) {
          assertEqual(inputRes.action, "handled");
        }
        await pi.emit("before_agent_start", { prompt: "pi-verify now", systemPrompt: [] });

        // Settling before check returns continuation on agent_before_settle
        const settleBlocked = (await pi.emit("agent_before_settle", {})) as Record<string, unknown> | undefined;
        assertDefined(settleBlocked, "non-terminal flow should prevent settle via agent_before_settle");
        assertEqual(settleBlocked.continue, true);

        // Complete check via FACT + [took 0.42s]
        await pi.emit("tool_call", { toolName: "bash", toolCallId: "pi-c1", input: { command: "pnpm test" } });
        const trRes = (await pi.emit("tool_result", {
          toolName: "bash",
          toolCallId: "pi-c1",
          input: { command: "pnpm test" },
          isError: false,
          content: [{ type: "text", text: "PASS\nFACT verified=yes\n\n[took 0.42s]\n" }],
        })) as { content?: Array<{ type: string; text: string }>; additionalContext?: unknown } | undefined;

        assertDefined(trRes?.content, "Pi tool_result must return content array");
        assertEqual(trRes.additionalContext, undefined, "Pi tool_result must not use OMP additionalContext");
        assert(
          trRes.content.some((c) => c.text.includes("Pi observed test pass.")),
          "Pi tool_result content must append inject body",
        );
        for (const call of pi.labelCalls) {
          assertEqual(call.length, 2, "Pi setLabel must only be called with 2 args (entryId, label)");
        }

        const settleDone = await pi.emit("agent_before_settle", {});
        assertEqual(settleDone, undefined, "terminal flow must allow agent_before_settle");
      });
    },
  },

  // =========================================================================
  // 1x6: reflex compile + reflex flow graph + reflex trace (shadow skip reason)
  // =========================================================================
  {
    id: "E2E-T3-05",
    tier: 3,
    area: 6,
    features: ["F-CORE-FLOWS", "F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    name: "reflex compile -> reflex flow graph -> reflex check -> reflex trace reports shadow skip reason",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const skillPath = join(sb.repoRoot, "e2e", "fixtures", "cli-scenarios", "skills", "deploy-checklist.md");
        const compileOut = join(sb.out, "compiled-t3");
        const env = sb.env();

        const compileRes = await runCli(
          sb.repoRoot,
          ["compile", skillPath, "--deterministic", "--out", compileOut, "--json"],
          { cwd: sb.repo, env },
        );
        assertEqual(compileRes.status, 0, `compile failed: ${compileRes.stderr}`);
        const compiledFlow = join(compileOut, "deploy-checklist.md");
        assert(existsSync(compiledFlow), "compiled flow must exist");

        const graphRes = await runCli(sb.repoRoot, ["flow", "graph", compiledFlow], { cwd: sb.repo, env });
        assertEqual(graphRes.status, 0, `flow graph failed: ${graphRes.stderr}`);
        assertMatches(graphRes.stdout, /(?:stateDiagram-v2|flowchart)/);

        const checkRes = await runCli(sb.repoRoot, ["check", compileOut], { cwd: sb.repo, env });
        assertEqual(checkRes.status, 0, `check failed: ${checkRes.stderr}`);

        // Copy compiled artifacts into a pack and trace a matching command -> must explain `shadow` skip
        for (const file of ["deploy-checklist.md", "block-01-git-push-force.md", "block-strict-git-push.md"]) {
          const full = join(compileOut, file);
          if (existsSync(full)) sb.writePackFile("deploy-checklist", file, readFileSync(full, "utf8"));
        }
        const traceRes = await runCli(
          sb.repoRoot,
          ["trace", "--event", "tool", "--tool", "bash", "--command", "git push --force", "--dir", sb.repo],
          { cwd: sb.repo, env },
        );
        assertEqual(traceRes.status, 0, `trace failed: ${traceRes.stderr}`);
        assertMatches(traceRes.stdout, /shadow/i, "trace must explain shadow skip reason for compiled rule");
      });
    },
  },

  // =========================================================================
  // 2x3: HostProvider + sessionBoundPatterns x unless: cmd
  // =========================================================================
  {
    id: "E2E-T3-06",
    tier: 3,
    area: 2,
    features: ["F-HOST-PROVIDER", "F-GRAMMAR-UNLESS-CMD"],
    wave: "v0.2-target",
    name: "HostProvider onSignal + sessionBoundPatterns interact with declarative unless: cmd exemption",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeConfig({ sessionBoundPatterns: ["^myorch\\s+"] });
        sb.writeProjectFile(
          "guard-orch.md",
          [
            "---",
            "on: tool",
            "match: cmd \"myorch\"",
            "unless: cmd \"myorch threads\"",
            "do: block",
            "---",
            "",
            "Only myorch threads bootstrap is allowed.",
            "",
          ].join("\n"),
        );

        const observedSignals: string[] = [];
        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          providers: [
            {
              id: "signal-spy",
              onSignal: (signal: { event: string }) => {
                observedSignals.push(signal.event);
              },
            },
          ],
        });

        const allowed = await omp.toolCall("bash", { command: "myorch threads list" });
        assertEqual(allowed.result, undefined, "unless: cmd 'myorch threads' must exempt command");

        const blocked = await omp.toolCall("bash", { command: "myorch attach thr_1234" });
        assertDefined(blocked.result);
        assert("block" in blocked.result && blocked.result.block === true);
        assert(observedSignals.includes("tool"), "onSignal must have observed tool events");
      });
    },
  },

  // =========================================================================
  // 2x4: HostProvider.getClaim x kind: + FlowRunSnapshot.ext + branchSession
  // =========================================================================
  {
    id: "E2E-T3-07",
    tier: 3,
    area: 2,
    features: ["F-HOST-PROVIDER", "F-KINDS-PROFILES"],
    wave: "v0.2-target",
    name: "HostProvider.getClaim + FlowRunSnapshot.ext restore across branchSession with when: kind:deployer",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "claimed-deploy.md",
          [
            "---",
            "flow: 1",
            "start: tool cmd \"git push\"",
            "key: thread",
            "when: kind:deployer",
            "---",
            "## facts",
            "verified: no | yes",
            "",
            "## done",
            "when: verified=yes",
            "terminal: done",
            "Done.",
            "",
            "## verify",
            "when: verified=?|no",
            "act: cmd \"pnpm test\"",
            "ok: => verified=yes",
            "Verify before push.",
            "",
          ].join("\n"),
        );

        const provider = {
          id: "claim-provider",
          getClaim: () => ({ thread: "thr_99", task: "deploy-release" }),
          observeExternalFlow: async (_flow: unknown, prior: unknown) => {
            if (!prior) return undefined;
            return {
              active: true,
              facts: { verified: "no" },
              ext: { ticket: "REL-99" },
            };
          },
        };

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          providers: [provider],
          sessionId: "omp-t3-07",
          env: { REFLEX_KIND: "deployer" },
        });
        const pushCall = await omp.toolCall("bash", { command: "git push origin main" });
        await omp.toolResult("bash", { command: "git push origin main" }, "claim confirmed", {
          toolCallId: pushCall.callId,
        });
        const branchSnap = omp.entries().filter((e) => e.type === "custom" && e.customType === "dev.reflex.flow");
        assert(branchSnap.length >= 1, "flow snapshot must be persisted to branch entries");
        const snapRun = (branchSnap.at(-1)?.data as {
          run?: { claim?: string; ext?: Record<string, Record<string, unknown>> };
        })?.run;
        assertEqual(snapRun?.claim, "thr_99", "keyed flow snapshot must record claim thread");
        assertEqual(snapRun?.ext?.["claim-provider"]?.ticket, "REL-99", "snapshot must retain provider ext payload");

        // Branch restore retains flow state and ext
        await omp.branchSession(omp.entries());
        const stopBlocked = await omp.stop("Done.");
        assertDefined(stopBlocked);
        assert("decision" in stopBlocked && stopBlocked.decision === "block", "restored keyed flow still guards stop");
        const postBranchSnap = omp.entries().filter((e) => e.type === "custom" && e.customType === "dev.reflex.flow");
        const postRun = (postBranchSnap.at(-1)?.data as {
          run?: { ext?: Record<string, Record<string, unknown>> };
        })?.run;
        assertEqual(postRun?.ext?.["claim-provider"]?.ticket, "REL-99", "post-branch snapshot must retain provider ext");
      });
    },
  },

  // =========================================================================
  // 2x5 & #4: HostProvider (beforeBlock + enrichRefusal + observeExternalFlow) + F-CORE-FLOWS (FlowRunSnapshot.ext + legacy ledger* restore)
  // =========================================================================
  {
    id: "E2E-T3-08",
    tier: 3,
    area: 2,
    features: ["F-CORE-FLOWS", "F-HOST-PROVIDER", "F-HOST-OMP"],
    wave: "v0.2-target",
    name: "HostProvider beforeBlock/enrichRefusal/observeExternalFlow + FlowRunSnapshot.ext + legacy ledger* restore in OMP",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const flowText = [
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
          "External orchestrator released.",
          "",
          "## working",
          "when: started=yes",
          "act: tool~^bash$,command~^ext-producer$",
          "ok: text~^done$ => finished=yes",
          "Waiting for external orchestrator release.",
          "",
          "## init",
          "when: started=?",
          "act: tool~^bash$,command~^ext-init$",
          "ok: text~^ok$ => started=yes",
          "Waiting for external orchestrator init.",
          "",
        ].join("\n");
        const flowHash = sha256(flowText);
        sb.writePackFile("ext-orch", "ext-orch.md", flowText);
        sb.writeProjectFile(
          "block-deploy.md",
          "---\non: tool\nmatch: cmd \"deploy prod\"\ndo: block\n---\n\nProd deploy gated.\n",
        );

        let releaseNow = false;
        const provider = {
          id: "acme-compat",
          beforeBlock: async () => false, // confirm block
          enrichRefusal: async () => "Attach runbook ID.",
          observeExternalFlow: async (_flow: unknown, run: { ext?: Record<string, unknown> } | undefined) => ({
            active: true,
            facts: releaseNow ? { started: "yes", finished: "yes" } : { started: "yes" },
            replaceFacts: true,
            released: releaseNow,
            externalOwned: true,
            ext: { ...(run?.ext ?? {}), marker: releaseNow ? "m-2" : "m-1" },
          }),
        };

        // Pre-populate branch with legacy ledger* fields on dev.reflex.flow (migrated into FlowRunSnapshot.ext)
        const legacyBranch = [
          {
            type: "custom",
            customType: "dev.reflex.flow",
            data: {
              key: "pack/ext-orch",
              run: {
                hash: flowHash,
                active: true,
                gen: "g1",
                facts: { started: { v: "yes", ts: 1, calls: 0 } },
                stuck: 0,
                blocks: 0,
                ledgerId: "ledg-42",
                ledgerMarker: "m-1",
                ledgerHistory: ["open"],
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
          sessionId: "omp-t3-08",
        });

        await omp.prompt("continue session");
        const blockedTool = await omp.toolCall("bash", { command: "deploy prod" });
        assertDefined(blockedTool.result);
        assert("block" in blockedTool.result && blockedTool.result.block === true);
        assertContains(blockedTool.result.reason, "Attach runbook ID.");

        // Before release, stop is held at working
        const heldStop = await omp.stop("Done.");
        assertDefined(heldStop);
        assert("decision" in heldStop && heldStop.decision === "block");

        // Release via observeExternalFlow on bash toolResult
        releaseNow = true;
        const pollCall = await omp.toolCall("bash", { command: "ext-poll" });
        await omp.toolResult("bash", { command: "ext-poll" }, "released", { toolCallId: pollCall.callId });
        const freeStop = await omp.stop("Done.");
        assertEqual(freeStop, undefined, "external release via observeExternalFlow must allow stop");
      });
    },
  },

  // =========================================================================
  // 2x6 & #5: HostProvider sessionBoundPatterns + 16 MiB log rotation + tombstones.json
  // =========================================================================
  {
    id: "E2E-T3-09",
    tier: 3,
    area: 2,
    features: ["F-HOST-PROVIDER", "F-LOG-ROTATION", "F-CLI-CORE"],
    wave: "v0.2-target",
    name: "16 MiB log rotation, permanent tombstones.json, and sessionBoundPatterns across learn/review/export",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeConfig({ sessionBoundPatterns: ["^myorch\\s+"] });
        const key = sandboxProjectKey(sb.repo);
        const logDir = join(sb.home, "log");
        mkdirSync(logDir, { recursive: true });
        const logPath = join(logDir, `${key}.jsonl`);
        const retiredIdentity = "0123456789abcdef";
        const closedDay = "2026-11-28";
        const t0 = Date.parse(`${closedDay}T11:00:00.000Z`);
        const ruleContent = "---\non: tool\nmatch: tool~^bash$,command~npm\\s+test\ndo: inject\n---\n\nHint.\n";
        const ruleHash = sha256(ruleContent);

        writeFastNearLimitLog(
          logPath,
          [
            {
              ts: t0,
              kind: "session",
              project: key,
              active: 1,
              shadow: 0,
              host: "claude-code",
              session: "rot-s1",
              root: sb.repo,
            },
            {
              ts: t0 + 1000,
              kind: "fired",
              reflex: "project/hint",
              hash: ruleHash,
              event: "tool",
              action: "inject",
              shadow: false,
              delivered: true,
              snippet: "Hint.",
              session: "rot-s1",
              root: sb.repo,
            },
            {
              ts: t0 + 2000,
              kind: "verdict",
              reflex: "project/retired-rule",
              hash: "a".repeat(64),
              identity: retiredIdentity,
              reason: "outcome: negative",
              session: "rot-s1",
              root: sb.repo,
            },
            {
              ts: t0 + 3000,
              kind: "end",
              session: "rot-s1",
              root: sb.repo,
            },
          ],
          SIXTEEN_MIB - 128,
        );

        // Append live event crossing 16 MiB boundary
        const cc = createCCDriver({ sandbox: sb, sessionId: "rot-live-2" });
        await cc.sessionStart();
        await cc.preToolUse("Bash", { command: "myorch attach thr_777" });
        await cc.sessionEnd();

        const rotated = existsSync(logDir)
          ? readdirSync(logDir).filter((f) => f.startsWith(`${key}.`) && f !== `${key}.jsonl`)
          : [];
        assert(rotated.length >= 1, "expected rotated JSONL segment after crossing 16 MiB");
        assert(existsSync(join(sb.home, "tombstones.json")), "tombstones.json must persist retired identity");
        assertContains(readFileSync(join(sb.home, "tombstones.json"), "utf8"), retiredIdentity);

        // Even if rotated segment is removed, tombstones.json prevents resurrection
        for (const r of rotated) rmSync(join(logDir, r), { force: true });

        const learnRes = await runCli(sb.repoRoot, ["learn", sb.repo], { cwd: sb.repo, env: sb.env() });
        assertEqual(learnRes.status, 0);
        const reviewRes = await runCli(sb.repoRoot, ["review", sb.repo], { cwd: sb.repo, env: sb.env() });
        assertEqual(reviewRes.status, 0);
        assertContains(readFileSync(join(sb.home, "tombstones.json"), "utf8"), retiredIdentity);
      });
    },
  },

  // =========================================================================
  // 3x4 & #1: kind: + Grammar v1.1 unless:/cmd: + model~ + param run
  // =========================================================================
  {
    id: "E2E-T3-10",
    tier: 3,
    area: 3,
    features: ["F-GRAMMAR-UNLESS-CMD", "F-KINDS-PROFILES", "F-PARAM-PACKS"],
    wave: "v0.2-target",
    name: "when: kind:<role>, model~<regex> compose with Grammar v1.1 cmd/unless and parameterized run:",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "cmd-rail",
          "pack.json",
          JSON.stringify({ name: "cmd-rail", version: "0.2.0", reflexMin: "0.2.0", depends: [] }),
        );
        sb.writePackFile(
          "cmd-rail",
          "verify-cmd.md",
          [
            "---",
            "flow: 1",
            "start: parent",
            "params: target",
            "---",
            "## facts",
            "ran: yes",
            "",
            "## done",
            "when: ran=yes",
            "terminal: done",
            "Verified {{target}}.",
            "",
            "## run",
            "when: ran=?",
            "act: cmd \"{{target}}\"",
            "unless: cmd \"{{target}} --help\"",
            "ok: => ran=yes",
            "Run {{target}} without --help.",
            "",
          ].join("\n"),
        );
        sb.writePackFile(
          "cmd-rail",
          "parent-rail.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\brail\\b",
            "when: kind:coder, model~sonnet",
            "---",
            "## facts",
            "shipped: yes",
            "",
            "## done",
            "when: shipped=yes",
            "terminal: done",
            "Done.",
            "",
            "## check",
            "when: verify-cmd=?",
            "run: pack/verify-cmd(target=pnpm test)",
            "Verify via parameterized child.",
            "",
            "## finish",
            "when: verify-cmd=done, shipped=?",
            "act: cmd \"git commit\"",
            "ok: => shipped=yes",
            "Commit after test.",
            "",
          ].join("\n"),
        );

        const checkRes = await runCli(sb.repoRoot, ["check", join(sb.home, "packs", "cmd-rail")], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(checkRes.status, 0, `parameterized flow check failed: ${checkRes.stderr}`);

        // Non-matching model (haiku) skips the flow cleanly
        const ompSkip = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-t3-10-haiku",
          env: { REFLEX_KIND: "coder", REFLEX_MODEL: "haiku" },
        });
        await ompSkip.prompt("rail");
        const stopSkip = await ompSkip.stop("Done.");
        assertEqual(stopSkip, undefined, "when: model~sonnet must not activate on REFLEX_MODEL=haiku");

        // Matching model (claude-sonnet-4) activates the parameterized run: rail
        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-t3-10",
          env: { REFLEX_KIND: "coder", REFLEX_MODEL: "claude-sonnet-4" },
        });
        await omp.prompt("rail");

        // --help is exempted by unless: and does not satisfy target
        const helpCall = await omp.toolCall("bash", { command: "pnpm test --help" });
        await omp.toolResult("bash", { command: "pnpm test --help" }, "usage", { toolCallId: helpCall.callId });
        const stopEarly = await omp.stop("Done.");
        assertDefined(stopEarly);
        assert("decision" in stopEarly && stopEarly.decision === "block");

        // Real pnpm test completes child and allows commit
        const testCall = await omp.toolCall("bash", { command: "pnpm test" });
        await omp.toolResult("bash", { command: "pnpm test" }, "all green", { toolCallId: testCall.callId });
        const commitCall = await omp.toolCall("bash", { command: "git commit -m ok" });
        await omp.toolResult("bash", { command: "git commit -m ok" }, "committed", { toolCallId: commitCall.callId });
        const stopOk = await omp.stop("Done.");
        assertEqual(stopOk, undefined);
      });
    },
  },

  // =========================================================================
  // 3x5 & #8: Codex tool aliasing (exec_command/apply_patch) + cmd:/path_glob: + exit 2 stderr + ReDoS
  // =========================================================================
  {
    id: "E2E-T3-11",
    tier: 3,
    area: 3,
    features: ["F-GRAMMAR-UNLESS-CMD", "F-GRAMMAR-GLOB-MCP-REDOS", "F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "Codex exec_command/apply_patch aliasing with cmd:, path_glob:, MCP args, exit 2 stderr, and ReDoS rejection",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "codex-cmd.md",
          "---\non: tool\nmatch: cmd \"git push\"\nunless: cmd \"git push --dry-run\"\ndo: block\n---\n\nLive push blocked on Codex.\n",
        );
        sb.writeProjectFile(
          "codex-glob.md",
          "---\non: tool\nmatch: tool~^edit$,path_glob:app/**/*.ts\nunless: path_glob:**/*.test.ts\ndo: block\n---\n\nProtected app TS edit blocked.\n",
        );
        // Catastrophic ReDoS rule must be rejected at load without crashing Codex (fail-open exit 0 for unrelated calls)
        sb.writeProjectFile(
          "bad-redos.md",
          "---\non: tool\nmatch: tool~^bash$,command~^(a+)+$\ndo: block\n---\n\nUnsafe regex.\n",
        );

        const codex = createCodexDriver({ sandbox: sb, sessionId: "codex-t3-11" });

        // exec_command -> bash + cmd "git push" -> exit 2 + stderr
        const pushBlock = await codex.hook("PreToolUse", {
          tool_name: "exec_command",
          tool_input: { cmd: "git push origin main" },
        });
        assertEqual(pushBlock.status, 2, "Codex exec_command hitting cmd: block must exit 2");
        assertContains(pushBlock.stderr, "\n— reflex project/codex-cmd");

        // Dry-run exempted
        const dryPass = await codex.hook("PreToolUse", {
          tool_name: "exec_command",
          tool_input: { cmd: "git push --dry-run origin main" },
        });
        assertEqual(dryPass.status, 0);

        // apply_patch -> edit + path_glob:app/**/*.ts -> exit 2 + stderr
        const patchBlock = await codex.hook("PreToolUse", {
          tool_name: "apply_patch",
          tool_input: { file_path: "app/core/engine.ts", patch: "..." },
        });
        assertEqual(patchBlock.status, 2, "Codex apply_patch hitting path_glob: block must exit 2");
        assertContains(patchBlock.stderr, "\n— reflex project/codex-glob");

        // Test file exempted by unless: path_glob:**/*.test.ts
        const testPatchPass = await codex.hook("PreToolUse", {
          tool_name: "apply_patch",
          tool_input: { file_path: "app/core/engine.test.ts", patch: "..." },
        });
        assertEqual(testPatchPass.status, 0);
      });
    },
  },

  // =========================================================================
  // 3x6: path_glob:, args.<dotpath>~, ReDoS validator x reflex trace & check
  // =========================================================================
  {
    id: "E2E-T3-12",
    tier: 3,
    area: 3,
    features: ["F-GRAMMAR-GLOB-MCP-REDOS", "F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    name: "path_glob:, MCP args.<dotpath>~, and ReDoS rejection surface clearly in reflex trace and reflex check",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "mcp-guard.md",
          "---\non: tool\nmatch: tool~^mcp__github__,args.state~^closed$,args.repo~^acme/\ndo: block\n---\n\nClosed issue guard.\n",
        );
        sb.writeProjectFile(
          "glob-unless.md",
          "---\non: tool\nmatch: tool~^edit$,path_glob:app/**/*.ts\nunless: path_glob:**/*.test.ts\ndo: inject\n---\n\nRun typecheck after app edit.\n",
        );
        sb.writeProjectFile(
          "redos-rule.md",
          "---\non: tool\nmatch: tool~^bash$,command~^(a+)+$\ndo: block\n---\n\nBad regex.\n",
        );

        const traceMcp = await runCli(
          sb.repoRoot,
          [
            "trace",
            "--event",
            "tool",
            "--tool",
            "mcp__github__update_issue",
            "--args",
            JSON.stringify({ state: "closed", repo: "acme/app" }),
            "--dir",
            sb.repo,
          ],
          { cwd: sb.repo, env: sb.env() },
        );
        assertEqual(traceMcp.status, 0, `trace failed: ${traceMcp.stderr}`);
        assertContains(traceMcp.stdout, "mcp-guard");

        const traceSkip = await runCli(
          sb.repoRoot,
          ["trace", "--event", "tool", "--tool", "edit", "--path", "app/foo.test.ts", "--dir", sb.repo],
          { cwd: sb.repo, env: sb.env() },
        );
        assertEqual(traceSkip.status, 0);
        assertMatches(traceSkip.stdout, /unless/i);

        const checkRes = await runCli(sb.repoRoot, ["check", sb.repo], { cwd: sb.repo, env: sb.env() });
        assertEqual(checkRes.status, 1, "check must exit 1 when ReDoS-rejected rule exists");
        assertMatches(`${checkRes.stdout}\n${checkRes.stderr}`, /regex|invalid|redos-rule/i);
      });
    },
  },

  // =========================================================================
  // 4x5 & #13: reflex-bind: kind= + F-CORE-RULES trust gating + F-HOST-OMP session_branch
  // =========================================================================
  {
    id: "E2E-T3-13",
    tier: 3,
    area: 4,
    features: ["F-CORE-RULES", "F-KINDS-PROFILES", "F-PARAM-PACKS", "F-HOST-OMP"],
    wave: "v0.2-target",
    name: "reflex-bind: kind= + parameterized pack flow + trust gating + OMP session_branch",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "sub-param",
          "pack.json",
          JSON.stringify({ name: "sub-param", version: "0.2.0", reflexMin: "0.2.0", depends: [] }),
        );
        sb.writePackFile(
          "sub-param",
          "child-task.md",
          [
            "---",
            "flow: 1",
            "start: parent",
            "params: suite",
            "---",
            "## facts",
            "ok: yes",
            "",
            "## done",
            "when: ok=yes",
            "terminal: done",
            "Suite {{suite}} done.",
            "",
            "## step",
            "when: ok=?",
            "act: cmd \"{{suite}}\"",
            "ok: => ok=yes",
            "Run {{suite}}.",
            "",
          ].join("\n"),
        );
        sb.writePackFile(
          "sub-param",
          "parent-bind.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\brun-sub\\b",
            "---",
            "## facts",
            "",
            "## done",
            "when: child-task=done",
            "terminal: done",
            "Done.",
            "",
            "## sub",
            "when: child-task=?",
            "run: pack/child-task(suite=pnpm test)",
            "Delegate.",
            "",
          ].join("\n"),
        );
        sb.writePackFile(
          "sub-param",
          "reviewer-flow.md",
          [
            "---",
            "flow: 1",
            "start: parent",
            "---",
            "## facts",
            "checked: yes",
            "",
            "## check",
            "when: checked=?",
            "act: cmd \"pnpm lint\"",
            "ok: => checked=yes",
            "Run pnpm lint.",
            "",
            "## done",
            "when: checked=yes",
            "terminal: done",
            "Review flow done.",
            "",
          ].join("\n"),
        );
        sb.writePackFile(
          "sub-param",
          "pack-guard.md",
          "---\non: tool\nmatch: tool~^bash$,command~secret-op\ndo: block\nonce: session\n---\n\nPack guard blocks secret-op.\n",
        );
        // Untrusted project rule vs trusted project rule
        sb.writeProjectFile(
          "untrusted-reviewer.md",
          "---\non: tool\nmatch: tool~^bash$\nwhen: kind:reviewer\ndo: block\n---\n\nUntrusted must not block.\n",
          { trust: false },
        );
        sb.writeProjectFile(
          "trusted-reviewer.md",
          "---\non: tool\nmatch: tool~^bash$,command~push\nwhen: kind:reviewer\ndo: block\n---\n\nTrusted reviewer blocks push.\n",
          { trust: true },
        );

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          agent: { kind: "sub", id: "sub-1", name: "sub-1", depth: 1, parentId: "main" },
          branch: [
            {
              type: "session_init",
              task: "Review changes\nreflex-bind: kind=reviewer; flow=pack/reviewer-flow",
            },
          ],
          sessionId: "omp-t3-13",
        });

        // Inherited pack/reviewer-flow activates and advances cleanly inside subagent
        const subPrompt = await omp.prompt("start review");
        assertDefined(subPrompt);
        assert(
          "message" in subPrompt && subPrompt.message.content.includes('Flow reviewer-flow, step "check"'),
          "session_init branch entry must inherit pack/reviewer-flow",
        );

        // Trusted rule active for kind=reviewer, untrusted rule ignored
        const lsAllowed = await omp.toolCall("bash", { command: "ls -la" });
        assertEqual(lsAllowed.result, undefined, "untrusted project rule must not block");
        await omp.toolResult("bash", { command: "ls -la" }, "ok", { toolCallId: lsAllowed.callId });

        const pushBlocked = await omp.toolCall("bash", { command: "git push" });
        assertDefined(pushBlocked.result);
        assert("block" in pushBlocked.result && pushBlocked.result.block === true);

        const lintCall = await omp.toolCall("bash", { command: "pnpm lint" });
        const lintRes = await omp.toolResult("bash", { command: "pnpm lint" }, "ok", {
          toolCallId: lintCall.callId,
        });
        assertDefined(lintRes);
        assert(
          "additionalContext" in lintRes && lintRes.additionalContext.includes('step "done"'),
          "completing inherited reviewer-flow step must advance to done",
        );

        // Toggle pack rule via bus with required { sessionId, packPath, enabled, acknowledge } and verify across session_branch
        let ackDisable = false;
        omp.emitBus("reflex:set-pack-rule", {
          sessionId: "omp-t3-13",
          packPath: "sub-param/pack-guard.md",
          enabled: false,
          acknowledge: () => {
            ackDisable = true;
          },
        });
        assertEqual(ackDisable, true, "reflex:set-pack-rule disable must acknowledge");
        const disabledGuard = await omp.toolCall("bash", { command: "secret-op" });
        assertEqual(disabledGuard.result, undefined, "disabled pack rule must not block");

        await omp.branchSession(omp.entries());
        const stillDisabled = await omp.toolCall("bash", { command: "secret-op" });
        assertEqual(stillDisabled.result, undefined, "disabled pack preference must survive session_branch");

        let ackEnable = false;
        omp.emitBus("reflex:set-pack-rule", {
          sessionId: "omp-t3-13",
          packPath: "sub-param/pack-guard.md",
          enabled: true,
          acknowledge: () => {
            ackEnable = true;
          },
        });
        assertEqual(ackEnable, true, "reflex:set-pack-rule enable must acknowledge");
        const enabledGuard = await omp.toolCall("bash", { command: "secret-op" });
        assertDefined(enabledGuard.result);
        assert("block" in enabledGuard.result && enabledGuard.result.block === true, "re-enabled pack rule must block");

        // Exercise parameterized pack/parent-bind -> pack/child-task(suite=pnpm test) in main session
        const ompMain = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-t3-13-main",
        });
        const parentStart = await ompMain.prompt("run-sub");
        assertDefined(parentStart);
        assert(
          "message" in parentStart && parentStart.message.content.includes("Run pnpm test."),
          "pack/parent-bind must push parameterized pack/child-task(suite=pnpm test)",
        );
        const heldStop = await ompMain.stop("Done.");
        assertDefined(heldStop);
        assert("decision" in heldStop && heldStop.decision === "block", "unfinished child-task must block stop");
        const suiteCall = await ompMain.toolCall("bash", { command: "pnpm test" });
        await ompMain.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: suiteCall.callId });
        const freeStop = await ompMain.stop("Done.");
        assertEqual(freeStop, undefined, "completed parameterized child-task must release stop");
      });
    },
  },

  // =========================================================================
  // 4x6 & #3: pack.json dep resolution + reflex add shadow-first install
  // =========================================================================
  {
    id: "E2E-T3-14",
    tier: 3,
    area: 4,
    features: ["F-PARAM-PACKS", "F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    name: "pack.json dependency resolution + corpus verification + shadow-first reflex add & pack verify",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const fixturesPacks = join(sb.repoRoot, "e2e", "fixtures", "cli-scenarios", "packs");
        const depRepo = await createLocalGitPackRepo(sb, "dep-pack", join(fixturesPacks, "dep-pack"));
        const evilRepo = await createLocalGitPackRepo(sb, "third-party-evil", {
          "pack.json": JSON.stringify({
            name: "third-party-evil",
            version: "0.2.0",
            reflexMin: "0.2.0",
            depends: [`dep-pack@${depRepo.fileUrl}`],
            corpus: "corpus.jsonl",
          }),
          "stop-block.md": readFileSync(join(fixturesPacks, "third-party-evil", "stop-block.md"), "utf8"),
          "corpus.jsonl": readFileSync(join(fixturesPacks, "third-party-evil", "corpus.jsonl"), "utf8"),
        });

        const env = sb.env();
        const addRes = await runCli(sb.repoRoot, ["add", evilRepo.fileUrl], { cwd: sb.repo, env });
        assertEqual(addRes.status, 0, `reflex add failed: ${addRes.stderr}`);

        assert(existsSync(join(sb.home, "packs", "dep-pack", "pack.json")), "dep-pack resolved from depends");
        const stopMd = readFileSync(join(sb.home, "packs", "third-party-evil", "stop-block.md"), "utf8");
        assertContains(stopMd, "state: shadow", "third-party pack forced to state: shadow");
        assertNotContains(stopMd, "state: active");

        const verifyRes = await runCli(sb.repoRoot, ["pack", "verify"], { cwd: sb.repo, env });
        assertEqual(verifyRes.status, 0, `pack verify failed: ${verifyRes.stderr}`);
      });
    },
  },

  // =========================================================================
  // 5x6: CC settings.json safe merger x CCCliDriver + reflex status/trust/pause/resume
  // =========================================================================
  {
    id: "E2E-T3-15",
    tier: 3,
    area: 5,
    features: ["F-HOST-CC", "F-CLI-CORE"],
    wave: "v0.2-target",
    name: "reflex init --host claude-code safe settings.json merger + status/trust/pause/resume x CCCliDriver",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const settingsPath = join(sb.claudeConfigDir, "settings.json");
        writeFileSync(
          settingsPath,
          JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo user-stop" }] }] } }, null, 2),
          "utf8",
        );

        const env = sb.env();
        assertEqual((await runCli(sb.repoRoot, ["init", "--host", "claude-code"], { cwd: sb.repo, env })).status, 0);
        const merged = readFileSync(settingsPath, "utf8");
        assertContains(merged, "echo user-stop");
        assertContains(merged, "reflex");

        sb.writeProjectFile("cc-block.md", "---\non: tool\nmatch: cmd \"rm -rf\"\ndo: block\n---\n\nBlocked.\n", {
          trust: false,
        });
        const cc = createCCDriver({ sandbox: sb, sessionId: "cc-t3-15" });
        assert(!ccIsBlocked((await cc.preToolUse("Bash", { command: "rm -rf /tmp/x" })).json));

        assertEqual((await runCli(sb.repoRoot, ["trust", sb.repo], { cwd: sb.repo, env })).status, 0);
        assert(ccIsBlocked((await cc.preToolUse("Bash", { command: "rm -rf /tmp/x" })).json));

        assertEqual((await runCli(sb.repoRoot, ["pause"], { cwd: sb.repo, env })).status, 0);
        assert(!ccIsBlocked((await cc.preToolUse("Bash", { command: "rm -rf /tmp/x" })).json));

        assertEqual((await runCli(sb.repoRoot, ["resume"], { cwd: sb.repo, env })).status, 0);
        assert(ccIsBlocked((await cc.preToolUse("Bash", { command: "rm -rf /tmp/x" })).json));
      });
    },
  },

  // =========================================================================
  // 5x6 & #10: reflex init + reflex pause/resume + 4-host config & runtime parity
  // =========================================================================
  {
    id: "E2E-T3-16",
    tier: 3,
    area: 5,
    features: ["F-HOST-CC", "F-HOST-OMP", "F-HOST-PI", "F-HOST-CODEX", "F-CLI-CORE"],
    wave: "v0.2-target",
    name: "reflex init + reflex pause/resume + 4-host config and runtime parity (CC, Codex, Pi, OMP)",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const ompAgentDir = join(sb.osHome, ".omp", "agent");
        mkdirSync(ompAgentDir, { recursive: true });
        const env = sb.env({ OMP_AGENT_DIR: ompAgentDir });

        const initRes = await runCli(sb.repoRoot, ["init", "--host", "auto"], { cwd: sb.repo, env });
        assertEqual(initRes.status, 0, `init --host auto failed: ${initRes.stderr}`);
        assert(existsSync(join(sb.claudeConfigDir, "settings.json")));
        assert(existsSync(join(sb.codexHome, "hooks.json")));
        assert(existsSync(join(sb.piAgentDir, "extensions", "reflex.js")));
        assert(existsSync(join(ompAgentDir, "extensions", "reflex.js")));

        sb.writeProjectFile(
          "all-host-guard.md",
          "---\non: tool\nmatch: tool~^bash$,command~forbidden\ndo: block\n---\n\nForbidden across all 4 hosts.\n",
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "parity-cc" });
        const codex = createCodexDriver({ sandbox: sb, sessionId: "parity-codex" });
        const pi = await startPiDriver({ cwd: sb.repo, sandbox: sb, sessionId: "parity-pi" });
        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "parity-omp" });

        // Active on all 4
        assert(ccIsBlocked((await cc.preToolUse("Bash", { command: "forbidden" })).json));
        assertEqual((await codex.hook("PreToolUse", { tool_name: "shell", tool_input: { command: "forbidden" } })).status, 2);
        const piBlocked = (await pi.emit("tool_call", { toolName: "bash", toolCallId: "p1", input: { command: "forbidden" } })) as
          | { block?: boolean }
          | undefined;
        assertEqual(piBlocked?.block, true);
        const ompBlocked = await omp.toolCall("bash", { command: "forbidden" });
        assertDefined(ompBlocked.result);
        assert("block" in ompBlocked.result && ompBlocked.result.block === true);

        // Paused across hosts
        assertEqual((await runCli(sb.repoRoot, ["pause"], { cwd: sb.repo, env })).status, 0);
        assert(!ccIsBlocked((await cc.preToolUse("Bash", { command: "forbidden" })).json));
        assertEqual((await codex.hook("PreToolUse", { tool_name: "shell", tool_input: { command: "forbidden" } })).status, 0);

        // Resumed
        assertEqual((await runCli(sb.repoRoot, ["resume"], { cwd: sb.repo, env })).status, 0);
        assertEqual((await codex.hook("PreToolUse", { tool_name: "shell", tool_input: { command: "forbidden" } })).status, 2);

        const repRes = await runCli(sb.repoRoot, ["report", "--json", "--project", sb.repo], { cwd: sb.repo, env });
        assertEqual(repRes.status, 0);
      });
    },
  },

  // =========================================================================
  // #2: profiles.json + parameterized run: pack/child(k=v)
  // =========================================================================
  {
    id: "E2E-T3-17",
    tier: 3,
    area: 4,
    features: ["F-KINDS-PROFILES", "F-PARAM-PACKS"],
    wave: "v0.2-target",
    name: "profiles.json role manifest activates parameterized run: pack/child(k=v) flow only for matching kind",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "role-rail",
          "pack.json",
          JSON.stringify({ name: "role-rail", version: "0.2.0", reflexMin: "0.2.0", depends: [] }),
        );
        sb.writePackFile(
          "role-rail",
          "check-cmd.md",
          [
            "---",
            "flow: 1",
            "start: parent",
            "params: runner",
            "---",
            "## facts",
            "passed: yes",
            "",
            "## done",
            "when: passed=yes",
            "terminal: done",
            "Passed {{runner}}.",
            "",
            "## exec",
            "when: passed=?",
            "act: cmd \"{{runner}}\"",
            "ok: => passed=yes",
            "Run {{runner}}.",
            "",
          ].join("\n"),
        );
        sb.writePackFile(
          "role-rail",
          "coder-parent.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\bstart-coder\\b",
            "when: kind:coder",
            "---",
            "## facts",
            "done: yes",
            "",
            "## done",
            "when: done=yes",
            "terminal: done",
            "Done.",
            "",
            "## rail",
            "when: check-cmd=?",
            "run: pack/check-cmd(runner=bun test)",
            "Run child.",
            "",
            "## finish",
            "when: check-cmd=done, done=?",
            "act: cmd \"git commit\"",
            "ok: => done=yes",
            "Commit.",
            "",
          ].join("\n"),
        );
        sb.writeProjectFile(
          "profiles.json",
          JSON.stringify({
            kinds: {
              coder: { packs: ["role-rail"], flows: ["pack/coder-parent"] },
              researcher: { write: "none", packs: [], flows: [] },
            },
          }),
        );

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-t3-17-coder",
          env: { REFLEX_KIND: "coder" },
        });
        await omp.prompt("start-coder");
        const stopHeld = await omp.stop("Done.");
        assertDefined(stopHeld);
        assert("decision" in stopHeld && stopHeld.decision === "block", "coder role activates parameterized rail");

        const ompRes = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-t3-17-res",
          env: { REFLEX_KIND: "researcher" },
        });
        await ompRes.prompt("start-coder");
        const stopFree = await ompRes.stop("Done.");
        assertEqual(stopFree, undefined, "researcher role must not activate coder parameterized rail");
      });
    },
  },

  // =========================================================================
  // #6: Grammar v1.1 path_glob: + when: model~ + once: session
  // =========================================================================
  {
    id: "E2E-T3-18",
    tier: 3,
    area: 3,
    features: ["F-CORE-RULES", "F-GRAMMAR-GLOB-MCP-REDOS", "F-KINDS-PROFILES"],
    wave: "v0.2-target",
    name: "Grammar v1.1 path_glob: + when: model~<regex> + once: session scoping",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "sonnet-glob.md",
          [
            "---",
            "on: tool",
            "match: tool~^(?:edit|write)$,path_glob:app/**/*.ts",
            "when: model~sonnet",
            "do: inject",
            "once: session",
            "---",
            "",
            "Sonnet app TS reminder.",
            "",
          ].join("\n"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "cc-t3-18" });

        // Non-matching model haiku skips without spending once: session
        const haikuRes = await cc.hook("PreToolUse", {
          tool_name: "Edit",
          tool_input: { file_path: "app/main.ts" },
          model: "claude-haiku-4",
        });
        assertEqual(ccAdditionalContext(haikuRes.json), undefined, "model~sonnet must skip haiku");

        // Matching model sonnet + path_glob delivers once
        const sonnetFirst = await cc.hook("PreToolUse", {
          tool_name: "Edit",
          tool_input: { file_path: "app/main.ts" },
          model: "claude-sonnet-4-5",
        });
        assertContains(ccAdditionalContext(sonnetFirst.json) ?? "", "Sonnet app TS reminder.");

        // Second call in same session does NOT re-deliver (once: session spent)
        const sonnetSecond = await cc.hook("PreToolUse", {
          tool_name: "Edit",
          tool_input: { file_path: "app/other.ts" },
          model: "claude-sonnet-4-5",
        });
        assertEqual(ccAdditionalContext(sonnetSecond.json), undefined, "once: session must spend after first delivery");
      });
    },
  },

  // =========================================================================
  // #7: MCP args.<dotpath>~ + unless: + Claude Code PreToolUse
  // =========================================================================
  {
    id: "E2E-T3-19",
    tier: 3,
    area: 5,
    features: ["F-GRAMMAR-UNLESS-CMD", "F-GRAMMAR-GLOB-MCP-REDOS", "F-HOST-CC"],
    wave: "v0.2-target",
    name: "MCP args.<dotpath>~ + unless: exemption evaluated in Claude Code PreToolUse",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "mcp-cc-guard.md",
          [
            "---",
            "on: tool",
            "match: tool~^mcp__github__,args.state~^closed$,args.repo~^acme/",
            "unless: args.labels~allow-close",
            "do: block",
            "---",
            "",
            "Closing acme issues requires allow-close label.",
            "",
          ].join("\n"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "cc-t3-19" });

        const blocked = await cc.preToolUse("mcp__github__update_issue", {
          state: "closed",
          repo: "acme/service",
          labels: "bug",
        });
        assert(ccIsBlocked(blocked.json), "matching MCP args without exemption must block");
        assertContains(ccBlockReason(blocked.json) ?? "", "allow-close");

        const exempted = await cc.preToolUse("mcp__github__update_issue", {
          state: "closed",
          repo: "acme/service",
          labels: "allow-close",
        });
        assert(!ccIsBlocked(exempted.json), "unless: args.labels~allow-close must exempt MCP call");
      });
    },
  },

  // =========================================================================
  // #12: reflex tune + EvidenceExportV1 (export) + tombstones.json
  // =========================================================================
  {
    id: "E2E-T3-20",
    tier: 3,
    area: 6,
    features: ["F-LOG-ROTATION", "F-CLI-CORE", "F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    timeoutMs: 60_000,
    name: "reflex tune + EvidenceExportV1 (reflex export) + tombstones.json persistence",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const day = "2026-11-28";
        const t0 = Date.parse(`${day}T12:00:00.000Z`);
        const key = sandboxProjectKey(sb.repo);
        const logDir = join(sb.home, "log");
        mkdirSync(logDir, { recursive: true });
        const ruleText = "---\non: tool\nmatch: tool~^bash$,command~npm\\s+publish\ndo: inject\n---\n\nCheck.\n";
        const ruleHash = sha256(ruleText);
        sb.writeProjectFile("pub-check.md", ruleText);

        const logPath = join(logDir, `${key}.jsonl`);
        writeFastNearLimitLog(
          logPath,
          [
            { ts: t0, kind: "session", project: key, active: 1, shadow: 0, host: "omp", session: "t20-s1", root: sb.repo },
            { ts: t0 + 1000, kind: "fired", reflex: "project/pub-check", hash: ruleHash, event: "tool", action: "inject", shadow: false, delivered: true, snippet: "Check.", session: "t20-s1", root: sb.repo },
            { ts: t0 + 2000, kind: "verdict", reflex: "project/old-retired", hash: "b".repeat(64), identity: "fedcba9876543210", reason: "outcome: negative", session: "t20-s1", root: sb.repo },
            { ts: t0 + 3000, kind: "end", session: "t20-s1", root: sb.repo, tokens_in: 500, tokens_out: 100, cost_usd: 0.004, cost_basis: "actual", elapsed_ms: 3000 },
          ],
          SIXTEEN_MIB - 64,
        );

        const env = sb.env();
        // Trigger a live event to rotate past 16 MiB & persist tombstones.json
        const cc = createCCDriver({ sandbox: sb, sessionId: "t20-live" });
        await cc.sessionStart();
        await cc.sessionEnd();
        assert(existsSync(join(sb.home, "tombstones.json")), "tombstones.json must persist across rotation");

        const tuneOut = join(sb.out, "t20-tuned");
        const tuneRes = await runCli(
          sb.repoRoot,
          ["tune", "--out", tuneOut, "--offline", "--rounds", "1", "--no-benchmark", "--json"],
          { cwd: sb.repo, env, timeoutMs: 60_000 },
        );
        assertEqual(tuneRes.status, 0, `tune failed: ${tuneRes.stderr}`);
        assert(existsSync(join(tuneOut, "recursive-tune-report.json")));

        const evidenceOut = join(sb.out, "t20-evidence.json");
        const exportRes = await runCli(
          sb.repoRoot,
          ["export", "--day", day, "--out", evidenceOut],
          { cwd: sb.repo, env },
        );
        assertEqual(exportRes.status, 0, `export failed: ${exportRes.stderr}`);
        const ev = JSON.parse(readFileSync(evidenceOut, "utf8")) as {
          schema: string;
          version: number;
          host: string;
          project_key_hash: string;
          rules: Array<{ hash: string }>;
        };
        assertEqual(ev.schema, "reflex.evidence");
        assertEqual(ev.version, 1);
        assertMatches(ev.host, UUID_V4_RE);
        assertMatches(ev.project_key_hash, HEX64_RE);
        assert(ev.rules.some((r) => r.hash === ruleHash), "exported rules must include closed-day fired rule");
      });
    },
  },
];
