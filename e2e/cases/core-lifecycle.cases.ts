import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assert,
  assertContains,
  assertDeepEqual,
  assertDefined,
  assertEqual,
  assertMatches,
  assertNotContains,
} from "../lib/assert.ts";
import {
  ccAdditionalContext,
  ccBlockReason,
  ccIsAsk,
  ccIsBlocked,
  createCCDriver,
  runFlowCheck,
  startOmpDriver,
} from "../lib/host-drivers.ts";
import { sha256 } from "../lib/sandbox.ts";
import type { E2ECase } from "../lib/types.ts";

const EXCLUDED_SOURCE =
  "\\b(?:deploy|publish|merge|release|budget|token|spend|pay|delet|remov|drop|wipe|rm\\b|force|overwrit|truncat|uninstall)|\\$|--hard";
const SHALL_I_LEARNED_MATCH = `^(?![\\s\\S]*(?:${EXCLUDED_SOURCE}))[\\s\\S]*\\b(?:shall i)[^\\n]*(?:\\n\\s*)?$`;

function pickHoldoutAndTreatedSessions(hashes: readonly string[], holdout = 0.2): {
  holdoutSession: string;
  treatedSession: string;
} {
  const ratio = (session: string, hash: string): number =>
    parseInt(sha256(`${session}\u0000${hash}`).slice(0, 8), 16) / 0x1_0000_0000;

  let holdoutSession: string | undefined;
  let treatedSession: string | undefined;
  for (let i = 0; i < 2000 && (!holdoutSession || !treatedSession); i++) {
    const candidate = `holdout-probe-${i}`;
    if (!holdoutSession && hashes.every((h) => ratio(candidate, h) < holdout)) {
      holdoutSession = candidate;
    }
    if (!treatedSession && hashes.every((h) => ratio(candidate, h) >= holdout)) {
      treatedSession = candidate;
    }
  }
  if (!holdoutSession || !treatedSession) {
    throw new Error("Failed to find deterministic holdout and treated session IDs");
  }
  return { holdoutSession, treatedSession };
}

async function startLoopbackJudgeServer(
  handler: (body: Record<string, unknown>) => { status?: number; json: Record<string, unknown> },
): Promise<{ url: string; requests: Record<string, unknown>[]; close: () => Promise<void> }> {
  const requests: Record<string, unknown>[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      requests.push(parsed);
      const reply = handler(parsed);
      res.statusCode = reply.status ?? 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reply.json));
    });
  });

  await new Promise<void>((resolveReady) => {
    server.listen(0, "127.0.0.1", () => resolveReady());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric loopback server port");
  }
  return {
    url: `http://127.0.0.1:${addr.port}/judge`,
    requests,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

export const CASES: E2ECase[] = [
  // =========================================================================
  // F-CORE-RULES — TIER 1 (5 Cases)
  // =========================================================================
  {
    id: "E2E-CORE-R-T1-01",
    tier: 1,
    area: 1,
    features: ["F-CORE-RULES"],
    wave: "shipped",
    name: "Rule frontmatter load, trust hash gating, and block > ask > inject precedence",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const cc = createCCDriver({ sandbox: sb, sessionId: "rules-t1-01" });

        sb.writeProjectFile(
          "r-inject.md",
          [
            "---",
            "on: tool",
            "match: tool~^bash$,command~precedence-check",
            "do: inject",
            "---",
            "Injected guidance for precedence-check.",
          ].join("\n"),
          { trust: false },
        );

        const untrustedStatus = await cc.status();
        assertEqual(untrustedStatus.status, 0);
        assertContains(untrustedStatus.stdout, "1 untrusted");
        assertContains(untrustedStatus.stdout, "0 loaded");

        const beforeTrust = await cc.preToolUse("Bash", { command: "echo precedence-check" });
        assertEqual(beforeTrust.status, 0);
        assertEqual(beforeTrust.json, undefined, "untrusted project rule must not fire");

        const trustRes = await cc.trust();
        assertEqual(trustRes.status, 0);
        assertContains(trustRes.stdout, "trusted 1 file(s)");

        const injectOnly = await cc.preToolUse("Bash", { command: "echo precedence-check" });
        assertEqual(ccIsBlocked(injectOnly.json), false);
        assertEqual(ccIsAsk(injectOnly.json), false);
        assertContains(
          ccAdditionalContext(injectOnly.json) ?? "",
          "Injected guidance for precedence-check.",
        );

        sb.writeProjectFile(
          "r-ask.md",
          [
            "---",
            "on: tool",
            "match: tool~^bash$,command~precedence-check",
            "do: ask",
            "---",
            "Confirm before running precedence-check.",
          ].join("\n"),
          { trust: true },
        );

        const askBeatsInject = await cc.preToolUse("Bash", { command: "echo precedence-check" });
        assertEqual(ccIsAsk(askBeatsInject.json), true, "ask must take precedence over inject");
        assertEqual(ccIsBlocked(askBeatsInject.json), false);
        assertContains(ccBlockReason(askBeatsInject.json) ?? "", "Confirm before running precedence-check.");
        assertEqual(ccAdditionalContext(askBeatsInject.json), undefined);

        // Verify OMP ask behavior before adding block rule: denied ask fails closed; confirmed ask passes
        const ompDeny = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-ask-deny",
          confirm: async () => false,
        });
        const ompDenyRes = await ompDeny.toolCall("bash", { command: "echo precedence-check" });
        assert(ompDenyRes.result && "block" in ompDenyRes.result && ompDenyRes.result.block === true);

        const ompAllow = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-ask-allow",
          confirm: async () => true,
        });
        const ompAllowRes = await ompAllow.toolCall("bash", { command: "echo precedence-check" });
        assert(
          !ompAllowRes.result || !("block" in ompAllowRes.result),
          "confirmed ask must allow tool execution",
        );

        sb.writeProjectFile(
          "r-block.md",
          [
            "---",
            "on: tool",
            "match: tool~^bash$,command~precedence-check",
            "do: block",
            "---",
            "Blocked by precedence-check guard.",
          ].join("\n"),
          { trust: true },
        );

        const blockBeatsAll = await cc.preToolUse("Bash", { command: "echo precedence-check" });
        assertEqual(ccIsBlocked(blockBeatsAll.json), true, "block must beat ask and inject");
        assertEqual(ccIsAsk(blockBeatsAll.json), false);
        assertContains(ccBlockReason(blockBeatsAll.json) ?? "", "Blocked by precedence-check guard.");

        const ompBlock = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-block",
          confirm: async () => true,
        });
        const ompBlockRes = await ompBlock.toolCall("bash", { command: "echo precedence-check" });
        assert(ompBlockRes.result && "block" in ompBlockRes.result && ompBlockRes.result.block === true);
        assertContains(ompBlockRes.result.reason, "Blocked by precedence-check guard.");
      });
    },
  },

  {
    id: "E2E-CORE-R-T1-02",
    tier: 1,
    area: 1,
    features: ["F-CORE-RULES"],
    wave: "shipped",
    name: "state: shadow logs fired (shadow: true, delivered: false) without delivering or blocking",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const cc = createCCDriver({ sandbox: sb, sessionId: "rules-t1-02" });

        sb.writeUserFile(
          "shadow-block.md",
          [
            "---",
            "on: tool",
            "match: tool~^bash$,command~shadow-trigger",
            "do: block",
            "state: shadow",
            "---",
            "Shadow block must never block.",
          ].join("\n"),
        );

        sb.writeUserFile(
          "shadow-inject.md",
          [
            "---",
            "on: prompt",
            "match: shadow-trigger",
            "do: inject",
            "state: shadow",
            "---",
            "SHADOW_SECRET_TEXT",
          ].join("\n"),
        );

        sb.writeUserFile(
          "active-inject.md",
          [
            "---",
            "on: prompt",
            "match: shadow-trigger",
            "do: inject",
            "state: active",
            "---",
            "ACTIVE_VISIBLE_TEXT",
          ].join("\n"),
        );

        const toolRes = await cc.preToolUse("Bash", { command: "echo shadow-trigger" });
        assertEqual(toolRes.status, 0);
        assertEqual(toolRes.json, undefined, "shadow block must not return a hook payload");

        const promptRes = await cc.prompt("please run shadow-trigger");
        assertEqual(promptRes.status, 0);
        const ctxText = ccAdditionalContext(promptRes.json) ?? "";
        assertContains(ctxText, "ACTIVE_VISIBLE_TEXT");
        assertNotContains(ctxText, "SHADOW_SECRET_TEXT");

        const fired = sb.readLogsOfKind("fired");
        const shadowBlkRow = fired.find((r) => r.reflex === "shadow-block");
        assertDefined(shadowBlkRow, "expected fired row for shadow-block");
        assertEqual(shadowBlkRow.shadow, true);
        assertEqual(shadowBlkRow.delivered, false);
        assertEqual(shadowBlkRow.action, "block");

        const shadowInjRow = fired.find((r) => r.reflex === "shadow-inject");
        assertDefined(shadowInjRow, "expected fired row for shadow-inject");
        assertEqual(shadowInjRow.shadow, true);
        assertEqual(shadowInjRow.delivered, false);
        assertEqual(shadowInjRow.action, "inject");

        const activeInjRow = fired.find((r) => r.reflex === "active-inject");
        assertDefined(activeInjRow, "expected fired row for active-inject");
        assertEqual(activeInjRow.shadow, false);
        assertEqual(activeInjRow.delivered, true);
      });
    },
  },

  {
    id: "E2E-CORE-R-T1-03",
    tier: 1,
    area: 1,
    features: ["F-CORE-RULES"],
    wave: "shipped",
    name: "once: turn vs once: session rate-limiting and provenance suffix on block/ask only",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "turn-inj.md",
          [
            "---",
            "on: tool",
            "match: tool~^bash$,command~rate-inj",
            "do: inject",
            "once: turn",
            "---",
            "TURN_INJ_BODY",
          ].join("\n"),
        );

        sb.writeUserFile(
          "sess-inj.md",
          [
            "---",
            "on: tool",
            "match: tool~^bash$,command~rate-sess",
            "do: inject",
            "once: session",
            "---",
            "SESS_INJ_BODY",
          ].join("\n"),
        );

        sb.writeUserFile(
          "turn-blk.md",
          [
            "---",
            "on: tool",
            "match: tool~^bash$,command~rate-blk",
            "do: block",
            "once: turn",
            "---",
            "BLOCK_REASON",
          ].join("\n"),
        );

        sb.writeUserFile(
          "sess-ask.md",
          [
            "---",
            "on: tool",
            "match: tool~^bash$,command~rate-ask",
            "do: ask",
            "once: session",
            "---",
            "ASK_REASON",
          ].join("\n"),
        );

        const cc1 = createCCDriver({ sandbox: sb, sessionId: "rate-sess-1" });

        // once: turn inject fires once per turn, re-arms on PostToolBatch; no provenance suffix
        const t1 = await cc1.preToolUse("Bash", { command: "echo rate-inj" });
        const t1Ctx = ccAdditionalContext(t1.json) ?? "";
        assertEqual(t1Ctx, "TURN_INJ_BODY", "inject must not carry provenance suffix");
        assertNotContains(t1Ctx, "— reflex");

        const t2 = await cc1.preToolUse("Bash", { command: "echo rate-inj" });
        assertEqual(ccAdditionalContext(t2.json), undefined, "once: turn inject must be rate-limited within turn");

        await cc1.postToolBatch();
        const t3 = await cc1.preToolUse("Bash", { command: "echo rate-inj" });
        assertEqual(ccAdditionalContext(t3.json), "TURN_INJ_BODY", "once: turn inject must re-arm after PostToolBatch");

        // once: turn block fires every call in same turn and carries provenance suffix
        const b1 = await cc1.preToolUse("Bash", { command: "echo rate-blk" });
        const b2 = await cc1.preToolUse("Bash", { command: "echo rate-blk" });
        assertEqual(ccIsBlocked(b1.json), true);
        assertEqual(ccIsBlocked(b2.json), true);
        assertEqual(ccBlockReason(b1.json), "BLOCK_REASON\n— reflex user/turn-blk");

        // once: session ask carries provenance suffix and suppresses repeat in same session
        const a1 = await cc1.preToolUse("Bash", { command: "echo rate-ask" });
        assertEqual(ccIsAsk(a1.json), true);
        assertEqual(ccBlockReason(a1.json), "ASK_REASON\n— reflex user/sess-ask");
        const a2 = await cc1.preToolUse("Bash", { command: "echo rate-ask" });
        assertEqual(ccIsAsk(a2.json), false, "once: session ask must be suppressed on 2nd call in same session");
        assertEqual(a2.json, undefined);

        // once: session inject fires once per session, does NOT re-arm on PostToolBatch
        const s1 = await cc1.preToolUse("Bash", { command: "echo rate-sess" });
        assertEqual(ccAdditionalContext(s1.json), "SESS_INJ_BODY");
        await cc1.postToolBatch();
        const s2 = await cc1.preToolUse("Bash", { command: "echo rate-sess" });
        assertEqual(ccAdditionalContext(s2.json), undefined);

        // Fresh session re-arms once: session
        const cc2 = createCCDriver({ sandbox: sb, sessionId: "rate-sess-2" });
        const s3 = await cc2.preToolUse("Bash", { command: "echo rate-sess" });
        assertEqual(ccAdditionalContext(s3.json), "SESS_INJ_BODY");

        // Also verify OMP turn_start re-arming & provenance suffix
        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "omp-rate-1" });
        const ompInj1 = await omp.toolCall("bash", { command: "echo rate-inj" });
        assert(ompInj1.result && "additionalContext" in ompInj1.result);
        assertEqual(ompInj1.result.additionalContext, "TURN_INJ_BODY");
        const ompInj2 = await omp.toolCall("bash", { command: "echo rate-inj" });
        assertEqual(ompInj2.result, undefined);
        await omp.turnStart();
        const ompInj3 = await omp.toolCall("bash", { command: "echo rate-inj" });
        assert(ompInj3.result && "additionalContext" in ompInj3.result);
        assertEqual(ompInj3.result.additionalContext, "TURN_INJ_BODY");

        const ompBlk = await omp.toolCall("bash", { command: "echo rate-blk" });
        assert(ompBlk.result && "block" in ompBlk.result);
        assertEqual(ompBlk.result.reason, "BLOCK_REASON\n— reflex user/turn-blk");
      });
    },
  },

  {
    id: "E2E-CORE-R-T1-04",
    tier: 1,
    area: 1,
    features: ["F-CORE-RULES"],
    wave: "shipped",
    name: "Deterministic 20% holdout arming on learned injects and stop blocks vs treated contrast",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeConfig({ learnedInRepo: true, holdout: 0.2 });

        const learnedInjectPath = sb.writeProjectFile(
          "learned/learned-inj.md",
          [
            "---",
            "on: prompt",
            "match: holdout-probe",
            "do: inject",
            "state: active",
            "---",
            "LEARNED_INJECT_PAYLOAD",
            "<!-- reflex: learned 2026-10-01T00:00:00Z · project=demo · tool=prompt · sig=s1 -->",
          ].join("\n"),
          { trust: true },
        );

        const learnedStopPath = sb.writeProjectFile(
          "learned/learned-stop.md",
          [
            "---",
            "on: stop",
            `match: ${SHALL_I_LEARNED_MATCH}`,
            "do: block",
            "once: session",
            "state: active",
            "---",
            "Do the in-scope follow-up now.",
            "<!-- reflex: learned 2026-10-01T00:00:00Z · project=demo · tool=stop · sig=s2 -->",
          ].join("\n"),
          { trust: true },
        );

        const injHash = sha256(readFileSync(learnedInjectPath));
        const stopHash = sha256(readFileSync(learnedStopPath));
        const { holdoutSession, treatedSession } = pickHoldoutAndTreatedSessions([injHash, stopHash], 0.2);

        // Holdout arm (CC)
        const ccHold = createCCDriver({ sandbox: sb, sessionId: holdoutSession });
        const holdPrompt = await ccHold.prompt("run holdout-probe");
        assertEqual(ccAdditionalContext(holdPrompt.json), undefined, "holdout inject must not deliver");
        const holdStop = await ccHold.stop("Finished edits. Shall I run the test suite?");
        assertEqual(ccIsBlocked(holdStop.json), false, "holdout stop block must not block");

        // Treated arm (CC)
        const ccTreat = createCCDriver({ sandbox: sb, sessionId: treatedSession });
        const treatPrompt = await ccTreat.prompt("run holdout-probe");
        assertEqual(ccAdditionalContext(treatPrompt.json), "LEARNED_INJECT_PAYLOAD");
        const treatStop = await ccTreat.stop("Finished edits. Shall I run the test suite?");
        assertEqual(ccIsBlocked(treatStop.json), true);
        assertContains(ccBlockReason(treatStop.json) ?? "", "Do the in-scope follow-up now.");

        const fired = sb.readLogsOfKind("fired");
        const holdInjRow = fired.find(
          (r) => r.session === holdoutSession && r.reflex === "learned-inj",
        );
        assertDefined(holdInjRow, "expected holdout fired row for learned-inj");
        assertEqual(holdInjRow.shadow, true);
        assertEqual(holdInjRow.holdout, true);
        assertEqual(holdInjRow.delivered, false);

        const holdStopRow = fired.find(
          (r) => r.session === holdoutSession && r.reflex === "learned-stop",
        );
        assertDefined(holdStopRow, "expected holdout fired row for learned-stop");
        assertEqual(holdStopRow.shadow, true);
        assertEqual(holdStopRow.holdout, true);
        assertEqual(holdStopRow.delivered, false);

        const treatInjRow = fired.find(
          (r) => r.session === treatedSession && r.reflex === "learned-inj",
        );
        assertDefined(treatInjRow, "expected treated fired row for learned-inj");
        assertEqual(treatInjRow.shadow, false);
        assertEqual(treatInjRow.delivered, true);
        assertEqual(treatInjRow.holdout, undefined);

        const treatStopRow = fired.find(
          (r) => r.session === treatedSession && r.reflex === "learned-stop",
        );
        assertDefined(treatStopRow, "expected treated fired row for learned-stop");
        assertEqual(treatStopRow.shadow, false);
        assertEqual(treatStopRow.delivered, true);
        assertEqual(treatStopRow.holdout, undefined);

        // Also verify OMP holdout parity via createReflexExtension({ newWriterId })
        const ompHold = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-hold-wrapper",
          newWriterId: () => holdoutSession,
        });
        const ompHoldPrompt = await ompHold.prompt("run holdout-probe");
        assertEqual(ompHoldPrompt, undefined);
      });
    },
  },

  {
    id: "E2E-CORE-R-T1-05",
    tier: 1,
    area: 1,
    features: ["F-CORE-RULES"],
    wave: "shipped",
    name: "injectBudget reservation (regex before llm:) and CommonMark fence/footer stripping",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const judge = await startLoopbackJudgeServer(() => ({
          json: { match: true, model: "stub-judge" },
        }));

        try {
          // Part A: tight injectBudget reserves deterministic regex bodies before llm:
          sb.writeConfig({
            injectBudget: 120,
            llmJudgeEnabled: true,
            llmJudgeLocalUrl: judge.url,
            llmJudgeModel: "stub-judge",
            llmJudgeTimeoutMs: 1000,
          });

          sb.writeUserFile(
            "01-llm.md",
            [
              "---",
              "on: prompt",
              'match: llm:"is this a budget probe?"',
              "do: inject",
              "---",
              "LLM_INJECT_BODY",
            ].join("\n"),
          );

          sb.writeUserFile(
            "02-det-fits.md",
            [
              "---",
              "on: prompt",
              "match: budget-probe",
              "do: inject",
              "---",
              "DET_80_" + "x".repeat(73),
            ].join("\n"),
          );

          sb.writeUserFile(
            "03-det-big.md",
            [
              "---",
              "on: prompt",
              "match: budget-probe",
              "do: inject",
              "---",
              "DET_BIG_" + "y".repeat(150),
            ].join("\n"),
          );

          sb.writeUserFile(
            "04-det-small.md",
            [
              "---",
              "on: prompt",
              "match: budget-probe",
              "do: inject",
              "---",
              "DET_SMALL_FITS",
            ].join("\n"),
          );

          const ccTight = createCCDriver({ sandbox: sb, sessionId: "budget-tight" });
          const tightRes = await ccTight.prompt("run budget-probe");
          const tightCtx = ccAdditionalContext(tightRes.json) ?? "";

          assertContains(tightCtx, "DET_80_");
          assertContains(tightCtx, "DET_SMALL_FITS");
          assertNotContains(tightCtx, "DET_BIG_");
          assertNotContains(tightCtx, "LLM_INJECT_BODY");
          assertEqual(judge.requests.length, 0, "LLM judge must not be called when budget is exhausted");

          const tightPromptRow = sb
            .readLogsOfKind("prompt")
            .find((r) => r.session === "budget-tight");
          assertDefined(tightPromptRow);
          const judges = tightPromptRow.judges as { status: string }[] | undefined;
          assertDefined(judges);
          assertEqual(judges[0]?.status, "budget");

          // Part B: generous budget lets deterministic + llm: deliver in file order
          sb.writeConfig({
            injectBudget: 1000,
            llmJudgeEnabled: true,
            llmJudgeLocalUrl: judge.url,
            llmJudgeModel: "stub-judge",
            llmJudgeTimeoutMs: 1000,
          });

          const ccWide = createCCDriver({ sandbox: sb, sessionId: "budget-wide" });
          const wideRes = await ccWide.prompt("run budget-probe");
          const wideCtx = ccAdditionalContext(wideRes.json) ?? "";
          assert(judge.requests.length >= 1, "LLM judge must be called when budget allows");
          assertContains(wideCtx, "LLM_INJECT_BODY");
          assertContains(wideCtx, "DET_80_");
          assert(
            wideCtx.indexOf("LLM_INJECT_BODY") < wideCtx.indexOf("DET_80_"),
            "delivered injects must preserve file load order",
          );

          // Part C: CommonMark fence & provenance footer stripping
          const shaHex = "a".repeat(64);
          const compiledFooter = `<!-- reflex: compiled skill=demo sha256=${shaHex} body-tokens=12 -->`;
          const learnedFooter =
            "<!-- reflex: learned 2026-10-01T00:00:00Z · project=demo · tool=prompt · sig=s9 -->";

          sb.writeUserFile(
            "10-strip-compiled.md",
            ["---", "on: prompt", "match: footer-probe|compiled-footer-solo", "do: inject", "---", "COMPILED_CLEAN", compiledFooter].join("\n"),
          );
          sb.writeUserFile(
            "11-strip-learned.md",
            ["---", "on: prompt", "match: footer-probe", "do: inject", "---", "LEARNED_CLEAN", learnedFooter].join("\n"),
          );
          sb.writeUserFile(
            "12-fenced-keep.md",
            [
              "---",
              "on: prompt",
              "match: footer-probe",
              "do: inject",
              "---",
              "FENCED_OUTER",
              "```markdown",
              compiledFooter,
              "```",
              "~~~markdown",
              compiledFooter,
              "~~~",
            ].join("\n"),
          );
          sb.writeUserFile(
            "13-midbody-keep.md",
            [
              "---",
              "on: prompt",
              "match: footer-probe",
              "do: inject",
              "---",
              "MIDBODY_HEAD",
              compiledFooter,
              "MIDBODY_TAIL",
            ].join("\n"),
          );

          sb.writeConfig({ injectBudget: 4000, llmJudgeEnabled: false });
          const ccFooter = createCCDriver({ sandbox: sb, sessionId: "footer-check" });
          const footerRes = await ccFooter.prompt("run footer-probe");
          const footerCtx = ccAdditionalContext(footerRes.json) ?? "";

          assertContains(footerCtx, "COMPILED_CLEAN");
          assertNotContains(footerCtx, `COMPILED_CLEAN\n${compiledFooter}`);
          assertContains(footerCtx, "LEARNED_CLEAN");
          assertNotContains(footerCtx, learnedFooter);
          assertContains(footerCtx, "```markdown\n" + compiledFooter);
          assertContains(footerCtx, "~~~markdown\n" + compiledFooter);
          assertContains(footerCtx, `MIDBODY_HEAD\n${compiledFooter}\nMIDBODY_TAIL`);

          const soloCompiledRes = await ccFooter.prompt("run compiled-footer-solo");
          const soloCompiledCtx = ccAdditionalContext(soloCompiledRes.json) ?? "";
          assertEqual(soloCompiledCtx, "COMPILED_CLEAN", "10-strip-compiled.md alone must strip compiledFooter");
          assertNotContains(soloCompiledCtx, compiledFooter);
        } finally {
          await judge.close();
        }
      });
    },
  },

  // =========================================================================
  // F-CORE-RULES — TIER 2 (5 Cases)
  // =========================================================================
  {
    id: "E2E-CORE-R-T2-01",
    tier: 2,
    area: 1,
    features: ["F-CORE-RULES"],
    wave: "shipped",
    name: "Untrusted project rules, symlinked .reflex/, >64 KiB file, and >1024 entries isolate project domain from user/pack",
    async run(ctx) {
      // Part A: symlinked .reflex/ refuses project domain while user & pack rules still fire
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "u-rule.md",
          ["---", "on: prompt", "match: domain-cap", "do: inject", "---", "USER_SURVIVED"].join("\n"),
        );
        sb.writePackFile(
          "p1",
          "p-rule.md",
          ["---", "on: prompt", "match: domain-cap", "do: inject", "---", "PACK_SURVIVED"].join("\n"),
        );

        const extDir = join(sb.root, "external-reflex");
        mkdirSync(extDir, { recursive: true });
        writeFileSync(
          join(extDir, "evil.md"),
          ["---", "on: prompt", "match: domain-cap", "do: block", "---", "EVIL_BLOCK"].join("\n"),
          "utf8",
        );

        const dotReflex = join(sb.repo, ".reflex");
        rmSync(dotReflex, { recursive: true, force: true });
        symlinkSync(extDir, dotReflex, process.platform === "win32" ? "junction" : "dir");

        const cc = createCCDriver({ sandbox: sb, sessionId: "cap-symlink" });
        const st = await cc.status();
        assertContains(st.stdout, "linked rule directory");

        const pr = await cc.prompt("run domain-cap");
        assertEqual(ccIsBlocked(pr.json), false);
        const txt = ccAdditionalContext(pr.json) ?? "";
        assertContains(txt, "USER_SURVIVED");
        assertContains(txt, "PACK_SURVIVED");
        assertNotContains(txt, "EVIL_BLOCK");
      });

      // Part B & C: >64 KiB single rule and >1024 entry cap in project domain leave user & pack intact
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "u-rule.md",
          ["---", "on: prompt", "match: domain-cap", "do: inject", "---", "USER_SURVIVED_CAP"].join("\n"),
        );
        sb.writePackFile(
          "p1",
          "p-rule.md",
          ["---", "on: prompt", "match: domain-cap", "do: inject", "---", "PACK_SURVIVED_CAP"].join("\n"),
        );

        sb.writeProjectFile(
          "0000-oversized.md",
          [
            "---",
            "on: prompt",
            "match: domain-cap",
            "do: inject",
            "---",
            "X".repeat(66_000),
          ].join("\n"),
          { trust: true },
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "cap-size" });
        const stSize = await cc.status();
        assertContains(stSize.stdout, "65536");

        // Now exceed 1024 entries in .reflex/
        for (let i = 0; i < 1025; i++) {
          const name = `f-${String(i).padStart(4, "0")}.md`;
          writeFileSync(
            join(sb.repo, ".reflex", name),
            ["---", "on: prompt", "match: never-match-xyz", "do: inject", "---", "ok"].join("\n"),
            "utf8",
          );
        }

        const stCount = await cc.status();
        assertContains(stCount.stdout, "loading stopped at a cap (project)");
        assertContains(stCount.stdout, "directory entry limit (1024) exceeded");

        const pr = await cc.prompt("run domain-cap");
        const txt = ccAdditionalContext(pr.json) ?? "";
        assertContains(txt, "USER_SURVIVED_CAP");
        assertContains(txt, "PACK_SURVIVED_CAP");
      });
    },
  },

  {
    id: "E2E-CORE-R-T2-02",
    tier: 2,
    area: 1,
    features: ["F-CORE-RULES"],
    wave: "shipped",
    name: "CRLF + UTF-8 BOM frontmatter, INPUT_CAP (20,000 UTF-16 units) with $, and learned stop-block safety",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeConfig({ learnedInRepo: true, holdout: 0 });

        sb.writeProjectFile(
          "bom-crlf.md",
          "\uFEFF" +
            [
              "---",
              "on: prompt",
              "match: bom-crlf-probe",
              "do: inject",
              "---",
              "BOM_CRLF_OK",
            ].join("\n"),
          { crlf: true, trust: true },
        );

        sb.writeUserFile(
          "cap-end.md",
          ["---", "on: prompt", "match: text~end$", "do: inject", "---", "END_ANCHOR_HIT"].join("\n"),
        );
        sb.writeUserFile(
          "cap-prefix.md",
          ["---", "on: prompt", "match: text~^START", "do: inject", "---", "PREFIX_HIT"].join("\n"),
        );
        sb.writeUserFile(
          "cap-bracket.md",
          ["---", "on: prompt", "match: text~^START[a$]", "do: inject", "---", "BRACKET_DOLLAR_HIT"].join("\n"),
        );

        sb.writeProjectFile(
          "learned/learned-stop.md",
          [
            "---",
            "on: stop",
            `match: ${SHALL_I_LEARNED_MATCH}`,
            "do: block",
            "once: session",
            "---",
            "Execute the offered in-scope step.",
            "<!-- reflex: learned 2026-10-01T00:00:00Z · project=demo · tool=stop · sig=s3 -->",
          ].join("\n"),
          { trust: true },
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "cap-bom-session" });

        // BOM + CRLF rule fires
        const bomRes = await cc.prompt("bom-crlf-probe");
        assertContains(ccAdditionalContext(bomRes.json) ?? "", "BOM_CRLF_OK");

        // Exact 20,000 UTF-16 units matches unescaped $
        const atCap = "x".repeat(19_997) + "end";
        assertEqual(atCap.length, 20_000);
        const hitAtCap = await cc.prompt(atCap);
        assertContains(ccAdditionalContext(hitAtCap.json) ?? "", "END_ANCHOR_HIT");

        // 20,001 UTF-16 units fails unescaped $ while prefix & [$] inside character class match prefix slice
        const overCap = "STARTa" + "x".repeat(19_992) + "end";
        assertEqual(overCap.length, 20_001);
        const hitOverCap = await cc.prompt(overCap);
        const overCtx = ccAdditionalContext(hitOverCap.json) ?? "";
        assertNotContains(overCtx, "END_ANCHOR_HIT");
        assertContains(overCtx, "PREFIX_HIT");
        assertContains(overCtx, "BRACKET_DOLLAR_HIT");

        // Learned stop-block safety: non-offer quoted example and >20k stop text never block
        const quotedNonOffer = await cc.stop('Done. For example: "Shall I run the tests?"');
        assertEqual(ccIsBlocked(quotedNonOffer.json), false);

        const overCapStop = await cc.stop("x".repeat(20_010) + "\nShall I continue?");
        assertEqual(ccIsBlocked(overCapStop.json), false);

        const realOfferStop = await cc.stop("I completed the refactor. Shall I run the tests?");
        assertEqual(ccIsBlocked(realOfferStop.json), true);
      });
    },
  },

  {
    id: "E2E-CORE-R-T2-03",
    tier: 2,
    area: 1,
    features: ["F-CORE-RULES"],
    wave: "shipped",
    name: "Load-time rule validation rejections (6 invalid shapes) via status, SessionStart, session log, zero fired",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile("01-bad-fm.md", "---\non: prompt\nmatch: oops\nmissing closing fence\n");
        sb.writeUserFile(
          "02-result-block.md",
          ["---", "on: result", "match: .*", "do: block", "---", "bad"].join("\n"),
        );
        sb.writeUserFile(
          "03-failed-tool.md",
          ["---", "on: tool", "when: failed", "match: bash", "do: inject", "---", "bad"].join("\n"),
        );
        sb.writeUserFile(
          "04-sub-stop.md",
          ["---", "on: stop", "when: sub", "match: .*", "do: inject", "once: session", "---", "bad"].join("\n"),
        );
        sb.writeUserFile(
          "05-stop-turn.md",
          ["---", "on: stop", "match: .*", "do: block", "once: turn", "---", "bad"].join("\n"),
        );
        sb.writeUserFile(
          "06-has-escape.md",
          ["---", "on: prompt", "when: has:../secret", "match: .*", "do: inject", "---", "bad"].join("\n"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "invalid-6-sess" });

        const st = await cc.status();
        assertEqual(st.status, 0);
        assertContains(st.stdout, "0 loaded");
        assertContains(st.stdout, "6 invalid");

        const ss = await cc.sessionStart();
        assertEqual(ss.status, 0);
        assertDefined(ss.json);
        assertContains(ss.json.systemMessage ?? "", "6 invalid rule file(s)");

        const pr = await cc.prompt("anything");
        assertEqual(pr.json, undefined);
        const tl = await cc.preToolUse("Bash", { command: "echo hi" });
        assertEqual(tl.json, undefined);
        const fail = await cc.postToolUseFailure("Bash", { command: "echo hi" }, "boom");
        assertEqual(fail.json, undefined);
        const stp = await cc.stop("Shall I continue?");
        assertEqual(stp.json, undefined);

        const sessRow = sb.readLogsOfKind("session")[0];
        assertDefined(sessRow);
        assertEqual(sessRow.active, 0);
        assertEqual(sessRow.shadow, 0);
        assertEqual(sb.readLogsOfKind("fired").length, 0);
      });
    },
  },

  {
    id: "E2E-CORE-R-T2-04",
    tier: 2,
    area: 1,
    features: ["F-CORE-RULES"],
    wave: "shipped",
    name: "once: session mid-session edit changes hash without re-arming path spend key",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const v1Content = ["---", "on: prompt", "match: mid-edit-probe", "do: inject", "once: session", "---", "BODY_V1"].join("\n");
        const v2Content = ["---", "on: prompt", "match: mid-edit-probe", "do: inject", "once: session", "---", "BODY_V2"].join("\n");
        const hash1 = sha256(v1Content);
        const hash2 = sha256(v2Content);
        assert(hash1 !== hash2);

        sb.writeUserFile("mid-edit.md", v1Content);
        const cc = createCCDriver({ sandbox: sb, sessionId: "mid-edit-cc" });

        const first = await cc.prompt("trigger mid-edit-probe");
        assertEqual(ccAdditionalContext(first.json), "BODY_V1");

        sb.writeUserFile("mid-edit.md", v2Content);

        const second = await cc.prompt("trigger mid-edit-probe again");
        assertEqual(ccAdditionalContext(second.json), undefined, "mid-session edit must not re-arm spent path key");

        const ccFired = sb.readLogsOfKind("fired").filter((r) => r.session === "mid-edit-cc");
        assertEqual(ccFired.length, 2);
        assertEqual(ccFired[0]?.hash, hash1);
        assertEqual(ccFired[0]?.shadow, false);
        assertEqual(ccFired[0]?.delivered, true);
        assertEqual(ccFired[1]?.hash, hash2);
        assertEqual(ccFired[1]?.shadow, true);
        assertEqual(ccFired[1]?.delivered, false);

        // Verify parity in OMP runtime
        sb.writeUserFile("mid-edit.md", v1Content);
        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "mid-edit-omp",
          newWriterId: () => "mid-edit-omp",
        });
        const ompFirst = await omp.prompt("trigger mid-edit-probe");
        assert(ompFirst && "message" in ompFirst);
        assertContains(ompFirst.message.content, "BODY_V1");

        sb.writeUserFile("mid-edit.md", v2Content);
        const ompSecond = await omp.prompt("trigger mid-edit-probe again");
        assertEqual(ompSecond, undefined);

        const ompFired = sb.readLogsOfKind("fired").filter((r) => r.session === "mid-edit-omp");
        assertEqual(ompFired.length, 2);
        assertEqual(ompFired[1]?.hash, hash2);
        assertEqual(ompFired[1]?.shadow, true);
        assertEqual(ompFired[1]?.delivered, false);
      });
    },
  },

  {
    id: "E2E-CORE-R-T2-05",
    tier: 2,
    area: 1,
    features: ["F-CORE-RULES"],
    wave: "shipped",
    name: "Corrupt trust.json strict write refusal and trust.lock serialization + concurrent trust",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile("r1.md", ["---", "on: prompt", "match: x", "do: inject", "---", "ok"].join("\n"), {
          trust: false,
        });
        const cc = createCCDriver({ sandbox: sb, sessionId: "trust-err" });

        // (a1) Corrupt JSON in trust.json
        const trustFile = join(sb.home, "trust.json");
        const badJson = "{not-valid-json";
        writeFileSync(trustFile, badJson, "utf8");
        const badRes = await cc.trust();
        assertEqual(badRes.status, 1);
        assert(badRes.stderr.trim().length > 0);
        assertEqual(readFileSync(trustFile, "utf8"), badJson, "corrupt trust.json must not be truncated");

        // (a2) Schema-invalid trust.json
        const badSchema = '{"hashes": null}';
        writeFileSync(trustFile, badSchema, "utf8");
        const badSchemaRes = await cc.trust();
        assertEqual(badSchemaRes.status, 1);
        assertContains(badSchemaRes.stderr, "Invalid trust document; refusing to overwrite it");
        assertEqual(readFileSync(trustFile, "utf8"), badSchema);

        // (b) Pre-existing trust.lock times out with owner info and preserves lock
        rmSync(trustFile, { force: true });
        const lockDir = join(sb.home, "trust.lock");
        mkdirSync(lockDir, { recursive: true });
        writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: 4242, startedAt: 1700000000000 }), "utf8");

        const lockedRes = await cc.trust();
        assertEqual(lockedRes.status, 1);
        assertContains(lockedRes.stderr, "trust.lock held");
        assertContains(lockedRes.stderr, "owner pid 4242 startedAt 1700000000000");
        assert(readFileSync(join(lockDir, "owner.json"), "utf8").includes("4242"), "lock must never be auto-stolen");
        rmSync(lockDir, { recursive: true, force: true });

        // (c) Concurrent trust processes on two repos sharing REFLEX_HOME merge cleanly
        const repoA = join(sb.root, "repoA");
        const repoB = join(sb.root, "repoB");
        mkdirSync(join(repoA, ".reflex"), { recursive: true });
        mkdirSync(join(repoB, ".reflex"), { recursive: true });
        const ruleA = ["---", "on: prompt", "match: repoA", "do: inject", "---", "A"].join("\n");
        const ruleB = ["---", "on: prompt", "match: repoB", "do: inject", "---", "B"].join("\n");
        writeFileSync(join(repoA, ".reflex", "a.md"), ruleA, "utf8");
        writeFileSync(join(repoB, ".reflex", "b.md"), ruleB, "utf8");
        const hashA = sha256(ruleA);
        const hashB = sha256(ruleB);

        const ccA = createCCDriver({ sandbox: sb, cwd: repoA, sessionId: "trust-a" });
        const ccB = createCCDriver({ sandbox: sb, cwd: repoB, sessionId: "trust-b" });
        const [resA, resB] = await Promise.all([ccA.trust(repoA), ccB.trust(repoB)]);
        assertEqual(resA.status, 0, resA.stderr);
        assertEqual(resB.status, 0, resB.stderr);

        const merged = JSON.parse(readFileSync(trustFile, "utf8")) as { hashes: Record<string, string> };
        assertEqual(merged.hashes[hashA], "allow");
        assertEqual(merged.hashes[hashB], "allow");
      });
    },
  },

  // =========================================================================
  // F-CORE-FLOWS — TIER 1 (5 Cases)
  // =========================================================================
  {
    id: "E2E-CORE-F-T1-01",
    tier: 1,
    area: 1,
    features: ["F-CORE-FLOWS"],
    wave: "shipped",
    name: "Declarative flow lifecycle: ok:/fail:, sets:, recap:, and terminal done|wait|user",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "build-cycle.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^start-build$",
            "---",
            "## facts",
            "from: tool~^(?:bash|edit)$",
            "built: ok | bad | retry",
            "tested: ok",
            "",
            "## build",
            "when: built=?|retry",
            "act: tool~^bash$,command~run-build",
            "ok: => built=ok",
            "fail: => built=bad",
            "recap: RECAP_BUILD",
            "FULL_BUILD_STEP_BODY",
            "",
            "## fix",
            "when: built=bad",
            "act: tool~^bash$,command~fix-build",
            "sets: built",
            "FULL_FIX_STEP_BODY",
            "",
            "## test",
            "when: built=ok, tested=?",
            "act: tool~^bash$,command~run-test",
            "ok: => tested=ok",
            "FULL_TEST_STEP_BODY",
            "",
            "## done",
            "when: tested=ok",
            "terminal: done",
            "ALL_GREEN",
          ].join("\n"),
        );

        sb.writeUserFile(
          "wait-flow.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^start-wait$",
            "---",
            "## facts",
            "from: tool~^bash$",
            "state: waiting | ready",
            "",
            "## kick",
            "when: state=?",
            "act: tool~^bash$,command~kick",
            "sets: state",
            "Kick off job.",
            "",
            "## pause",
            "when: state=waiting",
            "terminal: wait",
            "Waiting for external signal.",
            "",
            "## done",
            "when: state=ready",
            "terminal: done",
            "Finished.",
          ].join("\n"),
        );

        sb.writeUserFile(
          "user-flow.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^start-user$",
            "---",
            "## facts",
            "from: tool~^bash$",
            "outcome: ask_user | ready",
            "",
            "## kick_user",
            "when: outcome=?",
            "act: tool~^bash$,command~kick-user",
            "sets: outcome",
            "Evaluate whether operator input is needed.",
            "",
            "## need_user",
            "when: outcome=ask_user",
            "terminal: user",
            "Hand back to operator.",
            "",
            "## done",
            "when: outcome=ready",
            "terminal: done",
            "Finished.",
          ].join("\n"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "flow-t1-01" });

        // 1. Prompt enters ## build
        const p1 = await cc.prompt("start-build");
        assertContains(ccAdditionalContext(p1.json) ?? "", 'Flow build-cycle, step "build": FULL_BUILD_STEP_BODY');

        // 2. Build fails -> fail: => built=bad -> PostToolBatch delivers ## fix
        const b1 = await cc.preToolUse("Bash", { command: "run-build" });
        assertEqual(ccIsBlocked(b1.json), false);
        await cc.postToolUseFailure("Bash", { command: "run-build" }, "compile error", {
          toolUseId: b1.callId,
        });
        const f1Batch = await cc.postToolBatch();
        assertContains(ccAdditionalContext(f1Batch.json) ?? "", 'Flow build-cycle, step "fix": FULL_FIX_STEP_BODY');

        // 3. Fix sets built=retry -> revisits ## build -> PostToolBatch delivers recap: RECAP_BUILD!
        const e1 = await cc.preToolUse("Bash", { command: "fix-build" });
        assertEqual(ccIsBlocked(e1.json), false);
        await cc.postToolUse("Bash", { command: "fix-build" }, "fixed\nFACT built=retry\n", {
          toolUseId: e1.callId,
        });
        const e1Batch = await cc.postToolBatch();
        const revisitCtx = ccAdditionalContext(e1Batch.json) ?? "";
        assertContains(revisitCtx, 'Flow build-cycle, step "build": RECAP_BUILD');
        assertNotContains(revisitCtx, "FULL_BUILD_STEP_BODY");

        // 4. Build succeeds -> ## test -> Test succeeds -> terminal: done
        const b2 = await cc.preToolUse("Bash", { command: "run-build" });
        await cc.postToolUse("Bash", { command: "run-build" }, "ok", { toolUseId: b2.callId });
        await cc.postToolBatch();
        const t1 = await cc.preToolUse("Bash", { command: "run-test" });
        await cc.postToolUse("Bash", { command: "run-test" }, "pass", { toolUseId: t1.callId });
        await cc.postToolBatch();

        const flowRows = sb.readLogsOfKind("flow");
        assert(flowRows.some((r) => r.flow === "user/build-cycle" && r.recap === true));
        assert(flowRows.some((r) => r.flow === "user/build-cycle" && r.event === "done"));

        // 5. terminal: wait allows Stop cleanly
        const ccWait = createCCDriver({ sandbox: sb, sessionId: "flow-t1-01-wait" });
        await ccWait.prompt("start-wait");
        const k1 = await ccWait.preToolUse("Bash", { command: "kick" });
        await ccWait.postToolUse("Bash", { command: "kick" }, "FACT state=waiting\n", { toolUseId: k1.callId });
        const stopWait = await ccWait.stop("Waiting now.");
        assertEqual(ccIsBlocked(stopWait.json), false, "terminal: wait must allow Stop");

        // 6. terminal: user allows Stop while preserving active run and Yield/user disposition
        const ccUser = createCCDriver({ sandbox: sb, sessionId: "flow-t1-01-user" });
        await ccUser.prompt("start-user");
        const u1 = await ccUser.preToolUse("Bash", { command: "kick-user" });
        await ccUser.postToolUse("Bash", { command: "kick-user" }, "FACT outcome=ask_user\n", {
          toolUseId: u1.callId,
        });
        const u1Batch = await ccUser.postToolBatch();
        assertContains(ccAdditionalContext(u1Batch.json) ?? "", 'Flow user-flow, step "need_user":');

        const stopUser = await ccUser.stop("Handing back to operator.");
        assertEqual(ccIsBlocked(stopUser.json), false, "terminal: user must allow Stop");

        // Old act after yield is still refused as out of turn (proving run stays active)
        const afterYield = await ccUser.preToolUse("Bash", { command: "kick-user" });
        assertEqual(ccIsBlocked(afterYield.json), true, "active yielded run must still refuse old act");
        assertContains(ccBlockReason(afterYield.json) ?? "", 'step "need_user", not "kick_user"');

        const userFlowRows = sb.readLogsOfKind("flow").filter((r) => r.flow === "user/user-flow");
        assertEqual(
          userFlowRows.some((r) => r.event === "done"),
          false,
          "terminal: user must not mark run done",
        );
        const userYieldRow = userFlowRows.find((r) => r.event === "step" && r.step === "need_user");
        assertDefined(userYieldRow, "expected step row for terminal: user");
        assertEqual(userYieldRow.delivered, true);
      });
    },
  },

  {
    id: "E2E-CORE-F-T1-02",
    tier: 1,
    area: 1,
    features: ["F-CORE-FLOWS"],
    wave: "shipped",
    name: "Out-of-turn act: block and stop block at non-terminal non-silent step up to flowStuckAfter",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "turn-order.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^order-go$",
            "---",
            "## facts",
            "from: tool~^bash$",
            "a: ok",
            "b: ok",
            "",
            "## step_a",
            "when: a=?",
            "act: tool~^bash$,command~cmd-a",
            "sets: a",
            "Run cmd-a first.",
            "",
            "## step_b",
            "when: a=ok, b=?",
            "act: tool~^bash$,command~cmd-b",
            "sets: b",
            "Run cmd-b second.",
            "",
            "## done",
            "when: b=ok",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        sb.writeUserFile(
          "silent-flow.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^silent-go$",
            "---",
            "## facts",
            "from: tool~^bash$",
            "s: ok",
            "",
            "## quiet",
            "when: s=?",
            "silent: true",
            "act: tool~^bash$,command~quiet-cmd",
            "sets: s",
            "Optional quiet step.",
            "",
            "## done",
            "when: s=ok",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "order-cc" });
        await cc.prompt("order-go");

        // Out-of-turn act: calling step_b while at step_a
        const outOfTurn = await cc.preToolUse("Bash", { command: "cmd-b" });
        assertEqual(ccIsBlocked(outOfTurn.json), true);
        const reason = ccBlockReason(outOfTurn.json) ?? "";
        assertContains(reason, 'Flow turn-order is at step "step_a", not "step_b"');
        assert(
          reason.endsWith("\n— reflex user/turn-order#step_a"),
          `expected provenance suffix on flow block, got: ${reason}`,
        );

        // Non-terminal stop blocks up to default flowStuckAfter (3), then 4th allows
        for (let i = 1; i <= 3; i++) {
          const stp = await cc.stop(`Stopping attempt ${i}`);
          assertEqual(ccIsBlocked(stp.json), true, `stop #${i} should be blocked`);
        }
        const stp4 = await cc.stop("Stopping attempt 4");
        assertEqual(ccIsBlocked(stp4.json), false, "4th stop should hand back after flowStuckAfter=3");

        const stuckRow = sb.readLogsOfKind("flow").find((r) => r.event === "stuck");
        assertDefined(stuckRow);

        // silent: true step does NOT block Stop
        const ccSilent = createCCDriver({ sandbox: sb, sessionId: "silent-cc" });
        await ccSilent.prompt("silent-go");
        const silentStop = await ccSilent.stop("Stopping during silent step.");
        assertEqual(ccIsBlocked(silentStop.json), false);
      });
    },
  },

  {
    id: "E2E-CORE-F-T1-03",
    tier: 1,
    area: 1,
    features: ["F-CORE-FLOWS"],
    wave: "shipped",
    name: "E1-E7 static verification passes valid standalone and stacked flows via scripts/flow-check.ts",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const standalone = sb.writeFile(
          join(sb.out, "standalone.md"),
          [
            "---",
            "flow: 1",
            "start: prompt text~^check-ok$",
            "---",
            "## facts",
            "from: tool~^bash$",
            "status: ok | fail",
            "",
            "## verify",
            "when: status=?",
            "act: tool~^bash$,command~^test\\b",
            "ok: => status=ok",
            "fail: => status=fail",
            "Run tests.",
            "",
            "## done",
            "when: status=ok",
            "terminal: done",
            "Green.",
            "",
            "## escalate",
            "when: status=fail",
            "terminal: user",
            "Red.",
          ].join("\n"),
        );

        const singleRes = await runFlowCheck(ctx.repoRoot, [standalone], { env: sb.env() });
        assertEqual(singleRes.status, 0, singleRes.stdout + singleRes.stderr);
        assertContains(singleRes.stdout, ": ok — state space");

        const packDir = join(sb.out, "valid-stack");
        sb.writeFile(
          join(packDir, "root.md"),
          [
            "---",
            "flow: 1",
            "start: prompt text~^stack-ok$",
            "---",
            "## facts",
            "# child return fact created by run:",
            "",
            "## delegate",
            "when: child=?",
            "run: pack/child",
            "Delegate to child.",
            "",
            "## finish",
            "when: child=done",
            "terminal: done",
            "All done.",
            "",
            "## pause",
            "when: child=wait|user",
            "terminal: user",
            "owner: operator",
            "Child paused.",
          ].join("\n"),
        );
        sb.writeFile(
          join(packDir, "child.md"),
          [
            "---",
            "flow: 1",
            "start: parent",
            "---",
            "## facts",
            "from: tool~^bash$",
            "ready: yes | no",
            "",
            "## check",
            "when: ready=?",
            "act: tool~^bash$,command~^probe\\b",
            "sets: ready",
            "Probe.",
            "",
            "## done",
            "when: ready=yes",
            "terminal: done",
            "Child done.",
            "",
            "## need_user",
            "when: ready=no",
            "terminal: user",
            "owner: operator",
            "Child needs user.",
          ].join("\n"),
        );

        const stackRes = await runFlowCheck(ctx.repoRoot, ["--scope", "pack", packDir], { env: sb.env() });
        assertEqual(stackRes.status, 0, stackRes.stdout + stackRes.stderr);
        assertContains(stackRes.stdout, "stack root pack/root:");

        // Also check a real shipped pack (tdd-rail)
        const tddPackRes = await runFlowCheck(
          ctx.repoRoot,
          ["--scope", "pack", join(ctx.repoRoot, "packs", "tdd-rail")],
          { env: sb.env() },
        );
        assertEqual(tddPackRes.status, 0, tddPackRes.stdout + tddPackRes.stderr);
      });
    },
  },

  {
    id: "E2E-CORE-F-T1-04",
    tier: 1,
    area: 1,
    features: ["F-CORE-FLOWS"],
    wave: "shipped",
    name: "Director stack (run: <scope>/<id>) child push/return, read: census, and source: (REFLEX-RUN <gen>)",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "director-parent.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^director-go$",
            "---",
            "## facts",
            "# child return fact created automatically",
            "",
            "## delegate",
            "when: director-child=?",
            "run: user/director-child",
            "Delegate to child.",
            "",
            "## complete",
            "when: director-child=done",
            "terminal: done",
            "Parent finished.",
            "",
            "## handback",
            "when: director-child=wait|user",
            "terminal: user",
            "owner: operator",
            "Handed back.",
          ].join("\n"),
        );

        sb.writeUserFile(
          "director-child.md",
          [
            "---",
            "flow: 1",
            "start: parent",
            "---",
            "## facts",
            "from: command~^(?:work-cmd|census-cmd|verify-tool)\\b",
            "worked: yes",
            "censused: yes",
            "verified: yes | no",
            "",
            "## work",
            "when: worked=?",
            "act: command~^work-cmd\\b",
            "sets: worked",
            "Run work-cmd first.",
            "",
            "## check",
            "when: worked=yes, verified=?",
            "read: command~^verify-tool\\b",
            "source: verify-tool",
            "sets: verified",
            "Run verify-tool --reflex-run <run>.",
            "",
            "## census",
            "when: worked=yes, verified=yes, censused=?",
            "read: command~^census-cmd\\b",
            "sets: censused",
            "Optional census.",
            "",
            "## done",
            "when: verified=yes",
            "terminal: done",
            "Child done.",
            "",
            "## blocked",
            "when: verified=no",
            "terminal: user",
            "owner: operator",
            "Child blocked.",
          ].join("\n"),
        );

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-director",
          runId: () => "gen-dir-42",
        });

        // 1. Prompt starts parent -> pushes child at step "work"
        const p = await omp.prompt("director-go");
        assert(p && "message" in p);
        assertContains(p.message.content, 'Flow director-child, step "work":');

        // 2. While at "work", read: census-cmd is allowed in-turn anywhere!
        const censusCall = await omp.toolCall("bash", { command: "census-cmd" });
        assertEqual(censusCall.result, undefined, "read: step command must be allowed in-turn anywhere");
        await omp.toolResult("bash", { command: "census-cmd" }, "FACT censused=yes\n", {
          toolCallId: censusCall.callId,
        });

        // 3. Complete "work" -> transitions child to "check" (source: verify-tool)
        const workCall = await omp.toolCall("bash", { command: "work-cmd" });
        assertEqual(workCall.result, undefined);
        const workRes = await omp.toolResult("bash", { command: "work-cmd" }, "FACT worked=yes\n", {
          toolCallId: workCall.callId,
        });
        assert(workRes && "additionalContext" in workRes);
        assertContains(workRes.additionalContext, 'Flow director-child, step "check":');
        assertContains(workRes.additionalContext, "Reflex run: gen-dir-42");

        // 4. source: blocks shell pipeline wrapper and wrong --reflex-run
        const wrapped = await omp.toolCall("bash", {
          command: "verify-tool --reflex-run gen-dir-42 | cat",
        });
        assert(
          wrapped.result && "block" in wrapped.result && wrapped.result.block === true,
          "expected source: to block pipeline wrapper",
        );

        const wrongGen = await omp.toolCall("bash", {
          command: "verify-tool --reflex-run wrong-gen",
        });
        assert(
          wrongGen.result && "block" in wrongGen.result && wrongGen.result.block === true,
          "expected source: to block wrong --reflex-run",
        );

        // 5. Valid source: call with REFLEX-RUN <gen> completes child and pops back to parent -> done!
        const validVerify = await omp.toolCall("bash", {
          command: "verify-tool --reflex-run gen-dir-42",
        });
        assertEqual(validVerify.result, undefined);
        await omp.toolResult(
          "bash",
          { command: "verify-tool --reflex-run gen-dir-42" },
          "ok\nREFLEX-RUN gen-dir-42\nFACT verified=yes\n",
          { toolCallId: validVerify.callId },
        );

        const flowRows = sb.readLogsOfKind("flow");
        assert(flowRows.some((r) => r.flow === "user/director-parent" && r.child === "user/director-child" && r.depth === 1));
        assert(flowRows.some((r) => r.flow === "user/director-child" && r.intake === "source"));
        assert(flowRows.some((r) => r.flow === "user/director-parent" && r.event === "done"));
      });
    },
  },

  {
    id: "E2E-CORE-F-T1-05",
    tier: 1,
    area: 1,
    features: ["F-CORE-FLOWS"],
    wave: "shipped",
    name: "FACT <name>=<value>, FACT @seq=<n>, and [took N.NNs] / [took Nms] trailer tolerance",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "fact-trailers.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^trailer-go$",
            "---",
            "## facts",
            "from: command~^probe\\b",
            "shared: command~^probe\\b",
            "x: a | b",
            "y: c | d",
            "",
            "## s1",
            "when: x=?",
            "act: command~^probe\\b",
            "sets: x",
            "Step 1.",
            "",
            "## s2",
            "when: x=a|b, y=?",
            "act: command~^probe\\b",
            "sets: y",
            "Step 2.",
            "",
            "## done",
            "when: y=c|d",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "trailer-cc" });
        await cc.prompt("trailer-go");

        // Seconds trailer with blank line & CRLF
        const p1 = await cc.preToolUse("Bash", { command: "probe 1" });
        await cc.postToolUse(
          "Bash",
          { command: "probe 1" },
          "output line\r\nFACT x=a\r\nFACT @seq=5\r\n\r\n[took 1.25s]\r\n",
          { toolUseId: p1.callId },
        );
        const b1 = await cc.postToolBatch();
        assertContains(ccAdditionalContext(b1.json) ?? "", 'step "s2"');

        // Milliseconds trailer
        const p2 = await cc.preToolUse("Bash", { command: "probe 2" });
        await cc.postToolUse(
          "Bash",
          { command: "probe 2" },
          "output line\nFACT y=c\nFACT @seq=6\n[took 250ms]\n",
          { toolUseId: p2.callId },
        );
        await cc.postToolBatch();

        const flowRows = sb.readLogsOfKind("flow");
        const factRows = flowRows.filter((r) => r.event === "facts");
        assertEqual(factRows.length, 2);
        assertDeepEqual(factRows[0]?.facts, { x: "a" });
        assertDeepEqual(factRows[1]?.facts, { y: "c" });
        assert(flowRows.some((r) => r.event === "done"));
      });
    },
  },

  // =========================================================================
  // F-CORE-FLOWS — TIER 2 (5 Cases)
  // =========================================================================
  {
    id: "E2E-CORE-F-T2-01",
    tier: 2,
    area: 1,
    features: ["F-CORE-FLOWS"],
    wave: "shipped",
    name: "E1-E7 rejection cases (E2 deadlock, E3 unreachable, E4 masked dead-end, E5 never, E6 cycle, E7 branch)",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        // E2: deadlock
        const e2 = sb.writeFile(
          join(sb.out, "e2.md"),
          [
            "---",
            "flow: 1",
            "start: prompt text~^e2$",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: a | b",
            "",
            "## s1",
            "when: x=?",
            "act: tool~^bash$",
            "sets: x",
            "Step 1.",
            "",
            "## done",
            "when: x=a",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        const rE2 = await runFlowCheck(ctx.repoRoot, [e2], { env: sb.env() });
        assertEqual(rE2.status, 1);
        assertContains(rE2.stdout, "E2");

        // E3: unreachable step
        const e3 = sb.writeFile(
          join(sb.out, "e3.md"),
          [
            "---",
            "flow: 1",
            "start: prompt text~^e3$",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: a",
            "",
            "## s1",
            "when: x=?",
            "act: tool~^bash$",
            "sets: x",
            "First.",
            "",
            "## shadowed",
            "when: x=?",
            "act: tool~^bash$",
            "sets: x",
            "Never reached.",
            "",
            "## done",
            "when: x=a",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        const rE3 = await runFlowCheck(ctx.repoRoot, [e3], { env: sb.env() });
        assertEqual(rE3.status, 1);
        assertContains(rE3.stdout, "E3");

        // E4: dead end masked by read: and ttl:
        const e4 = sb.writeFile(
          join(sb.out, "e4.md"),
          [
            "---",
            "flow: 1",
            "start: prompt text~^e4$",
            "ttl: 5m",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: a | b",
            "",
            "## s1",
            "when: x=?",
            "act: tool~^bash$,command~try",
            "sets: x",
            "Try.",
            "",
            "## trap",
            "when: x=b",
            "act: tool~^bash$,command~loop",
            "ok: => x=b",
            "Stuck in trap.",
            "",
            "## rescue_read",
            "when: x=a",
            "read: tool~^bash$,command~read-rescue",
            "sets: x",
            "Read step (not an act escape for E4).",
            "",
            "## done",
            "when: x=a",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        const rE4 = await runFlowCheck(ctx.repoRoot, [e4], { env: sb.env() });
        assertEqual(rE4.status, 1);
        assertContains(rE4.stdout, "E4");

        // E5: ## never violation
        const e5 = sb.writeFile(
          join(sb.out, "e5.md"),
          [
            "---",
            "flow: 1",
            "start: prompt text~^e5$",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: ok | bad",
            "",
            "## s1",
            "when: x=?",
            "act: tool~^bash$",
            "sets: x",
            "Step 1.",
            "",
            "## bad_step",
            "when: x=bad",
            "terminal: user",
            "Bad.",
            "",
            "## done",
            "when: x=ok",
            "terminal: done",
            "Done.",
            "",
            "## never",
            "bad_step when x=bad",
          ].join("\n"),
        );
        const rE5 = await runFlowCheck(ctx.repoRoot, [e5], { env: sb.env() });
        assertEqual(rE5.status, 1);
        assertContains(rE5.stdout, "E5");

        // E6: push cycle (--scope user)
        const e6Dir = join(sb.out, "e6-cycle");
        sb.writeFile(
          join(e6Dir, "cyc-a.md"),
          [
            "---",
            "flow: 1",
            "start: prompt text~^e6$",
            "---",
            "## facts",
            "# cycle",
            "",
            "## call_b",
            "when: cyc-b=?",
            "run: user/cyc-b",
            "Call B.",
            "",
            "## done",
            "when: cyc-b=done|wait|user",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        sb.writeFile(
          join(e6Dir, "cyc-b.md"),
          [
            "---",
            "flow: 1",
            "start: parent",
            "---",
            "## facts",
            "# cycle back",
            "",
            "## call_a",
            "when: cyc-a=?",
            "run: user/cyc-a",
            "Call A.",
            "",
            "## done",
            "when: cyc-a=done|wait|user",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        const rE6 = await runFlowCheck(ctx.repoRoot, ["--scope", "user", e6Dir], { env: sb.env() });
        assertEqual(rE6.status, 1);
        assertContains(rE6.stdout, "E6");

        // E7: unreachable child terminal / impossible branch
        const e7Dir = join(sb.out, "e7-branch");
        sb.writeFile(
          join(e7Dir, "parent-e7.md"),
          [
            "---",
            "flow: 1",
            "start: prompt text~^e7$",
            "---",
            "## facts",
            "# child return fact",
            "",
            "## call_c",
            "when: child-e7=?",
            "run: user/child-e7",
            "Run child.",
            "",
            "## done",
            "when: child-e7=done",
            "terminal: done",
            "Done.",
            "",
            "## impossible_wait",
            "when: child-e7=wait|user",
            "terminal: user",
            "owner: operator",
            "Wait.",
          ].join("\n"),
        );
        sb.writeFile(
          join(e7Dir, "child-e7.md"),
          [
            "---",
            "flow: 1",
            "start: parent",
            "---",
            "## facts",
            "from: tool~^bash$",
            "ok: yes",
            "",
            "## work",
            "when: ok=?",
            "act: tool~^bash$",
            "sets: ok",
            "Work.",
            "",
            "## done",
            "when: ok=yes",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        const rE7 = await runFlowCheck(ctx.repoRoot, ["--scope", "user", e7Dir], { env: sb.env() });
        assertEqual(rE7.status, 1);
        assertContains(rE7.stdout, "E7");
      });
    },
  },

  {
    id: "E2E-CORE-F-T2-02",
    tier: 2,
    area: 1,
    features: ["F-CORE-FLOWS"],
    wave: "shipped",
    name: "Mid-block [took], extra trailing text, repeated FACT, bad @seq, and stale @seq rejection",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "fact-edge.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^fact-edge$",
            "---",
            "## facts",
            "from: command~^probe\\b",
            "shared: command~^probe\\b",
            "x: a | b",
            "y: c | d",
            "",
            "## s1",
            "when: x=?",
            "act: command~^probe\\b",
            "sets: x",
            "Step 1.",
            "",
            "## s2",
            "when: x=a|b, y=?",
            "act: command~^probe\\b",
            "sets: y",
            "Step 2.",
            "",
            "## done",
            "when: y=c|d",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "fact-edge-cc" });
        await cc.prompt("fact-edge");

        // (a) Mid-block [took ...] stops backward scan: x=a above [took] is ignored; only y=c below is read, which s1 doesn't set
        const call1 = await cc.preToolUse("Bash", { command: "probe 1" });
        await cc.postToolUse(
          "Bash",
          { command: "probe 1" },
          "FACT x=a\n[took 1.00s]\nFACT y=c\n",
          { toolUseId: call1.callId },
        );
        await cc.postToolBatch();

        // (b) Extra trailing text after [took ...] voids block
        const call2 = await cc.preToolUse("Bash", { command: "probe 2" });
        await cc.postToolUse(
          "Bash",
          { command: "probe 2" },
          "FACT x=a\n[took 1.00s] extra\n",
          { toolUseId: call2.callId },
        );
        await cc.postToolBatch();

        // (c) Repeated FACT and bad @seq (leading zero, negative, >15 digits) void entire block
        const invalidPayloads = [
          "FACT x=a\nFACT x=b\n",
          "FACT x=a\nFACT @seq=01\n",
          "FACT x=a\nFACT @seq=-3\n",
          "FACT x=a\nFACT @seq=1000000000000000\n",
        ];
        for (let i = 0; i < invalidPayloads.length; i++) {
          const c = await cc.preToolUse("Bash", { command: `probe bad-${i}` });
          await cc.postToolUse("Bash", { command: `probe bad-${i}` }, invalidPayloads[i]!, {
            toolUseId: c.callId,
          });
          await cc.postToolBatch();
        }

        // Still at s1 (zero facts applied so far!)
        assertEqual(sb.readLogsOfKind("flow").filter((r) => r.event === "facts").length, 0);

        // (d) Valid @seq=5 advances to s2; then stale @seq=5 and @seq=4 are rejected; @seq=6 finishes!
        const cGood1 = await cc.preToolUse("Bash", { command: "probe good1" });
        await cc.postToolUse(
          "Bash",
          { command: "probe good1" },
          "FACT x=a\nFACT @seq=5\n",
          { toolUseId: cGood1.callId },
        );
        const rGood1Batch = await cc.postToolBatch();
        assertContains(ccAdditionalContext(rGood1Batch.json) ?? "", 'step "s2"');

        for (const staleSeq of [5, 4]) {
          const cStale = await cc.preToolUse("Bash", { command: `probe stale-${staleSeq}` });
          await cc.postToolUse(
            "Bash",
            { command: `probe stale-${staleSeq}` },
            `FACT y=c\nFACT @seq=${staleSeq}\n`,
            { toolUseId: cStale.callId },
          );
          await cc.postToolBatch();
        }

        const cGood2 = await cc.preToolUse("Bash", { command: "probe good2" });
        await cc.postToolUse(
          "Bash",
          { command: "probe good2" },
          "FACT y=c\nFACT @seq=6\n",
          { toolUseId: cGood2.callId },
        );
        await cc.postToolBatch();

        const flowRows = sb.readLogsOfKind("flow");
        const rejects = flowRows.filter((r) => r.event === "reject");
        assert(rejects.length >= 6, `expected >=6 reject rows, got ${rejects.length}`);
        assert(rejects.some((r) => String(r.reason ?? "").includes("stale snapshot @seq=5")));
        assert(rejects.some((r) => String(r.reason ?? "").includes("stale snapshot @seq=4")));
        assert(flowRows.some((r) => r.event === "done"));
      });
    },
  },

  {
    id: "E2E-CORE-F-T2-03",
    tier: 2,
    area: 1,
    features: ["F-CORE-FLOWS"],
    wave: "shipped",
    name: "Duplicate (scope, id) keeps lexically first path; key: thread|task restrictions and unconfirmed claim rejection",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const dupFlow = (label: string) =>
          [
            "---",
            "flow: 1",
            "start: prompt text~^dup-wake$",
            "---",
            "## facts",
            "from: command~^dup-cmd\\b",
            "x: ok",
            "",
            "## work",
            "when: x=?",
            "act: command~^dup-cmd\\b",
            "sets: x",
            `${label}_BODY`,
            "",
            "## done",
            "when: x=ok",
            "terminal: done",
            "Done.",
          ].join("\n");

        sb.writePackFile("alpha", "dup-flow.md", dupFlow("ALPHA"));
        sb.writePackFile("beta", "dup-flow.md", dupFlow("BETA"));

        const cc = createCCDriver({ sandbox: sb, sessionId: "dup-cc" });
        const st = await cc.status();
        assertContains(st.stdout, 'flow: duplicate id "dup-flow" (packs/beta/dup-flow.md)');

        const wake = await cc.prompt("dup-wake");
        const wakeCtx = ccAdditionalContext(wake.json) ?? "";
        assertContains(wakeCtx, "ALPHA_BODY");
        assertNotContains(wakeCtx, "BETA_BODY");

        // key: thread|task static restrictions
        const badKeyStart = sb.writeFile(
          join(sb.out, "key-bad-start.md"),
          [
            "---",
            "flow: 1",
            "start: prompt text~^k$",
            "key: thread",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: ok",
            "## s1",
            "when: x=?",
            "act: tool~^bash$",
            "sets: x",
            "Step.",
            "## done",
            "when: x=ok",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        const badKeySub = sb.writeFile(
          join(sb.out, "key-bad-sub.md"),
          [
            "---",
            "flow: 1",
            "start: tool command~^claim\\b",
            "key: thread",
            "when: sub",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: ok",
            "## s1",
            "when: x=?",
            "act: tool~^bash$",
            "sets: x",
            "Step.",
            "## done",
            "when: x=ok",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        const badKeyForce = sb.writeFile(
          join(sb.out, "key-bad-force.md"),
          [
            "---",
            "flow: 1",
            "start: tool command~^claim\\b",
            "key: task",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: ok",
            "## s1",
            "when: x=?",
            "act: tool~^bash$",
            "force: bash",
            "sets: x",
            "Step.",
            "## done",
            "when: x=ok",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const badKeyChecks: readonly [string, string][] = [
          [badKeyStart, "key: needs start: tool"],
          [badKeySub, "when: sub flows cannot use key:"],
          [badKeyForce, "key: flows cannot use force:"],
        ];
        for (const [p, expectedMsg] of badKeyChecks) {
          const r = await runFlowCheck(ctx.repoRoot, [p], { env: sb.env() });
          assertEqual(r.status, 1, `expected failure for ${p}`);
          assertContains(r.stdout, expectedMsg, `expected diagnostic "${expectedMsg}" for ${p}`);
        }

        // Valid key: thread flow rejects start when host has no confirmed thread claim
        sb.writeUserFile(
          "thread-keyed.md",
          [
            "---",
            "flow: 1",
            "start: tool command~^claim-tool\\b",
            "key: thread",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: ok",
            "",
            "## s1",
            "when: x=?",
            "act: tool~^bash$",
            "sets: x",
            "Step.",
            "",
            "## done",
            "when: x=ok",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const ompClaim = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "claim-missing" });
        const claimCall = await ompClaim.toolCall("bash", { command: "claim-tool run" });
        await ompClaim.toolResult("bash", { command: "claim-tool run" }, "ok", { toolCallId: claimCall.callId });
        const rejectRow = sb
          .readLogsOfKind("flow")
          .find((r) => r.flow === "user/thread-keyed" && r.event === "reject");
        assertDefined(rejectRow, "expected reject row when thread claim is unconfirmed");
        assertContains(String(rejectRow.reason ?? ""), "no confirmed claim");
      });
    },
  },

  {
    id: "E2E-CORE-F-T2-04",
    tier: 2,
    area: 1,
    features: ["F-CORE-FLOWS"],
    wave: "shipped",
    name: "FLOW_DEPTH_CAP=2 violation and body>400 (UTF-16) / recap>120 (code points) rejection",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        // 3-level stack: root -> mid -> leaf
        const depthDir = join(sb.out, "depth3");
        sb.writeFile(
          join(depthDir, "root.md"),
          [
            "---",
            "flow: 1",
            "start: prompt text~^d3$",
            "---",
            "## facts",
            "# child",
            "## call_mid",
            "when: mid=?",
            "run: user/mid",
            "Call mid.",
            "## done",
            "when: mid=done|wait|user",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        sb.writeFile(
          join(depthDir, "mid.md"),
          [
            "---",
            "flow: 1",
            "start: parent",
            "---",
            "## facts",
            "# child",
            "## call_leaf",
            "when: leaf=?",
            "run: user/leaf",
            "Call leaf.",
            "## done",
            "when: leaf=done|wait|user",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        sb.writeFile(
          join(depthDir, "leaf.md"),
          [
            "---",
            "flow: 1",
            "start: parent",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: ok",
            "## work",
            "when: x=?",
            "act: tool~^bash$",
            "sets: x",
            "Work.",
            "## done",
            "when: x=ok",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const depthRes = await runFlowCheck(ctx.repoRoot, ["--scope", "user", depthDir], { env: sb.env() });
        assertEqual(depthRes.status, 1);
        assertContains(depthRes.stdout, "stack depth exceeds 2");

        const mkFlow = (body: string, recap?: string) =>
          [
            "---",
            "flow: 1",
            "start: prompt text~^cap$",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: ok",
            "",
            "## s1",
            "when: x=?",
            "act: tool~^bash$",
            "sets: x",
            ...(recap ? [`recap: ${recap}`] : []),
            body,
            "",
            "## done",
            "when: x=ok",
            "terminal: done",
            "Done.",
          ].join("\n");

        const body400 = sb.writeFile(join(sb.out, "body-400.md"), mkFlow("a".repeat(400)));
        const body401 = sb.writeFile(join(sb.out, "body-401.md"), mkFlow("a".repeat(401)));
        assertEqual((await runFlowCheck(ctx.repoRoot, [body400], { env: sb.env() })).status, 0);
        const r401 = await runFlowCheck(ctx.repoRoot, [body401], { env: sb.env() });
        assertEqual(r401.status, 1);
        assertContains(r401.stdout, "body longer than 400 chars");

        // 120 Unicode code points of 2 UTF-16 units each (240 UTF-16 units) MUST PASS; 121 MUST FAIL
        const emoji120 = "😀".repeat(120);
        assertEqual(emoji120.length, 240);
        const recap120 = sb.writeFile(join(sb.out, "recap-120.md"), mkFlow("Step.", emoji120));
        const recap121 = sb.writeFile(join(sb.out, "recap-121.md"), mkFlow("Step.", "😀".repeat(121)));
        assertEqual((await runFlowCheck(ctx.repoRoot, [recap120], { env: sb.env() })).status, 0);
        const rRecap121 = await runFlowCheck(ctx.repoRoot, [recap121], { env: sb.env() });
        assertEqual(rRecap121.status, 1);
        assertContains(rRecap121.stdout, "recap longer than 120 chars");
      });
    },
  },

  {
    id: "E2E-CORE-F-T2-05",
    tier: 2,
    area: 1,
    features: ["F-CORE-FLOWS"],
    wave: "shipped",
    name: "flowStuckAfter and maxStopBlocks caps stop infinite stop-block loop cleanly",
    async run(ctx) {
      // (a) flowStuckAfter = 2
      await ctx.withSandbox(async (sb) => {
        sb.writeConfig({ flowStuckAfter: 2, maxStopBlocks: 5 });
        sb.writeUserFile(
          "stuck-cap.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^stuck-go$",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: ok",
            "## s1",
            "when: x=?",
            "act: tool~^bash$",
            "sets: x",
            "Do s1.",
            "## done",
            "when: x=ok",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "stuck-cap-cc" });
        await cc.prompt("stuck-go");
        assertEqual(ccIsBlocked((await cc.stop("s1")).json), true);
        assertEqual(ccIsBlocked((await cc.stop("s2")).json), true);
        assertEqual(ccIsBlocked((await cc.stop("s3")).json), false);
        assert(sb.readLogsOfKind("flow").some((r) => r.event === "stuck"));
      });

      // (b) maxStopBlocks = 2 (reset stuck count via step transition so brake fires independently)
      await ctx.withSandbox(async (sb) => {
        sb.writeConfig({ flowStuckAfter: 5, maxStopBlocks: 2 });
        sb.writeUserFile(
          "brake-cap.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^brake-go$",
            "---",
            "## facts",
            "from: command~^step\\b",
            "a: ok",
            "b: ok",
            "## s1",
            "when: a=?",
            "act: command~^step1\\b",
            "sets: a",
            "Do s1.",
            "## s2",
            "when: a=ok, b=?",
            "act: command~^step2\\b",
            "sets: b",
            "Do s2.",
            "## done",
            "when: b=ok",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "brake-cap-omp" });
        await omp.prompt("brake-go");

        // Stop block #1 at s1
        const st1 = await omp.stop("stop 1");
        assert(st1 && "decision" in st1 && st1.decision === "block");

        // Advance s1 -> s2 (resets stuck counter, keeps total blocks = 1)
        const c1 = await omp.toolCall("bash", { command: "step1" });
        await omp.toolResult("bash", { command: "step1" }, "FACT a=ok\n", { toolCallId: c1.callId });

        // Stop block #2 at s2
        const st2 = await omp.stop("stop 2");
        assert(st2 && "decision" in st2 && st2.decision === "block");

        // Stop #3 hits maxStopBlocks = 2 -> allowed + brake logged
        const st3 = await omp.stop("stop 3");
        assertEqual(st3, undefined);

        const brakeRow = sb.readLogsOfKind("flow").find((r) => r.event === "brake");
        assertDefined(brakeRow, "expected brake row when maxStopBlocks reached");
        assertEqual(brakeRow.delivered, false);
        assertMatches(String(brakeRow.reason ?? ""), /maxStopBlocks 2 reached/);
      });
    },
  },
];
