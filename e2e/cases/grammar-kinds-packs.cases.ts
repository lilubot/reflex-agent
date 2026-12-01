import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  assert,
  assertContains,
  assertDefined,
  assertEqual,
  assertNotContains,
} from "../lib/assert.ts";
import {
  ccAdditionalContext,
  ccBlockReason,
  ccIsAsk,
  ccIsBlocked,
  createCCDriver,
  runFlowCheck,
  runHookStdin,
  startOmpDriver,
} from "../lib/host-drivers.ts";
import type { E2ECase } from "../lib/types.ts";

const SHIPPED_PACKS = [
  "delegation-contract",
  "git-safety",
  "kill-switch",
  "node-pnpm",
  "python-uv",
  "quarantine-latch",
  "release-subroutines",
  "ship-director",
  "subagent-bind",
  "tdd-rail",
  "ttl-checkpoint",
  "verify-latch",
] as const;

function ruleMd(frontmatter: string[], body: string): string {
  return ["---", ...frontmatter, "---", body].join("\n");
}

function simpleDoneFlow(idPrompt: string, extraFrontmatter: string[] = []): string {
  return [
    "---",
    "flow: 1",
    `start: prompt text~^${idPrompt}$`,
    ...extraFrontmatter,
    "---",
    "## facts",
    "from: tool~^bash$",
    "x: ok",
    "",
    "## s1",
    "when: x=?",
    "act: tool~^bash$,command~^step$",
    "sets: x",
    "Run step.",
    "",
    "## done",
    "when: x=ok",
    "terminal: done",
    "Done.",
  ].join("\n");
}

export const CASES: E2ECase[] = [
  // =========================================================================
  // F-GRAMMAR-UNLESS-CMD — TIER 1 (5 Cases)
  // =========================================================================
  {
    id: "E2E-GRAM-UC-T1-01",
    tier: 1,
    area: 3,
    features: ["F-GRAMMAR-UNLESS-CMD"],
    wave: "v0.2-target",
    name: "unless: negation on ordinary tool, result, and prompt rules",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "push-guard.md",
          ruleMd(
            ["on: tool", 'match: tool~^bash$, cmd "git push"', 'unless: cmd "git push --dry-run"', "do: block"],
            "Push requires explicit confirmation.",
          ),
        );
        sb.writeUserFile(
          "result-err.md",
          ruleMd(
            ["on: result", "match: text~ERR", "unless: text~expected", "do: inject"],
            "RESULT_ERR_HINT",
          ),
        );
        sb.writeUserFile(
          "prompt-deploy.md",
          ruleMd(
            ["on: prompt", "match: text~deploy", "unless: text~staging", "do: inject"],
            "PROMPT_DEPLOY_HINT",
          ),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-uc-t1-01" });

        // 1. Positive tool match without unless match -> blocks
        const pushReal = await cc.preToolUse("Bash", { command: "git push origin feat" });
        assertEqual(pushReal.status, 0);
        assertEqual(ccIsBlocked(pushReal.json), true);
        assert(
          (ccBlockReason(pushReal.json) ?? "").endsWith("\n— reflex user/push-guard"),
          `unexpected block reason: ${ccBlockReason(pushReal.json)}`,
        );

        // 2. Dry-run exempted by unless: cmd "git push --dry-run"
        const pushDry = await cc.preToolUse("Bash", { command: "git push --dry-run origin feat" });
        assertEqual(pushDry.status, 0);
        assertEqual(ccIsBlocked(pushDry.json), false);
        assertEqual(pushDry.json, undefined);

        // 3. Result with "expected" exempted by unless: text~expected
        const resExpected = await cc.postToolUse("Bash", { command: "t" }, "ERR expected warning");
        assertEqual(resExpected.status, 0);
        assertNotContains(ccAdditionalContext(resExpected.json) ?? "", "RESULT_ERR_HINT");

        // 4. Result without "expected" injects
        const resFatal = await cc.postToolUse("Bash", { command: "t" }, "ERR fatal");
        assertEqual(resFatal.status, 0);
        assertContains(ccAdditionalContext(resFatal.json) ?? "", "RESULT_ERR_HINT");

        // 5. Prompt with "staging" exempted; "prod" injects
        const promptStaging = await cc.prompt("deploy staging");
        assertEqual(promptStaging.status, 0);
        assertNotContains(ccAdditionalContext(promptStaging.json) ?? "", "PROMPT_DEPLOY_HINT");

        const promptProd = await cc.prompt("deploy prod");
        assertEqual(promptProd.status, 0);
        assertContains(ccAdditionalContext(promptProd.json) ?? "", "PROMPT_DEPLOY_HINT");

        const fired = sb.readLogsOfKind("fired");
        assertEqual(fired.filter((r) => r.reflex === "push-guard").length, 1);
        assertEqual(fired.filter((r) => r.reflex === "result-err").length, 1);
        assertEqual(fired.filter((r) => r.reflex === "prompt-deploy").length, 1);
      });
    },
  },

  {
    id: "E2E-GRAM-UC-T1-02",
    tier: 1,
    area: 3,
    features: ["F-GRAMMAR-UNLESS-CMD"],
    wave: "v0.2-target",
    name: "unless: on flow act: and read: steps (flow:check + runtime progression)",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writeUserFile(
          "uc-flow.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^uc-flow$",
            "---",
            "## facts",
            "from: tool~^bash$",
            "status: clean",
            "pushed: yes",
            "",
            "## check",
            "when: status=?",
            'read: cmd "git status"',
            'unless: cmd "git status --ignored"',
            "sets: status",
            "Check repository status cleanly.",
            "",
            "## push",
            "when: status=clean, pushed=?",
            'act: cmd "git push"',
            'unless: cmd "git push --dry-run"',
            "sets: pushed",
            "Push the branch.",
            "",
            "## done",
            "when: pushed=yes",
            "terminal: done",
            "Flow complete.",
          ].join("\n"),
        );

        const fc = await runFlowCheck(ctx.repoRoot, [flowPath], { env: sb.env() });
        assertEqual(fc.status, 0, `flow:check failed: ${fc.stdout}\n${fc.stderr}`);

        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "gram-uc-t1-02" });
        const startRes = await omp.prompt("uc-flow");
        assert(startRes && "message" in startRes);
        assertContains(startRes.message.content, 'step "check"');

        // At check step: dry-run push is exempted by push step's unless: cmd "git push --dry-run"
        const dryRes = await omp.toolCall("bash", { command: "git push --dry-run origin feat" });
        assertEqual(dryRes.result, undefined);
        await omp.toolResult("bash", { command: "git push --dry-run origin feat" }, "ok", {
          toolCallId: dryRes.callId,
        });

        // Ignored status does NOT satisfy check's read: due to unless: cmd "git status --ignored"
        const ignCall = await omp.toolCall("bash", { command: "git status --ignored" });
        assertEqual(ignCall.result, undefined);
        const ignRes = await omp.toolResult("bash", { command: "git status --ignored" }, "FACT status=clean\n", {
          toolCallId: ignCall.callId,
        });
        assertNotContains(ignRes && "additionalContext" in ignRes ? ignRes.additionalContext : "", 'step "push"');
        assertEqual(sb.readLogsOfKind("flow").filter((r) => r.event === "facts").length, 0);

        // Clean git status advances to push
        const stCall = await omp.toolCall("bash", { command: "git status" });
        const stRes = await omp.toolResult("bash", { command: "git status" }, "FACT status=clean\n", {
          toolCallId: stCall.callId,
        });
        assert(stRes && "additionalContext" in stRes);
        assertContains(stRes.additionalContext, 'step "push"');

        // Real git push advances to done
        const pushCall = await omp.toolCall("bash", { command: "git push origin feat" });
        await omp.toolResult("bash", { command: "git push origin feat" }, "FACT pushed=yes\n", {
          toolCallId: pushCall.callId,
        });
        assert(sb.readLogsOfKind("flow").some((r) => r.flow === "user/uc-flow" && r.event === "done"));
      });
    },
  },

  {
    id: "E2E-GRAM-UC-T1-03",
    tier: 1,
    area: 3,
    features: ["F-GRAMMAR-UNLESS-CMD"],
    wave: "v0.2-target",
    name: 'Argv-aware cmd "git push" and alternation cmd "gh pr create|merge|ready"',
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "r-push.md",
          ruleMd(["on: tool", 'match: tool~^bash$, cmd "git push"', "do: block"], "Push blocked."),
        );
        sb.writeUserFile(
          "r-gh.md",
          ruleMd(["on: tool", 'match: tool~^bash$, cmd "gh pr create|merge|ready"', "do: block"], "GH PR action blocked."),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-uc-t1-03-cc" });
        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "gram-uc-t1-03-omp" });

        const positives: readonly [string, string][] = [
          ["git -C repo push origin feat", "user/r-push"],
          ["git -c http.sslVerify=false push", "user/r-push"],
          ["gh pr create --fill", "user/r-gh"],
          ["gh pr merge 42 --squash", "user/r-gh"],
          ["gh pr ready 42", "user/r-gh"],
        ];
        for (const [command, expectedAttr] of positives) {
          const ccRes = await cc.preToolUse("Bash", { command });
          assertEqual(ccIsBlocked(ccRes.json), true, `CC should block: ${command}`);
          assertContains(ccBlockReason(ccRes.json) ?? "", expectedAttr);

          const ompRes = await omp.toolCall("bash", { command });
          assert(ompRes.result && "block" in ompRes.result && ompRes.result.block === true, `OMP should block: ${command}`);
          assertContains(ompRes.result.reason, expectedAttr);
        }

        const firedBeforeNegs = sb.readLogsOfKind("fired").length;
        const negatives = ["git pull origin main", "gh pr list", "gh pr view 42"];
        for (const command of negatives) {
          const ccRes = await cc.preToolUse("Bash", { command });
          assertEqual(ccRes.status, 0);
          assertEqual(ccRes.json, undefined, `CC should allow: ${command}`);

          const ompRes = await omp.toolCall("bash", { command });
          assertEqual(ompRes.result, undefined, `OMP should allow: ${command}`);
        }
        assertEqual(sb.readLogsOfKind("fired").length, firedBeforeNegs);
      });
    },
  },

  {
    id: "E2E-GRAM-UC-T1-04",
    tier: 1,
    area: 3,
    features: ["F-GRAMMAR-UNLESS-CMD"],
    wave: "v0.2-target",
    name: "Env assignment and cd <dir> && prefix stripping with cmd and unless: cmd",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "r-push-dry.md",
          ruleMd(
            ["on: tool", 'match: tool~^bash$, cmd "git push"', 'unless: cmd "git push --dry-run"', "do: block"],
            "Push blocked without dry-run.",
          ),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-uc-t1-04" });

        for (const cmd of [
          'FOO=1 BAR="a b" cd sub && git push origin feat',
          "env CI=1 git push origin feat",
        ]) {
          const res = await cc.preToolUse("Bash", { command: cmd });
          assertEqual(ccIsBlocked(res.json), true, `expected block for: ${cmd}`);
          assertContains(ccBlockReason(res.json) ?? "", "— reflex user/r-push-dry");
        }

        for (const cmd of [
          "FOO=1 cd sub && git push --dry-run origin feat",
          "CD_DIR=x ENV=prod git push --dry-run",
        ]) {
          const res = await cc.preToolUse("Bash", { command: cmd });
          assertEqual(ccIsBlocked(res.json), false, `expected dry-run exemption for: ${cmd}`);
          assertEqual(res.json, undefined);
        }
      });
    },
  },

  {
    id: "E2E-GRAM-UC-T1-05",
    tier: 1,
    area: 3,
    features: ["F-GRAMMAR-UNLESS-CMD"],
    wave: "v0.2-target",
    name: "Pipeline and chain segmentation (&&, ||, ;, |, newline) without cross-segment unless: bypass",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "r-chain.md",
          ruleMd(
            ["on: tool", 'match: tool~^bash$, cmd "git push"', 'unless: cmd "git push --dry-run"', "do: block"],
            "Chained push blocked.",
          ),
        );
        sb.writeUserFile(
          "r-gh-pipe.md",
          ruleMd(
            ["on: tool", 'match: tool~^bash$, cmd "gh pr create|merge|ready"', "do: block"],
            "Piped PR mutation blocked.",
          ),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-uc-t1-05" });

        const expectedBlocks: readonly [string, string][] = [
          ["echo ok && git push origin feat", "user/r-chain"],
          ["true || git push origin feat", "user/r-chain"],
          ["git status; git push origin feat", "user/r-chain"],
          ["git status\ngit push origin feat", "user/r-chain"],
          ["git status | grep clean && gh pr create --fill", "user/r-gh-pipe"],
          ["git push --dry-run && git push origin feat", "user/r-chain"],
        ];

        for (const [command, attr] of expectedBlocks) {
          const res = await cc.preToolUse("Bash", { command });
          assertEqual(ccIsBlocked(res.json), true, `expected block for: ${JSON.stringify(command)}`);
          assertContains(ccBlockReason(res.json) ?? "", attr);
        }
      });
    },
  },

  // =========================================================================
  // F-GRAMMAR-UNLESS-CMD — TIER 2 (5 Cases)
  // =========================================================================
  {
    id: "E2E-GRAM-UC-T2-01",
    tier: 2,
    area: 3,
    features: ["F-GRAMMAR-UNLESS-CMD"],
    wave: "v0.2-target",
    name: "Quoted-argument and shell-comment immunity for cmd and unless: cmd",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "r-push-quote.md",
          ruleMd(
            ["on: tool", 'match: tool~^bash$, cmd "git push"', 'unless: cmd "git push --dry-run"', "do: block"],
            "Real push blocked.",
          ),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-uc-t2-01" });

        for (const safeCmd of [
          'echo "git push --force"',
          "printf 'gh pr merge 1'",
          'git commit -m "avoid git push"',
          "git status # git push",
        ]) {
          const res = await cc.preToolUse("Bash", { command: safeCmd });
          assertEqual(res.status, 0);
          assertEqual(ccIsBlocked(res.json), false, `quoted/comment command must pass: ${safeCmd}`);
          assertEqual(res.json, undefined);
        }

        const trapBypass = await cc.preToolUse("Bash", { command: 'echo "git push --dry-run" && git push origin feat' });
        assertEqual(ccIsBlocked(trapBypass.json), true, "quoted dry-run in echo must not exempt segment 2");
        assertContains(ccBlockReason(trapBypass.json) ?? "", "— reflex user/r-push-quote");
        assertEqual(sb.readLogsOfKind("fired").length, 1);
      });
    },
  },

  {
    id: "E2E-GRAM-UC-T2-02",
    tier: 2,
    area: 3,
    features: ["F-GRAMMAR-UNLESS-CMD"],
    wave: "v0.2-target",
    name: "Unclosed quotes / malformed shell syntax fail closed on unless: and never crash host",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "r-unclosed.md",
          ruleMd(
            ["on: tool", "match: tool~^bash$, command~git\\s+push", 'unless: cmd "git push --dry-run"', "do: block"],
            "Unclosed dry-run must fail closed.",
          ),
        );
        sb.writeUserFile(
          "r-cmd-only.md",
          ruleMd(
            ["on: tool", 'match: tool~^bash$, cmd "git push"', 'unless: cmd "git push --dry-run"', "do: block"],
            "Cmd-only guard.",
          ),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-uc-t2-02-cc" });
        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "gram-uc-t2-02-omp" });

        // Unclosed quote must NOT falsely satisfy unless: cmd "git push --dry-run"
        const ccDryUnclosed = await cc.preToolUse("Bash", { command: 'git push --dry-run "unclosed' });
        assertEqual(ccDryUnclosed.status, 0);
        assertEqual(ccIsBlocked(ccDryUnclosed.json), true);
        assertContains(ccBlockReason(ccDryUnclosed.json) ?? "", "user/r-unclosed");

        const ompDryUnclosed = await omp.toolCall("bash", { command: 'git push --dry-run "unclosed' });
        assert(ompDryUnclosed.result && "block" in ompDryUnclosed.result && ompDryUnclosed.result.block === true);

        // Malformed input against cmd-only rule never crashes host
        const ccPushUnclosed = await cc.preToolUse("Bash", { command: 'git push "unclosed' });
        assertEqual(ccPushUnclosed.status, 0);
        await omp.toolCall("bash", { command: 'git push "unclosed' });
      });
    },
  },

  {
    id: "E2E-GRAM-UC-T2-03",
    tier: 2,
    area: 3,
    features: ["F-GRAMMAR-UNLESS-CMD"],
    wave: "v0.2-target",
    name: 'Malformed cmd "", unclosed cmd ", and empty unless: rejected at load',
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile("bad-empty-cmd.md", ruleMd(["on: tool", 'match: cmd ""', "do: block"], "bad"));
        sb.writeUserFile("bad-unclosed-cmd.md", ruleMd(["on: tool", 'match: cmd "git push', "do: block"], "bad"));
        sb.writeUserFile("bad-empty-unless.md", ruleMd(["on: tool", "match: command~foo", "unless:", "do: block"], "bad"));

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-uc-t2-03" });
        const st = await cc.status();
        assertEqual(st.status, 0);
        assertContains(st.stdout, "3 invalid");
        assertContains(st.stdout, "0 loaded");

        const ss = await cc.sessionStart();
        assertEqual(ss.status, 0);
        assertDefined(ss.json);
        assertContains(ss.json.systemMessage ?? "", "3 invalid rule file(s)");

        const call = await cc.preToolUse("Bash", { command: "git push" });
        assertEqual(call.status, 0);
        assertEqual(call.json, undefined);
        assertEqual(sb.readLogsOfKind("fired").length, 0);
      });
    },
  },

  {
    id: "E2E-GRAM-UC-T2-04",
    tier: 2,
    area: 3,
    features: ["F-GRAMMAR-UNLESS-CMD"],
    wave: "v0.2-target",
    name: "Invalid unless: clauses (llm: in flow, unknown field, wrong-event field) rejected",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const badFlow = sb.writeFile(
          join(sb.out, "bad-unless-llm.md"),
          [
            "---",
            "flow: 1",
            "start: prompt text~^go$",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: ok",
            "",
            "## s1",
            "when: x=?",
            'act: cmd "git status"',
            'unless: llm:"is it safe"',
            "sets: x",
            "Check status.",
            "",
            "## done",
            "when: x=ok",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const fc = await runFlowCheck(ctx.repoRoot, [badFlow], { env: sb.env() });
        assertEqual(fc.status, 1, "flow with unless: llm: must fail static check");
        assert(/llm|unless|invalid/i.test(`${fc.stdout}\n${fc.stderr}`));

        sb.writeUserFile(
          "bad-unless-field.md",
          ruleMd(["on: tool", "match: command~a", "unless: bogus~x", "do: block"], "bad"),
        );
        sb.writeUserFile(
          "bad-unless-event.md",
          ruleMd(["on: tool", "match: command~a", "unless: text~x", "do: block"], "bad"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-uc-t2-04" });
        const st = await cc.status();
        assertEqual(st.status, 0);
        assertContains(st.stdout, "2 invalid");
        assertContains(st.stdout, "0 loaded");
        assertContains(st.stdout, 'field "bogus"');
        assertContains(st.stdout, 'field "text"');

        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "gram-uc-t2-04-omp" });
        await omp.command("status");
        assertContains(omp.lastNotify() ?? "", "2 invalid");
      });
    },
  },

  {
    id: "E2E-GRAM-UC-T2-05",
    tier: 2,
    area: 3,
    features: ["F-GRAMMAR-UNLESS-CMD"],
    wave: "v0.2-target",
    name: "unless: comma-AND composition and INPUT_CAP (20,000 UTF-16 units) end-anchor $ fail-closed",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "r-and-unless.md",
          ruleMd(
            ["on: tool", "match: tool~^bash$", "unless: tool~^bash$,command~--dry-run", "do: inject"],
            "AND_UNLESS_BODY",
          ),
        );
        sb.writeUserFile(
          "r-cap-unless.md",
          ruleMd(
            ["on: result", "match: text~^ERR", "unless: text~safe$", "do: inject"],
            "CAP_UNLESS_BODY",
          ),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-uc-t2-05" });

        // 1. Comma-AND unless suppresses when both clauses match
        const exempted = await cc.preToolUse("Bash", { command: "echo hi --dry-run" });
        assertNotContains(ccAdditionalContext(exempted.json) ?? "", "AND_UNLESS_BODY");

        const active = await cc.preToolUse("Bash", { command: "echo hi" });
        assertContains(ccAdditionalContext(active.json) ?? "", "AND_UNLESS_BODY");

        // 2. Short output matches unless: text~safe$; >20k output fails $ past INPUT_CAP (cannot exempt)
        const shortSafe = await cc.postToolUse("Bash", { command: "c" }, "ERR ok safe");
        assertNotContains(ccAdditionalContext(shortSafe.json) ?? "", "CAP_UNLESS_BODY");

        const longSafe = await cc.postToolUse("Bash", { command: "c" }, `ERR ${"x".repeat(20_020)} safe`);
        assertContains(
          ccAdditionalContext(longSafe.json) ?? "",
          "CAP_UNLESS_BODY",
          "unless: text~safe$ must fail closed past 20k INPUT_CAP",
        );
      });
    },
  },

  // =========================================================================
  // F-GRAMMAR-GLOB-MCP-REDOS — TIER 1 (5 Cases)
  // =========================================================================
  {
    id: "E2E-GRAM-GM-T1-01",
    tier: 1,
    area: 3,
    features: ["F-GRAMMAR-GLOB-MCP-REDOS"],
    wave: "v0.2-target",
    name: "path_glob:src/**/*.ts with unless: path_glob:**/*.test.ts on CC and OMP (paths[])",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "ts-guard.md",
          ruleMd(
            [
              "on: tool",
              "match: tool~^(?:edit|write)$, path_glob:src/**/*.ts",
              "unless: path_glob:**/*.test.ts",
              "do: block",
            ],
            "Source TS edit guarded.",
          ),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-gm-t1-01-cc" });
        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "gram-gm-t1-01-omp" });

        for (const p of ["src/index.ts", "src/core/deep/util.ts"]) {
          const res = await cc.preToolUse("Edit", { file_path: p });
          assertEqual(ccIsBlocked(res.json), true, `expected block for ${p}`);
          assertContains(ccBlockReason(res.json) ?? "", "— reflex user/ts-guard");
        }

        for (const p of ["src/index.test.ts", "src/core/deep/util.test.ts", "docs/readme.md"]) {
          const res = await cc.preToolUse("Edit", { file_path: p });
          assertEqual(res.status, 0);
          assertEqual(res.json, undefined, `expected allow for ${p}`);
        }

        const ompMulti = await omp.toolCall("edit", { paths: ["docs/a.md", "src/a.ts"] });
        assert(ompMulti.result && "block" in ompMulti.result && ompMulti.result.block === true);
        assertContains(ompMulti.result.reason, "— reflex user/ts-guard");
      });
    },
  },

  {
    id: "E2E-GRAM-GM-T1-02",
    tier: 1,
    area: 3,
    features: ["F-GRAMMAR-GLOB-MCP-REDOS"],
    wave: "v0.2-target",
    name: "Glob ? (single non-/ char) and * (single segment only) boundary semantics",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "glob-star.md",
          ruleMd(["on: tool", "match: tool~^edit$, path_glob:src/*.ts", "do: inject"], "HIT_STAR"),
        );
        sb.writeUserFile(
          "glob-q.md",
          ruleMd(["on: tool", "match: tool~^edit$, path_glob:src/v?/app.ts", "do: inject"], "HIT_Q"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-gm-t1-02" });

        const r1 = await cc.preToolUse("Edit", { file_path: "src/a.ts" });
        assertContains(ccAdditionalContext(r1.json) ?? "", "HIT_STAR");
        assertNotContains(ccAdditionalContext(r1.json) ?? "", "HIT_Q");

        for (const nonHit of ["src/sub/a.ts", "src/a.tsx", "src/v10/app.ts", "src/v/app.ts"]) {
          const res = await cc.preToolUse("Edit", { file_path: nonHit });
          assertEqual(res.status, 0);
          assertEqual(res.json, undefined, `expected no glob match for ${nonHit}`);
        }

        for (const qHit of ["src/v1/app.ts", "src/va/app.ts"]) {
          await cc.postToolBatch();
          const res = await cc.preToolUse("Edit", { file_path: qHit });
          assertContains(ccAdditionalContext(res.json) ?? "", "HIT_Q");
          assertNotContains(ccAdditionalContext(res.json) ?? "", "HIT_STAR");
        }
      });
    },
  },

  {
    id: "E2E-GRAM-GM-T1-03",
    tier: 1,
    area: 3,
    features: ["F-GRAMMAR-GLOB-MCP-REDOS"],
    wave: "v0.2-target",
    name: "Windows backslash normalization in path_glob: and unless: path_glob:",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "win-glob.md",
          ruleMd(
            [
              "on: tool",
              "match: tool~^(?:edit|write)$, path_glob:**/src/**/*.ts",
              "unless: path_glob:**/*.test.ts",
              "do: block",
            ],
            "Windows path TS guarded.",
          ),
        );
        sb.writeUserFile(
          "win-mig.md",
          ruleMd(["on: tool", "match: tool~^edit$, path_glob:**/migrations/*.sql", "do: inject"], "HIT_WIN_MIG"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-gm-t1-03-cc" });
        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "gram-gm-t1-03-omp" });

        for (const winPath of ["src\\core\\app.ts", "C:\\work\\repo\\src\\nested\\mod.ts"]) {
          const ccRes = await cc.preToolUse("Edit", { file_path: winPath });
          assertEqual(ccIsBlocked(ccRes.json), true, `CC should block ${winPath}`);
          assertContains(ccBlockReason(ccRes.json) ?? "", "— reflex user/win-glob");

          const ompRes = await omp.toolCall("edit", { path: winPath });
          assert(ompRes.result && "block" in ompRes.result && ompRes.result.block === true, `OMP should block ${winPath}`);
        }

        const ccTest = await cc.preToolUse("Edit", { file_path: "src\\core\\app.test.ts" });
        assertEqual(ccTest.json, undefined);
        const ompTest = await omp.toolCall("edit", { path: "src\\core\\app.test.ts" });
        assertEqual(ompTest.result, undefined);

        const ccMig = await cc.preToolUse("Edit", { file_path: "C:\\repo\\migrations\\001.sql" });
        assertContains(ccAdditionalContext(ccMig.json) ?? "", "HIT_WIN_MIG");
        const ompMig = await omp.toolCall("edit", { path: "C:\\repo\\migrations\\001.sql" });
        assert(ompMig.result && "additionalContext" in ompMig.result);
        assertContains(ompMig.result.additionalContext, "HIT_WIN_MIG");
      });
    },
  },

  {
    id: "E2E-GRAM-GM-T1-04",
    tier: 1,
    area: 3,
    features: ["F-GRAMMAR-GLOB-MCP-REDOS"],
    wave: "v0.2-target",
    name: "MCP args.<dotpath>~<regex> top-level, nested (args.repo.owner~^acme$), and scalar coercion",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "mcp-close.md",
          ruleMd(
            [
              "on: tool",
              "match: tool~^mcp__github__, args.state~^closed$, args.repo.owner~^acme$",
              "do: block",
            ],
            "Closing acme issues requires release flow.",
          ),
        );
        sb.writeUserFile(
          "mcp-scalar.md",
          ruleMd(
            ["on: tool", "match: tool~^mcp__db__, args.force~^true$, args.limit~^(?:10|20)$", "do: ask"],
            "Confirm destructive DB operation.",
          ),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-gm-t1-04-cc" });
        let confirmCalls = 0;
        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "gram-gm-t1-04-omp",
          confirm: async () => {
            confirmCalls++;
            return false;
          },
        });

        // 1. Nested + top-level MCP args hit block
        const ccHit = await cc.preToolUse("mcp__github__update_issue", {
          state: "closed",
          repo: { owner: "acme", name: "x" },
        });
        assertEqual(ccIsBlocked(ccHit.json), true);
        assertContains(ccBlockReason(ccHit.json) ?? "", "— reflex user/mcp-close");

        const ompHit = await omp.toolCall("mcp__github__update_issue", {
          state: "closed",
          repo: { owner: "acme", name: "x" },
        });
        assert(ompHit.result && "block" in ompHit.result && ompHit.result.block === true);
        assertContains(ompHit.result.reason, "— reflex user/mcp-close");

        // 2 & 3. Partial mismatches pass
        for (const payload of [
          { state: "open", repo: { owner: "acme" } },
          { state: "closed", repo: { owner: "other" } },
        ]) {
          const ccMiss = await cc.preToolUse("mcp__github__update_issue", payload);
          assertEqual(ccMiss.json, undefined);
          const ompMiss = await omp.toolCall("mcp__github__update_issue", payload);
          assertEqual(ompMiss.result, undefined);
        }

        // 4. Scalar coercion (boolean true, number 10) triggers ask
        const ccAsk = await cc.preToolUse("mcp__db__drop", { force: true, limit: 10 });
        assertEqual(ccIsAsk(ccAsk.json), true);

        const ompAsk = await omp.toolCall("mcp__db__drop", { force: true, limit: 10 });
        assertEqual(confirmCalls, 1);
        assert(ompAsk.result && "block" in ompAsk.result && ompAsk.result.block === true);
      });
    },
  },

  {
    id: "E2E-GRAM-GM-T1-05",
    tier: 1,
    area: 3,
    features: ["F-GRAMMAR-GLOB-MCP-REDOS"],
    wave: "v0.2-target",
    name: "path_glob: and args.<dotpath>~ in flows (start:, act:, ok:)",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writeUserFile(
          "mcp-flow.md",
          [
            "---",
            "flow: 1",
            "start: tool tool~^edit$,path_glob:migrations/**/*.sql",
            "---",
            "## facts",
            "verified: yes",
            "",
            "## gate",
            "when: verified=?",
            "act: tool~^mcp__ci__,args.env.name~^staging$",
            "ok: => verified=yes",
            "Run staging CI verification.",
            "",
            "## done",
            "when: verified=yes",
            "terminal: done",
            "Migration verified in staging.",
          ].join("\n"),
        );

        const fc = await runFlowCheck(ctx.repoRoot, [flowPath], { env: sb.env() });
        assertEqual(fc.status, 0, `flow:check failed: ${fc.stdout}\n${fc.stderr}`);

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-gm-t1-05" });

        // Start flow via matching migration edit (start: tool delivers opening step on PreToolUse when not mid-batch)
        const e1 = await cc.preToolUse("Edit", { file_path: "migrations/2026/001.sql" });
        assertContains(ccAdditionalContext(e1.json) ?? "", 'step "gate"');
        await cc.postToolUse("Edit", { file_path: "migrations/2026/001.sql" }, {}, { toolUseId: e1.callId });
        await cc.postToolBatch();

        // Wrong args.env.name ("prod") does NOT advance gate
        const cProd = await cc.preToolUse("mcp__ci__run", { env: { name: "prod" } });
        await cc.postToolUse("mcp__ci__run", { env: { name: "prod" } }, "ok", { toolUseId: cProd.callId });
        await cc.postToolBatch();
        assertEqual(sb.readLogsOfKind("flow").some((r) => r.event === "done"), false);

        // Matching args.env.name ("staging") completes gate -> done
        const cStg = await cc.preToolUse("mcp__ci__run", { env: { name: "staging" } });
        await cc.postToolUse("mcp__ci__run", { env: { name: "staging" } }, "ok", { toolUseId: cStg.callId });
        await cc.postToolBatch();
        assertEqual(sb.readLogsOfKind("flow").some((r) => r.flow === "user/mcp-flow" && r.event === "done"), true);
      });
    },
  },

  // =========================================================================
  // F-GRAMMAR-GLOB-MCP-REDOS — TIER 2 (5 Cases)
  // =========================================================================
  {
    id: "E2E-GRAM-GM-T2-01",
    tier: 2,
    area: 3,
    features: ["F-GRAMMAR-GLOB-MCP-REDOS"],
    wave: "v0.2-target",
    name: "Missing dotpath, null, array, non-object tool_input, and prototype keys on args.<dotpath>~",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "args-nested.md",
          ruleMd(["on: tool", "match: tool~^mcp__, args.repo.owner~^acme$", "do: block"], "blocked"),
        );
        sb.writeUserFile(
          "args-proto.md",
          ruleMd(["on: tool", "match: tool~^mcp__, args.constructor~.", "do: block"], "proto blocked"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-gm-t2-01-cc" });
        const st = await cc.status();
        assertEqual(st.status, 0);
        assertContains(st.stdout, "2 loaded");
        assertNotContains(st.stdout, "invalid");

        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "gram-gm-t2-01-omp" });

        // Positive control: nested dotpath matches and blocks on both CC and OMP
        const ccHit = await cc.preToolUse("mcp__t", { repo: { owner: "acme" } });
        assertEqual(ccIsBlocked(ccHit.json), true);
        assertContains(ccBlockReason(ccHit.json) ?? "", "user/args-nested");
        const ompHit = await omp.toolCall("mcp__t", { repo: { owner: "acme" } });
        assert(ompHit.result && "block" in ompHit.result && ompHit.result.block === true);
        const baselineFires = sb.readLogsOfKind("fired").length;
        assertEqual(baselineFires, 2);

        const inputs: Record<string, unknown>[] = [
          {},
          { repo: null },
          { repo: ["acme"] },
          { repo: { owner: null } },
          { x: 1 },
        ];
        for (const payload of inputs) {
          const ccRes = await cc.preToolUse("mcp__t", payload);
          assertEqual(ccRes.status, 0);
          assertEqual(ccRes.json, undefined, `must not match ${JSON.stringify(payload)}`);

          const ompRes = await omp.toolCall("mcp__t", payload);
          assertEqual(ompRes.result, undefined, `OMP must not match ${JSON.stringify(payload)}`);
        }

        // Non-object tool_input passed directly on PreToolUse stdin
        const rawRes = await runHookStdin(
          ctx.repoRoot,
          "dist/reflex-cc.js",
          "PreToolUse",
          {
            session_id: "gram-gm-t2-01-raw",
            cwd: sb.repo,
            hook_event_name: "PreToolUse",
            tool_name: "mcp__t",
            tool_input: "str",
            tool_use_id: "raw-1",
          },
          { cwd: sb.repo, env: sb.env() },
        );
        assertEqual(rawRes.status, 0);
        assertEqual(rawRes.stdout.trim(), "");
        assertEqual(sb.readLogsOfKind("fired").length, baselineFires);
      });
    },
  },

  {
    id: "E2E-GRAM-GM-T2-02",
    tier: 2,
    area: 3,
    features: ["F-GRAMMAR-GLOB-MCP-REDOS"],
    wave: "v0.2-target",
    name: "Invalid / empty path_glob: and args. syntax + wrong-event args. rejected at load",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile("bad-glob-empty.md", ruleMd(["on: tool", "match: path_glob:", "do: block"], "bad"));
        sb.writeUserFile("bad-glob-bracket.md", ruleMd(["on: tool", "match: path_glob:src/[unclosed", "do: block"], "bad"));
        sb.writeUserFile("bad-args-empty.md", ruleMd(["on: tool", "match: args.", "do: block"], "bad"));
        sb.writeUserFile("bad-args-trail.md", ruleMd(["on: tool", "match: args.repo.", "do: block"], "bad"));
        sb.writeUserFile("bad-args-noregex.md", ruleMd(["on: tool", "match: args.state~", "do: block"], "bad"));
        sb.writeUserFile("bad-args-event.md", ruleMd(["on: prompt", "match: args.state~ok", "do: inject"], "bad"));

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-gm-t2-02" });
        const st = await cc.status();
        assertEqual(st.status, 0);
        assertContains(st.stdout, "6 invalid");
        assertContains(st.stdout, "0 loaded");

        const ss = await cc.sessionStart();
        assertEqual(ss.status, 0);
        assertDefined(ss.json);
        assertContains(ss.json.systemMessage ?? "", "6 invalid rule file(s)");
      });
    },
  },

  {
    id: "E2E-GRAM-GM-T2-03",
    tier: 2,
    area: 3,
    features: ["F-GRAMMAR-GLOB-MCP-REDOS"],
    wave: "v0.2-target",
    name: "Bounded ReDoS-safe validator rejects catastrophic backtracking patterns at load",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile("redos-1.md", ruleMd(["on: tool", "match: (a+)+", "do: block"], "bad"));
        sb.writeUserFile("redos-2.md", ruleMd(["on: tool", "match: (a|a)+", "do: block"], "bad"));
        sb.writeUserFile("redos-3.md", ruleMd(["on: tool", "match: ([a-z]+)*", "do: block"], "bad"));
        sb.writeUserFile("redos-4.md", ruleMd(["on: tool", "match: tool~^mcp__, args.x~(a+){2,}", "do: block"], "bad"));
        sb.writeUserFile("redos-5.md", ruleMd(["on: tool", "match: x", "unless: (a+)+", "do: block"], "bad"));
        sb.writeUserFile("redos-6.md", ruleMd(["on: tool", "match: x", "when: remote~(a+)+", "do: block"], "bad"));

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-gm-t2-03", timeoutMs: 2_000 });
        const st = await cc.status();
        assertEqual(st.status, 0);
        assertContains(st.stdout, "6 invalid");
        assertContains(st.stdout, "0 loaded");
        assertNotContains(st.stdout, "unknown frontmatter key");

        const res = await cc.preToolUse("Bash", { command: "aaaaaaaaaaaaaaaaaaaaaaaaaaaa!" });
        assertEqual(res.timedOut, false);
        assertEqual(res.status, 0);
        assertEqual(res.json, undefined);
      });
    },
  },

  {
    id: "E2E-GRAM-GM-T2-04",
    tier: 2,
    area: 3,
    features: ["F-GRAMMAR-GLOB-MCP-REDOS"],
    wave: "v0.2-target",
    name: "300/301-char cap across match:, unless:, args.x~ + preservation of valid lookbehind/comma-AND rules",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile("ok-300.md", ruleMd(["on: tool", `match: ${"a".repeat(300)}`, "do: block"], "ok 300"));
        sb.writeUserFile(
          "legacy-ok.md",
          ruleMd(
            ["on: tool", "match: tool~^(?:edit|write)$,path~^src/[a-z]{2,4}\\.ts$,command~(?<=a|bc)d", "do: inject"],
            "ok legacy",
          ),
        );
        sb.writeUserFile("over-301.md", ruleMd(["on: tool", `match: ${"a".repeat(301)}`, "do: block"], "bad"));
        sb.writeUserFile(
          "unless-301.md",
          ruleMd(["on: tool", "match: x", `unless: ${"a".repeat(301)}`, "do: block"], "bad"),
        );
        sb.writeUserFile(
          "args-301.md",
          ruleMd(["on: tool", `match: tool~^mcp__, args.x~${"a".repeat(301)}`, "do: block"], "bad"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-gm-t2-04" });
        const st = await cc.status();
        assertEqual(st.status, 0);
        assertContains(st.stdout, "2 loaded");
        assertContains(st.stdout, "3 invalid");
        for (const badName of ["over-301.md", "unless-301.md", "args-301.md"]) {
          const line = st.stdout.split(/\r?\n/).find((l) => l.includes(badName));
          assertDefined(line, `expected error line for ${badName} in:\n${st.stdout}`);
          assertContains(line, "301 chars, cap 300", `expected 301-char cap diagnostic for ${badName}`);
        }
      });
    },
  },

  {
    id: "E2E-GRAM-GM-T2-05",
    tier: 2,
    area: 3,
    features: ["F-GRAMMAR-GLOB-MCP-REDOS"],
    wave: "v0.2-target",
    name: "INPUT_CAP (20,000 UTF-16 units) on args.<dotpath>~ and path_glob:",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "args-end.md",
          ruleMd(["on: tool", "match: tool~^mcp__, args.payload~tail$", "do: block"], "TAIL_BLOCK"),
        );
        sb.writeUserFile(
          "args-head.md",
          ruleMd(["on: tool", "match: tool~^mcp__, args.payload~^head", "do: inject"], "ARGS_HEAD_HIT"),
        );
        sb.writeUserFile(
          "glob-long.md",
          ruleMd(["on: tool", "match: tool~^edit$, path_glob:src/**/*.ts", "do: inject"], "GLOB_LONG_HIT"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "gram-gm-t2-05" });

        const mcpRes = await cc.preToolUse("mcp__t", { payload: `head${"x".repeat(20_050)}tail` });
        assertEqual(mcpRes.status, 0);
        assertEqual(ccIsBlocked(mcpRes.json), false, "$ anchor past INPUT_CAP must return false");
        assertContains(ccAdditionalContext(mcpRes.json) ?? "", "ARGS_HEAD_HIT");

        const longEdit = await cc.preToolUse("Edit", { file_path: `src/${"a/".repeat(10_100)}f.ts` });
        assertEqual(longEdit.timedOut, false);
        assertEqual(longEdit.status, 0);
      });
    },
  },

  // =========================================================================
  // F-KINDS-PROFILES — TIER 1 (5 Cases)
  // =========================================================================
  {
    id: "E2E-KIND-T1-01",
    tier: 1,
    area: 4,
    features: ["F-KINDS-PROFILES"],
    wave: "v0.2-target",
    name: "when: kind:<role> via REFLEX_KIND gates rules and flows on CC and OMP",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "coder-only.md",
          ruleMd(["on: tool", "match: command~deploy", "when: kind:coder", "do: block"], "Coder cannot deploy."),
        );
        sb.writeUserFile(
          "reviewer-only.md",
          ruleMd(["on: tool", "match: command~deploy", "when: kind:reviewer", "do: inject"], "REVIEWER_DEPLOY_HINT"),
        );
        sb.writeUserFile("coder-flow.md", simpleDoneFlow("go", ["when: kind:coder"]));

        const ccCoder = createCCDriver({ sandbox: sb, sessionId: "kind-t1-01-coder" });
        const coderTool = await ccCoder.preToolUse("Bash", { command: "deploy" }, {}, { REFLEX_KIND: "coder" });
        assertEqual(ccIsBlocked(coderTool.json), true);
        assertContains(ccBlockReason(coderTool.json) ?? "", "— reflex user/coder-only");
        const coderPrompt = await ccCoder.prompt("go", {}, { REFLEX_KIND: "coder" });
        assertContains(ccAdditionalContext(coderPrompt.json) ?? "", 'step "s1"');

        const ccReviewer = createCCDriver({ sandbox: sb, sessionId: "kind-t1-01-rev" });
        const revTool = await ccReviewer.preToolUse("Bash", { command: "deploy" }, {}, { REFLEX_KIND: "reviewer" });
        assertEqual(ccIsBlocked(revTool.json), false);
        assertContains(ccAdditionalContext(revTool.json) ?? "", "REVIEWER_DEPLOY_HINT");
        const revPrompt = await ccReviewer.prompt("go", {}, { REFLEX_KIND: "reviewer" });
        assertEqual(revPrompt.json, undefined);

        const ompCoder = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "kind-t1-01-omp",
          env: { REFLEX_KIND: "coder" },
        });
        const ompRes = await ompCoder.toolCall("bash", { command: "deploy" });
        assert(ompRes.result && "block" in ompRes.result && ompRes.result.block === true);
        assertContains(ompRes.result.reason, "— reflex user/coder-only");
      });
    },
  },

  {
    id: "E2E-KIND-T1-02",
    tier: 1,
    area: 4,
    features: ["F-KINDS-PROFILES"],
    wave: "v0.2-target",
    name: "when: kind:reviewer via OMP reflex-bind: kind=reviewer and ctx.agent.name",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "rev-guard.md",
          ruleMd(["on: tool", "match: tool~^write$, path~src/", "when: kind:reviewer", "do: block"], "Reviewer is read-only on src/."),
        );
        sb.writeUserFile(
          "coder-guard.md",
          ruleMd(["on: tool", "match: tool~^write$, path~src/", "when: kind:coder", "do: block"], "Coder guard."),
        );

        // 1. reflex-bind: kind=reviewer overrides generic ctx.agent.name="worker"
        const ompBind = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "kind-t1-02-bind",
          agent: { kind: "sub", id: "s1", name: "worker", depth: 1 },
          branch: [{ type: "session_init", task: "Review PR.\nreflex-bind: kind=reviewer" }],
        });
        const bindRes = await ompBind.toolCall("write", { path: "src/a.ts" });
        assert(bindRes.result && "block" in bindRes.result && bindRes.result.block === true);
        assertContains(bindRes.result.reason, "— reflex user/rev-guard");

        // 2. Fallback to ctx.agent.name="reviewer" when REFLEX_KIND and reflex-bind: kind= are absent
        const ompName = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "kind-t1-02-name",
          agent: { kind: "sub", id: "s2", name: "reviewer", depth: 1 },
        });
        const nameRes = await ompName.toolCall("write", { path: "src/a.ts" });
        assert(nameRes.result && "block" in nameRes.result && nameRes.result.block === true);
        assertContains(nameRes.result.reason, "— reflex user/rev-guard");

        const fired = sb.readLogsOfKind("fired");
        assertEqual(fired.some((r) => r.reflex === "coder-guard"), false);
      });
    },
  },

  {
    id: "E2E-KIND-T1-03",
    tier: 1,
    area: 4,
    features: ["F-KINDS-PROFILES"],
    wave: "v0.2-target",
    name: "when: model~haiku and when: env:prod gating across rules and flows",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "haiku-hint.md",
          ruleMd(["on: prompt", "match: .*", "when: model~haiku", "do: inject"], "HAIKU_HINT"),
        );
        sb.writeUserFile(
          "prod-guard.md",
          ruleMd(["on: tool", "match: command~db-migrate", "when: env:prod", "do: block"], "Prod migration blocked."),
        );
        sb.writeUserFile(
          "prod-haiku.md",
          ruleMd(["on: tool", "match: command~drop", "when: model~haiku, env:prod", "do: block"], "Haiku prod drop blocked."),
        );
        sb.writeUserFile("prod-flow.md", simpleDoneFlow("prod-go", ["when: env:prod"]));

        const runMatrix = async (sessionId: string, model: string, envName: string) => {
          const cc = createCCDriver({ sandbox: sb, sessionId });
          const env = { REFLEX_MODEL: model, REFLEX_ENV: envName };
          const p = await cc.hook("UserPromptSubmit", { prompt: "prod-go", model }, env);
          const migrate = await cc.hook(
            "PreToolUse",
            { tool_name: "Bash", tool_input: { command: "db-migrate" }, tool_use_id: `${sessionId}-m`, model },
            env,
          );
          const drop = await cc.hook(
            "PreToolUse",
            { tool_name: "Bash", tool_input: { command: "drop" }, tool_use_id: `${sessionId}-d`, model },
            env,
          );
          return { p, migrate, drop };
        };

        // 1. haiku + prod
        const hp = await runMatrix("kind-t1-03-hp", "claude-haiku-4-5", "prod");
        assertContains(ccAdditionalContext(hp.p.json) ?? "", "HAIKU_HINT");
        assertContains(ccAdditionalContext(hp.p.json) ?? "", 'step "s1"');
        assertEqual(ccIsBlocked(hp.migrate.json), true);
        assertEqual(ccIsBlocked(hp.drop.json), true);

        // 2. sonnet + prod
        const sp = await runMatrix("kind-t1-03-sp", "claude-sonnet-4-5", "prod");
        assertNotContains(ccAdditionalContext(sp.p.json) ?? "", "HAIKU_HINT");
        assertContains(ccAdditionalContext(sp.p.json) ?? "", 'step "s1"');
        assertEqual(ccIsBlocked(sp.migrate.json), true);
        assertEqual(ccIsBlocked(sp.drop.json), false);

        // 3. haiku + dev
        const hd = await runMatrix("kind-t1-03-hd", "claude-haiku-4-5", "dev");
        assertContains(ccAdditionalContext(hd.p.json) ?? "", "HAIKU_HINT");
        assertNotContains(ccAdditionalContext(hd.p.json) ?? "", 'step "s1"');
        assertEqual(ccIsBlocked(hd.migrate.json), false);
        assertEqual(ccIsBlocked(hd.drop.json), false);
      });
    },
  },

  {
    id: "E2E-KIND-T1-04",
    tier: 1,
    area: 4,
    features: ["F-KINDS-PROFILES"],
    wave: "v0.2-target",
    name: "<home>/profiles.json auto-trusted 3-role team (researcher, coder, deployer)",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.copyShippedPacks(["git-safety", "tdd-rail", "verify-latch", "ship-director", "release-subroutines"]);
        sb.writePackFile(
          "citation-pack",
          "pack.json",
          JSON.stringify(
            {
              name: "citation-pack",
              version: "0.2.0",
              description: "Citation check pack",
              reflexMin: "0.2.0",
              depends: [],
            },
            null,
            2,
          ),
        );
        sb.writePackFile(
          "citation-pack",
          "citation-check.md",
          [
            "---",
            "flow: 1",
            "start: parent",
            "---",
            "## facts",
            "from: tool~^bash$",
            "cited: ok",
            "",
            "## cite",
            "when: cited=?",
            "act: command~^check-cite",
            "sets: cited",
            "Verify citations.",
            "",
            "## done",
            "when: cited=ok",
            "terminal: done",
            "Cited.",
          ].join("\n"),
        );
        sb.writeUserFile(
          "write-outside.md",
          ruleMd(["on: tool", "match: tool~^(?:edit|write)$, outside~.", "do: block"], "Write outside profile roots."),
        );
        // Auto-trusted <home>/profiles.json (no trust.json needed)
        sb.writeUserFile(
          "profiles.json",
          JSON.stringify(
            {
              kinds: {
                researcher: { write: "none", packs: ["git-safety"], flows: ["pack/citation-check"] },
                coder: { packs: ["tdd-rail", "verify-latch"] },
                deployer: { packs: ["ship-director", "tdd-rail", "release-subroutines"] },
              },
            },
            null,
            2,
          ),
        );

        // 1. Researcher: write:none enforced, citation-check active, ship-director/tdd-rail NOT active
        const ompRes = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "profile-researcher",
          env: { REFLEX_KIND: "researcher" },
        });
        const wRes = await ompRes.toolCall("write", { path: "src/a.ts", content: "x" });
        assert(wRes.result && "block" in wRes.result && wRes.result.block === true, "researcher write must block");
        assertContains(wRes.result.reason, "user/write-outside");

        await ompRes.prompt("use ship-director");
        await ompRes.prompt("use tdd-rail");
        const stopRes = await ompRes.stop("done");
        assert(stopRes && "decision" in stopRes && stopRes.decision === "block", "citation-check flow must block stop");
        assertContains(stopRes.reason, "pack/citation-check");
        assertEqual(sb.readLogsOfKind("flow").some((r) => r.flow === "pack/ship-director"), false);
        assertEqual(sb.readLogsOfKind("flow").some((r) => r.flow === "pack/tdd-rail"), false);

        // 2. Coder: edits allowed, verify-latch & tdd-rail active
        const ompCoder = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "profile-coder",
          env: { REFLEX_KIND: "coder" },
        });
        const editRes = await ompCoder.toolCall("edit", { path: "src/a.ts" });
        assert(editRes.result && "additionalContext" in editRes.result);
        assertContains(editRes.result.additionalContext, 'step "verify"');
        const editOut = await ompCoder.toolResult("edit", { path: "src/a.ts" }, "ok", { toolCallId: editRes.callId });
        assertEqual(editOut, undefined);

        const tddStart = await ompCoder.prompt("use tdd-rail");
        assert(tddStart && "message" in tddStart);
        assertContains(tddStart.message.content, "tdd-child");

        // 3. Deployer: ship-director active and blocks premature git push
        const ccDep = createCCDriver({ sandbox: sb, sessionId: "profile-deployer" });
        await ccDep.prompt("use ship-director", {}, { REFLEX_KIND: "deployer" });
        const pushBlocked = await ccDep.preToolUse("Bash", { command: "git push origin feat" }, {}, { REFLEX_KIND: "deployer" });
        assertEqual(ccIsBlocked(pushBlocked.json), true);
        assertContains(ccBlockReason(pushBlocked.json) ?? "", "gate-ship-director");
      });
    },
  },

  {
    id: "E2E-KIND-T1-05",
    tier: 1,
    area: 4,
    features: ["F-KINDS-PROFILES"],
    wave: "v0.2-target",
    name: "<repo>/.reflex/profiles.json untrusted until trust.json (cc.trust())",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.copyShippedPacks(["node-pnpm", "git-safety"]);
        sb.writeRepoFile("package.json", "{}");
        sb.writeUserFile(
          "profiles.json",
          JSON.stringify({ kinds: { coder: { packs: ["git-safety"] } } }, null, 2),
        );
        sb.writeProjectFile(
          "profiles.json",
          JSON.stringify(
            {
              kinds: {
                coder: {
                  packs: ["node-pnpm"],
                  write: [join(sb.repo, "src")],
                },
              },
            },
            null,
            2,
          ),
          { trust: false },
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "kind-t1-05" });
        const env = { REFLEX_KIND: "coder" };

        const stBefore = await cc.status(sb.repo, env);
        assertEqual(stBefore.status, 0);
        assertContains(stBefore.stdout, "untrusted");
        assertContains(stBefore.stdout, "profiles.json");

        // Before trust: repo profile must NOT activate node-pnpm
        const before = await cc.preToolUse("Bash", { command: "npm install" }, {}, env);
        assertEqual(before.status, 0);
        assertEqual(ccIsBlocked(before.json), false);
        assertEqual(before.json, undefined);

        const tr = await cc.trust(sb.repo, env);
        assertEqual(tr.status, 0, tr.stderr);
        const trustDoc = JSON.parse(readFileSync(join(sb.home, "trust.json"), "utf8")) as {
          hashes: Record<string, string>;
        };
        assert(Object.keys(trustDoc.hashes).length >= 1, "trust.json must record profiles.json hash");

        const stAfter = await cc.status(sb.repo, env);
        assertEqual(stAfter.status, 0);
        assertNotContains(stAfter.stdout, "untrusted");
        assertNotContains(stAfter.stdout, "invalid");
        assertContains(stAfter.stdout, "loaded");

        const after = await cc.preToolUse("Bash", { command: "npm install" }, {}, env);
        assertEqual(ccIsBlocked(after.json), true);
        assertContains(ccBlockReason(after.json) ?? "", "— reflex pack/pnpm-only");
      });
    },
  },

  // =========================================================================
  // F-KINDS-PROFILES — TIER 2 (5 Cases)
  // =========================================================================
  {
    id: "E2E-KIND-T2-01",
    tier: 2,
    area: 4,
    features: ["F-KINDS-PROFILES"],
    wave: "v0.2-target",
    name: "Duplicate / invalid reflex-bind: kind= fails closed (write: { roots: [] }, flows: [])",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "sub-out.md",
          ruleMd(["on: tool", "match: tool~^write$, outside~.", "do: block"], "Write outside subagent roots."),
        );
        sb.writeUserFile(
          "p-flow.md",
          [
            "---",
            "flow: 1",
            "start: parent",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: ok",
            "## s1",
            "when: x=?",
            "act: command~^work",
            "sets: x",
            "Do work.",
            "## done",
            "when: x=ok",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const badTasks = [
          "Inspect.\nreflex-bind: kind=coder; kind=reviewer",
          "Inspect.\nreflex-bind: kind=",
          "Inspect.\nreflex-bind: kind=../../etc; flow=user/p-flow",
          `Inspect.\nreflex-bind: kind=coder\nreflex-bind: write=${join(sb.repo, "src")}`,
        ];

        for (let i = 0; i < badTasks.length; i++) {
          const omp = await startOmpDriver({
            cwd: sb.repo,
            sandbox: sb,
            sessionId: `kind-t2-01-${i}`,
            agent: { kind: "sub", id: `sub-${i}`, name: "sub", depth: 1 },
            branch: [{ type: "session_init", task: badTasks[i]! }],
          });

          const w = await omp.toolCall("write", { path: join(sb.repo, "src/a.ts"), content: "x" });
          assert(
            w.result && "block" in w.result && w.result.block === true,
            `invalid bind #${i} must fail closed with write: { roots: [] }`,
          );
          assertContains(w.result.reason, "user/sub-out");

          const prm = await omp.prompt("go");
          assertEqual(prm, undefined, `invalid bind #${i} must clear flows: []`);
        }

        assertEqual(sb.readLogsOfKind("flow").filter((r) => r.flow === "user/p-flow").length, 0);
      });
    },
  },

  {
    id: "E2E-KIND-T2-02",
    tier: 2,
    area: 4,
    features: ["F-KINDS-PROFILES"],
    wave: "v0.2-target",
    name: "Unknown kind: and absent host metadata (REFLEX_KIND/REFLEX_ENV/model) skip cleanly",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile("k-rule.md", ruleMd(["on: tool", "match: command~ping", "when: kind:coder", "do: inject"], "KIND_HIT"));
        sb.writeUserFile("m-rule.md", ruleMd(["on: tool", "match: command~ping", "when: model~haiku", "do: inject"], "MODEL_HIT"));
        sb.writeUserFile("e-rule.md", ruleMd(["on: tool", "match: command~ping", "when: env:prod", "do: inject"], "ENV_HIT"));
        sb.writeUserFile("always.md", ruleMd(["on: tool", "match: command~ping", "do: inject"], "ALWAYS_HIT"));
        sb.writeUserFile("profiles.json", JSON.stringify({ kinds: { coder: { packs: [] } } }, null, 2));

        const ccAbsent = createCCDriver({ sandbox: sb, sessionId: "kind-t2-02-absent" });
        const stAbsent = await ccAbsent.status();
        assertEqual(stAbsent.status, 0);
        assertContains(stAbsent.stdout, "loaded");
        assertNotContains(stAbsent.stdout, "invalid");

        const resAbsent = await ccAbsent.preToolUse("Bash", { command: "ping" });
        const ctxAbsent = ccAdditionalContext(resAbsent.json) ?? "";
        assertContains(ctxAbsent, "ALWAYS_HIT");
        assertNotContains(ctxAbsent, "KIND_HIT");
        assertNotContains(ctxAbsent, "MODEL_HIT");
        assertNotContains(ctxAbsent, "ENV_HIT");

        const ccUnknown = createCCDriver({ sandbox: sb, sessionId: "kind-t2-02-unknown" });
        const stUnknown = await ccUnknown.status(sb.repo, { REFLEX_KIND: "unknown_role" });
        assertEqual(stUnknown.status, 0);
        assertContains(stUnknown.stdout, "loaded");
        assertNotContains(stUnknown.stdout, "invalid");

        const resUnknown = await ccUnknown.preToolUse("Bash", { command: "ping" }, {}, { REFLEX_KIND: "unknown_role" });
        const ctxUnknown = ccAdditionalContext(resUnknown.json) ?? "";
        assertContains(ctxUnknown, "ALWAYS_HIT");
        assertNotContains(ctxUnknown, "KIND_HIT");
      });
    },
  },

  {
    id: "E2E-KIND-T2-03",
    tier: 2,
    area: 4,
    features: ["F-KINDS-PROFILES"],
    wave: "v0.2-target",
    name: "Bad model~ regex (>300 chars / ReDoS / syntax) and invalid kind:/env: syntax rejected at load",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile("bad-model-syn.md", ruleMd(["on: prompt", "match: x", "when: model~(", "do: inject"], "bad"));
        sb.writeUserFile("bad-model-redos.md", ruleMd(["on: prompt", "match: x", "when: model~(a+)+", "do: inject"], "bad"));
        sb.writeUserFile("bad-model-cap.md", ruleMd(["on: prompt", "match: x", `when: model~${"a".repeat(301)}`, "do: inject"], "bad"));
        sb.writeUserFile("bad-kind-empty.md", ruleMd(["on: prompt", "match: x", "when: kind:", "do: inject"], "bad"));
        sb.writeUserFile("bad-kind-slash.md", ruleMd(["on: prompt", "match: x", "when: kind:a/b", "do: inject"], "bad"));
        sb.writeUserFile("bad-env-empty.md", ruleMd(["on: prompt", "match: x", "when: env:", "do: inject"], "bad"));

        const cc = createCCDriver({ sandbox: sb, sessionId: "kind-t2-03" });
        const st = await cc.status();
        assertEqual(st.status, 0);
        assertContains(st.stdout, "6 invalid");
        assertContains(st.stdout, "0 loaded");
        assertNotContains(st.stdout, "unparsable when clause");
        assertContains(st.stdout, "301 chars, cap 300");

        const ss = await cc.sessionStart();
        assertEqual(ss.status, 0);
        assertDefined(ss.json);
        assertContains(ss.json.systemMessage ?? "", "6 invalid rule file(s)");
      });
    },
  },

  {
    id: "E2E-KIND-T2-04",
    tier: 2,
    area: 4,
    features: ["F-KINDS-PROFILES"],
    wave: "v0.2-target",
    name: "Malformed profiles.json (corrupt JSON, bad schema, / write root, relative root) fails safely",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile("always.md", ruleMd(["on: tool", "match: command~ping", "do: inject"], "ALWAYS_OK"));

        const badProfiles = [
          "{bad json",
          "[]",
          JSON.stringify({ kinds: { coder: { write: ["/"] } } }),
          JSON.stringify({ kinds: { coder: { write: ["relative/dir"] } } }),
        ];

        for (let i = 0; i < badProfiles.length; i++) {
          sb.writeUserFile("profiles.json", badProfiles[i]!);
          const cc = createCCDriver({ sandbox: sb, sessionId: `kind-t2-04-cc-${i}` });
          const env = { REFLEX_KIND: "coder" };

          const st = await cc.status(sb.repo, env);
          assertEqual(st.status, 0);
          assertContains(st.stdout, "1 loaded");
          assert(/profiles\.json|invalid/i.test(`${st.stdout}\n${st.stderr}`), `expected profiles diagnostic for case ${i}`);

          const call = await cc.preToolUse("Bash", { command: "ping" }, {}, env);
          assertEqual(call.status, 0);
          assertContains(ccAdditionalContext(call.json) ?? "", "ALWAYS_OK");

          const omp = await startOmpDriver({
            cwd: sb.repo,
            sandbox: sb,
            sessionId: `kind-t2-04-omp-${i}`,
            env,
          });
          const ompRes = await omp.toolCall("bash", { command: "ping" });
          assert(ompRes.result && "additionalContext" in ompRes.result);
          assertContains(ompRes.result.additionalContext, "ALWAYS_OK");
        }
      });
    },
  },

  {
    id: "E2E-KIND-T2-05",
    tier: 2,
    area: 4,
    features: ["F-KINDS-PROFILES"],
    wave: "v0.2-target",
    name: "Composable when: (kind: + env: + has: + !flow:) & combined reflex-bind: write=...; flow=...; kind=...",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeRepoFile("package.json", "{}");
        sb.writeUserFile("v-flow.md", simpleDoneFlow("go"));
        sb.writeUserFile(
          "combo.md",
          ruleMd(
            [
              "on: tool",
              "match: command~ship",
              "when: kind:deployer, env:prod, has:package.json, !flow:user/v-flow#s1",
              "do: block",
            ],
            "Blocked outside v-flow#s1.",
          ),
        );
        sb.writeUserFile(
          "sub-flow.md",
          [
            "---",
            "flow: 1",
            "start: parent",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: ok",
            "## s1",
            "when: x=?",
            "act: command~^work$",
            "sets: x",
            "Do sub work.",
            "## done",
            "when: x=ok",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        sb.writeUserFile(
          "sub-kind.md",
          ruleMd(["on: tool", "match: tool~^write$", "when: kind:deployer", "do: inject"], "DEPLOYER_WRITE_NOTE"),
        );
        sb.writeUserFile(
          "sub-out.md",
          ruleMd(["on: tool", "match: tool~^write$, outside~.", "do: block"], "Write outside root."),
        );

        // 1. Composable when: on CC
        const cc = createCCDriver({ sandbox: sb, sessionId: "kind-t2-05-cc" });
        const env = { REFLEX_KIND: "deployer", REFLEX_ENV: "prod" };
        const beforeFlow = await cc.preToolUse("Bash", { command: "ship" }, {}, env);
        assertEqual(ccIsBlocked(beforeFlow.json), true);
        assertContains(ccBlockReason(beforeFlow.json) ?? "", "user/combo");

        await cc.prompt("go", {}, env); // activates user/v-flow at #s1
        const duringS1 = await cc.preToolUse("Bash", { command: "ship" }, {}, env);
        assertEqual(ccIsBlocked(duringS1.json), false, "!flow:user/v-flow#s1 must suppress combo while at s1");

        // 2. Combined reflex-bind: write=...; flow=...; kind=... on OMP
        const srcRoot = join(sb.repo, "src");
        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "kind-t2-05-omp",
          agent: { kind: "sub", id: "sub1", name: "worker", depth: 1 },
          branch: [
            {
              type: "session_init",
              task: `Deploy.\nreflex-bind: write=${srcRoot}; flow=user/sub-flow; kind=deployer`,
            },
          ],
        });

        const promptRes = await omp.prompt("go");
        assert(promptRes && "message" in promptRes);
        assertContains(promptRes.message.content, 'step "s1"');

        const insideWrite = await omp.toolCall("write", { path: join(srcRoot, "a.ts"), content: "x" });
        assert(insideWrite.result && "additionalContext" in insideWrite.result);
        assertContains(insideWrite.result.additionalContext, "DEPLOYER_WRITE_NOTE");
        await omp.toolResult("write", { path: join(srcRoot, "a.ts"), content: "x" }, "ok", {
          toolCallId: insideWrite.callId,
        });

        const outsideWrite = await omp.toolCall("write", { path: join(sb.repo, "docs/a.md"), content: "x" });
        assert(outsideWrite.result && "block" in outsideWrite.result && outsideWrite.result.block === true);
        assertContains(outsideWrite.result.reason, "user/sub-out");

        const workCall = await omp.toolCall("bash", { command: "work" });
        assertEqual(workCall.result, undefined);
        await omp.toolResult("bash", { command: "work" }, "FACT x=ok\n", { toolCallId: workCall.callId });
        assertEqual(sb.readLogsOfKind("flow").some((r) => r.flow === "user/sub-flow" && r.event === "done"), true);
      });
    },
  },

  // =========================================================================
  // F-PARAM-PACKS — TIER 1 (5 Cases)
  // =========================================================================
  {
    id: "E2E-PACK-T1-01",
    tier: 1,
    area: 4,
    features: ["F-PARAM-PACKS"],
    wave: "v0.2-target",
    name: 'Parameterized run: pack/child(cmd="pnpm test") passes flow:check and executes end-to-end',
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "param-pack",
          "pack.json",
          JSON.stringify(
            {
              name: "param-pack",
              version: "0.2.0",
              description: "Parameterized verify pack",
              reflexMin: "0.2.0",
              depends: [],
            },
            null,
            2,
          ),
        );
        sb.writePackFile(
          "param-pack",
          "child-verify.md",
          [
            "---",
            "flow: 1",
            "start: parent",
            "params: cmd",
            "---",
            "## facts",
            "ok: yes",
            "",
            "## run",
            "when: ok=?",
            'act: cmd "{{cmd}}"',
            "ok: => ok=yes",
            "Run {{cmd}}.",
            "",
            "## done",
            "when: ok=yes",
            "terminal: done",
            "Verified.",
          ].join("\n"),
        );
        sb.writePackFile(
          "param-pack",
          "parent-ship.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^go-param$",
            "---",
            "## facts",
            "",
            "## verify",
            "when: child-verify=?",
            'run: pack/child-verify(cmd="pnpm test")',
            "Run parameterized child verification.",
            "",
            "## done",
            "when: child-verify=done",
            "terminal: done",
            "Ship complete.",
          ].join("\n"),
        );

        const packDir = join(sb.home, "packs", "param-pack");
        const fc = await runFlowCheck(ctx.repoRoot, ["--scope", "pack", packDir], { env: sb.env() });
        assertEqual(fc.status, 0, `flow:check failed: ${fc.stdout}\n${fc.stderr}`);

        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "pack-t1-01" });
        const startRes = await omp.prompt("go-param");
        assert(startRes && "message" in startRes);
        assertContains(startRes.message.content, 'step "run"');
        assertContains(startRes.message.content, "pnpm test");

        // Wrong command must NOT satisfy cmd="pnpm test"
        const wrong = await omp.toolCall("bash", { command: "pnpm check" });
        await omp.toolResult("bash", { command: "pnpm check" }, "pass", { toolCallId: wrong.callId });
        assertEqual(sb.readLogsOfKind("flow").some((r) => r.flow === "pack/parent-ship" && r.event === "done"), false);

        // Bound command completes child and pops parent to done
        const right = await omp.toolCall("bash", { command: "pnpm test" });
        await omp.toolResult("bash", { command: "pnpm test" }, "pass", { toolCallId: right.callId });
        assertEqual(sb.readLogsOfKind("flow").some((r) => r.flow === "pack/parent-ship" && r.event === "done"), true);
      });
    },
  },

  {
    id: "E2E-PACK-T1-02",
    tier: 1,
    area: 4,
    features: ["F-PARAM-PACKS"],
    wave: "v0.2-target",
    name: "Multi-param run: pack/child(k1=v1,k2=v2) verified across multiple call sites by E1-E7",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const workerPath = sb.writeUserFile(
          "worker.md",
          [
            "---",
            "flow: 1",
            "start: parent",
            "params: tool, target",
            "---",
            "## facts",
            "ok: yes",
            "",
            "## act",
            "when: ok=?",
            "act: tool~^{{tool}}$,command~^{{target}}$",
            "ok: => ok=yes",
            "Run {{target}}.",
            "",
            "## done",
            "when: ok=yes",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        const parentAPath = sb.writeUserFile(
          "parent-a.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^go-a$",
            "---",
            "## facts",
            "## work",
            "when: worker=?",
            'run: user/worker(tool=bash,target="pnpm test")',
            "Run A.",
            "## done",
            "when: worker=done",
            "terminal: done",
            "Done A.",
          ].join("\n"),
        );
        const parentBPath = sb.writeUserFile(
          "parent-b.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~^go-b$",
            "---",
            "## facts",
            "## work",
            "when: worker=?",
            'run: user/worker(tool=bash,target="pnpm lint")',
            "Run B.",
            "## done",
            "when: worker=done",
            "terminal: done",
            "Done B.",
          ].join("\n"),
        );

        const fc = await runFlowCheck(ctx.repoRoot, [workerPath, parentAPath, parentBPath], { env: sb.env() });
        assertEqual(fc.status, 0, `flow:check failed: ${fc.stdout}\n${fc.stderr}`);

        const ompA = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "pack-t1-02-a" });
        await ompA.prompt("go-a");
        const aWrong = await ompA.toolCall("bash", { command: "pnpm lint" });
        await ompA.toolResult("bash", { command: "pnpm lint" }, "ok", { toolCallId: aWrong.callId });
        assertEqual(sb.readLogsOfKind("flow").some((r) => r.flow === "user/parent-a" && r.event === "done"), false);
        const aRight = await ompA.toolCall("bash", { command: "pnpm test" });
        await ompA.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: aRight.callId });
        assertEqual(sb.readLogsOfKind("flow").some((r) => r.flow === "user/parent-a" && r.event === "done"), true);

        const ompB = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "pack-t1-02-b" });
        await ompB.prompt("go-b");
        const bWrong = await ompB.toolCall("bash", { command: "pnpm test" });
        await ompB.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: bWrong.callId });
        assertEqual(sb.readLogsOfKind("flow").some((r) => r.flow === "user/parent-b" && r.event === "done"), false);
        const bRight = await ompB.toolCall("bash", { command: "pnpm lint" });
        await ompB.toolResult("bash", { command: "pnpm lint" }, "ok", { toolCallId: bRight.callId });
        assertEqual(sb.readLogsOfKind("flow").some((r) => r.flow === "user/parent-b" && r.event === "done"), true);
      });
    },
  },

  {
    id: "E2E-PACK-T1-03",
    tier: 1,
    area: 4,
    features: ["F-PARAM-PACKS"],
    wave: "v0.2-target",
    name: "pack.json manifests exist and load cleanly across all 12 built-in packs",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        // fleet-release-policy is an internal pack, export-ignored from the public mirror.
        const copiedDirs = sb.copyShippedPacks().filter((dir) => basename(dir) !== "fleet-release-policy");
        assertEqual(copiedDirs.length, SHIPPED_PACKS.length);

        for (const packName of SHIPPED_PACKS) {
          const manifestPath = join(sb.home, "packs", packName, "pack.json");
          assert(existsSync(manifestPath), `missing pack.json for ${packName}`);
          const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
          assertEqual(manifest.name, packName, `${packName}/pack.json name mismatch`);
          assert(typeof manifest.version === "string" && /^\d+\.\d+\.\d+/.test(manifest.version), `${packName} bad version`);
          assert(typeof manifest.description === "string" && manifest.description.trim().length > 0, `${packName} empty description`);
          assert(typeof manifest.reflexMin === "string" && /^\d+\.\d+\.\d+/.test(manifest.reflexMin), `${packName} bad reflexMin`);
          assert(Array.isArray(manifest.depends), `${packName} depends must be an array`);
          if (packName === "ship-director") {
            const deps = manifest.depends as string[];
            assert(deps.includes("tdd-rail@^0.2.0"), `ship-director missing tdd-rail@^0.2.0: ${JSON.stringify(deps)}`);
            assert(
              deps.includes("release-subroutines@^0.2.0"),
              `ship-director missing release-subroutines@^0.2.0: ${JSON.stringify(deps)}`,
            );
          }
        }

        const cc = createCCDriver({ sandbox: sb, sessionId: "pack-t1-03" });
        const st = await cc.status();
        assertEqual(st.status, 0);
        assertContains(st.stdout, "loaded");
        assertNotContains(st.stdout, "invalid");
        assertNotContains(st.stdout, "requires missing pack");

        const fc = await runFlowCheck(ctx.repoRoot, ["--scope", "pack", ...copiedDirs], { env: sb.env() });
        assertEqual(fc.status, 0, `flow:check failed: ${fc.stdout}\n${fc.stderr}`);
      });
    },
  },

  {
    id: "E2E-PACK-T1-04",
    tier: 1,
    area: 4,
    features: ["F-PARAM-PACKS"],
    wave: "v0.2-target",
    name: "ship-director manifest dependencies (tdd-rail, release-subroutines) resolve and execute full stack",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const dirs = sb.copyShippedPacks(["ship-director", "tdd-rail", "release-subroutines"]);
        const cc = createCCDriver({ sandbox: sb, sessionId: "pack-t1-04-cc" });
        const st = await cc.status();
        assertEqual(st.status, 0);
        assertContains(st.stdout, "4 loaded");
        assertNotContains(st.stdout, "invalid");
        assertNotContains(st.stdout, "requires missing pack");

        const fc = await runFlowCheck(ctx.repoRoot, ["--scope", "pack", ...dirs], { env: sb.env() });
        assertEqual(fc.status, 0, `flow:check failed: ${fc.stdout}\n${fc.stderr}`);
        assertContains(fc.stdout, "stack root pack/ship-director");

        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "pack-t1-04-omp" });
        const startRes = await omp.prompt("use ship-director");
        assert(startRes && "message" in startRes);
        assertContains(startRes.message.content, "tdd-child");

        // 1. TDD red -> green
        const red = await omp.toolCall("bash", { command: "bun test test/a.test.ts" });
        await omp.toolResult("bash", { command: "bun test test/a.test.ts" }, "1 fail\n", {
          toolCallId: red.callId,
          isError: true,
        });
        const green = await omp.toolCall("bash", { command: "bun test test/a.test.ts" });
        await omp.toolResult("bash", { command: "bun test test/a.test.ts" }, "1 pass\n", { toolCallId: green.callId });

        // 2. Checkpoint
        const chk = await omp.toolCall("bash", { command: "pnpm typecheck" });
        await omp.toolResult("bash", { command: "pnpm typecheck" }, "ok\n", { toolCallId: chk.callId });

        // 3. Preflight: clean tree -> pnpm check -> clean recheck
        const t1 = await omp.toolCall("bash", { command: "git status --porcelain --untracked-files=all" });
        await omp.toolResult("bash", { command: "git status --porcelain --untracked-files=all" }, "", { toolCallId: t1.callId });
        const fullChk = await omp.toolCall("bash", { command: "pnpm check" });
        await omp.toolResult("bash", { command: "pnpm check" }, "ok\n", { toolCallId: fullChk.callId });
        const t2 = await omp.toolCall("bash", { command: "git status --porcelain --untracked-files=all" });
        await omp.toolResult("bash", { command: "git status --porcelain --untracked-files=all" }, "", { toolCallId: t2.callId });

        // 4. Checkpoint expires on 4th tool call (ttl: 4t), refresh typecheck, then ship
        const expiredShip = await omp.toolCall("bash", { command: "git push origin feat" });
        assert(expiredShip.result && "block" in expiredShip.result && expiredShip.result.block === true);
        assertContains(expiredShip.result.reason, "gate-ship-director");
        const refresh = await omp.toolCall("bash", { command: "pnpm typecheck" });
        assert(refresh.result && "additionalContext" in refresh.result);
        assertContains(refresh.result.additionalContext, 'step "checkpoint"');
        await omp.toolResult("bash", { command: "pnpm typecheck" }, "ok\n", { toolCallId: refresh.callId });
        const ship = await omp.toolCall("bash", { command: "git push origin feat" });
        assertEqual(ship.result, undefined);
        await omp.toolResult("bash", { command: "git push origin feat" }, "ok\n", { toolCallId: ship.callId });
        assertEqual(sb.readLogsOfKind("flow").some((r) => r.flow === "pack/ship-director" && r.event === "done"), true);
      });
    },
  },

  {
    id: "E2E-PACK-T1-05",
    tier: 1,
    area: 4,
    features: ["F-PARAM-PACKS"],
    wave: "v0.2-target",
    name: "Rewritten Grammar v1.1 rules in git-safety and ship-director preserve precision/recall",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.copyShippedPacks(["git-safety", "ship-director", "tdd-rail", "release-subroutines"]);

        // Confirm T2.3 Grammar v1.1 rewrite is present in shipped git-safety / ship-director
        const askGitClean = readFileSync(join(sb.home, "packs", "git-safety", "ask-git-clean.md"), "utf8");
        const shipDirMd = readFileSync(join(sb.home, "packs", "ship-director", "ship-director.md"), "utf8");
        assert(
          /unless:|cmd\s+"/.test(`${askGitClean}\n${shipDirMd}`),
          "expected Grammar v1.1 (unless:/cmd) in rewritten git-safety/ship-director",
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "pack-t1-05" });

        // Precision/recall probes aligned with conformance/packs.jsonl
        const askClean1 = await cc.preToolUse("Bash", { command: "git clean -fdx" });
        assertEqual(ccIsAsk(askClean1.json), true);
        const askClean2 = await cc.preToolUse("Bash", { command: "git clean -f -e x; -n" });
        assertEqual(ccIsAsk(askClean2.json), true);

        for (const safeCmd of [
          "git clean -fdn",
          "git clean -f --dry-run",
          "git push origin main",
          'echo "git push -f origin main"',
          "gh pr create --fill",
        ]) {
          const res = await cc.preToolUse("Bash", { command: safeCmd });
          assertEqual(res.json, undefined, `expected none for: ${safeCmd}`);
        }

        const blockMain = await cc.preToolUse("Bash", { command: "git push -f origin main" });
        assertEqual(ccIsBlocked(blockMain.json), true);
        assertContains(ccBlockReason(blockMain.json) ?? "", "block-force-push-main");

        const askFeat = await cc.preToolUse("Bash", { command: "git push -f origin feature" });
        assertEqual(ccIsAsk(askFeat.json), true);
        assertContains(ccBlockReason(askFeat.json) ?? "", "ask-force-push");

        // Activate ship-director (currently at #tdd) -> gh pr create --fill must now block via gate-ship-director
        await cc.prompt("use ship-director");
        const prBlocked = await cc.preToolUse("Bash", { command: "gh pr create --fill" });
        assertEqual(ccIsBlocked(prBlocked.json), true);
        assertContains(ccBlockReason(prBlocked.json) ?? "", "gate-ship-director");
      });
    },
  },

  // =========================================================================
  // F-PARAM-PACKS — TIER 2 (5 Cases)
  // =========================================================================
  {
    id: "E2E-PACK-T2-01",
    tier: 2,
    area: 4,
    features: ["F-PARAM-PACKS"],
    wave: "v0.2-target",
    name: "Missing pack.json dependency emits crisp diagnostic pack <name> requires missing pack <dep>",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.copyShippedPacks(["ship-director"]);

        const cc = createCCDriver({ sandbox: sb, sessionId: "pack-t2-01-cc" });
        const st = await cc.status();
        assertEqual(st.status, 0);
        assertContains(st.stdout, "pack ship-director requires missing pack tdd-rail");
        assertContains(st.stdout, "pack ship-director requires missing pack release-subroutines");

        const ss = await cc.sessionStart();
        assertEqual(ss.status, 0);

        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: "pack-t2-01-omp" });
        await omp.command("status");
        const notify = omp.lastNotify() ?? "";
        assertContains(notify, "pack ship-director requires missing pack");
      });
    },
  },

  {
    id: "E2E-PACK-T2-02",
    tier: 2,
    area: 4,
    features: ["F-PARAM-PACKS"],
    wave: "v0.2-target",
    name: "Unbound, missing, unknown, or malformed parameter in run: pack/child(...) fails static check",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const childBody = [
          "---",
          "flow: 1",
          "start: parent",
          "params: cmd",
          "---",
          "## facts",
          "ok: yes",
          "## s",
          "when: ok=?",
          'act: cmd "{{cmd}}"',
          "ok: => ok=yes",
          "Run.",
          "## d",
          "when: ok=yes",
          "terminal: done",
          "Done.",
        ].join("\n");

        const childPath = sb.writeUserFile("child.md", childBody);
        const badRuns: readonly [string, string][] = [
          ["p-missing.md", "run: user/child"],
          ["p-unknown.md", 'run: user/child(cmd="pnpm test", extra="1")'],
          ["p-unbound.md", 'run: user/child(wrong="x")'],
          ["p-syntax.md", 'run: user/child(cmd="unclosed)'],
        ];

        for (const [name, runLine] of badRuns) {
          const parentContent = [
            "---",
            "flow: 1",
            `start: prompt text~^${name}$`,
            "---",
            "## facts",
            "## call",
            "when: child=?",
            runLine,
            "Call child.",
            "## done",
            "when: child=done",
            "terminal: done",
            "Done.",
          ].join("\n");

          const parentCheckPath = sb.writeFile(join(sb.out, "param-bad", name), parentContent);
          const fc = await runFlowCheck(ctx.repoRoot, [childPath, parentCheckPath], { env: sb.env() });
          assertEqual(fc.status, 1, `expected flow:check failure for ${runLine}`);

          sb.writeUserFile(name, parentContent);
        }

        const cc = createCCDriver({ sandbox: sb, sessionId: "pack-t2-02" });
        const st = await cc.status();
        assertEqual(st.status, 0);
        assertContains(st.stdout, "4 invalid");
      });
    },
  },

  {
    id: "E2E-PACK-T2-03",
    tier: 2,
    area: 4,
    features: ["F-PARAM-PACKS"],
    wave: "v0.2-target",
    name: "Parameter substitution triggering E2, E3, or E7 fails flow:check",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        // (a) Bound parameter leaves reachable state x=b without matching step -> E2 deadlock
        const dirA = join(sb.out, "param-e2");
        const cE2 = sb.writeFile(
          join(dirA, "c-e2.md"),
          [
            "---",
            "flow: 1",
            "start: parent",
            "params: guard",
            "---",
            "## facts",
            "from: command~^t",
            "x: a | b",
            "## s",
            "when: x=?",
            "act: command~^t",
            "sets: x",
            "Run.",
            "## ok",
            "when: x={{guard}}",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        const pE2 = sb.writeFile(
          join(dirA, "p-e2.md"),
          [
            "---",
            "flow: 1",
            "start: prompt text~^go-e2$",
            "---",
            "## facts",
            "## call",
            "when: c-e2=?",
            "run: user/c-e2(guard=a)",
            "Call.",
            "## done",
            "when: c-e2=done",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const fcE2 = await runFlowCheck(ctx.repoRoot, [cE2, pE2], { env: sb.env() });
        assertEqual(fcE2.status, 1);
        assertContains(fcE2.stdout, "E2");

        // (b) Bound parameter makes child wait terminal unreachable while parent expects wait -> E7/E3
        const dirB = join(sb.out, "param-e7");
        const cE7 = sb.writeFile(
          join(dirB, "c-e3-e7.md"),
          [
            "---",
            "flow: 1",
            "start: parent",
            "params: wait_val",
            "---",
            "## facts",
            "res: ok | wait",
            "## s",
            "when: res=?",
            "act: command~^t",
            "ok: => res=ok",
            "Run.",
            "## done",
            "when: res=ok",
            "terminal: done",
            "Done.",
            "## wait",
            "when: res={{wait_val}}",
            "terminal: wait",
            "owner: alice",
            "Wait.",
          ].join("\n"),
        );
        const pE7 = sb.writeFile(
          join(dirB, "p-e3-e7.md"),
          [
            "---",
            "flow: 1",
            "start: prompt text~^go-e7$",
            "---",
            "## facts",
            "## call",
            "when: c-e3-e7=?",
            "run: user/c-e3-e7(wait_val=wait)",
            "Call.",
            "## done",
            "when: c-e3-e7=done",
            "terminal: done",
            "Done.",
            "## waited",
            "when: c-e3-e7=wait",
            "terminal: wait",
            "owner: alice",
            "Wait.",
          ].join("\n"),
        );

        const fcE7 = await runFlowCheck(ctx.repoRoot, [cE7, pE7], { env: sb.env() });
        assertEqual(fcE7.status, 1);
        assert(/E3|E7/.test(fcE7.stdout), `expected E3 or E7 in:\n${fcE7.stdout}`);
      });
    },
  },

  {
    id: "E2E-PACK-T2-04",
    tier: 2,
    area: 4,
    features: ["F-PARAM-PACKS"],
    wave: "v0.2-target",
    name: "Malformed pack.json, incompatible reflexMin, and semver dependency mismatch fail safely",
    async run(ctx) {
      const variants: { label: string; copyDeps?: boolean; packJson: string }[] = [
        { label: "corrupt-json", packJson: "{bad json" },
        { label: "missing-fields", packJson: JSON.stringify({ description: "missing name and version" }) },
        {
          label: "bad-reflexMin",
          packJson: JSON.stringify({
            name: "bad-pack",
            version: "0.2.0",
            description: "too new",
            reflexMin: "99.0.0",
            depends: [],
          }),
        },
        {
          label: "dep-semver-mismatch",
          copyDeps: true,
          packJson: JSON.stringify({
            name: "bad-pack",
            version: "0.2.0",
            description: "semver mismatch",
            reflexMin: "0.2.0",
            depends: ["tdd-rail@^9.0.0"],
          }),
        },
      ];

      for (const variant of variants) {
        await ctx.withSandbox(async (sb) => {
          if (variant.copyDeps) sb.copyShippedPacks(["tdd-rail"]);
          sb.writePackFile("bad-pack", "pack.json", variant.packJson);
          sb.writePackFile("bad-pack", "r.md", ruleMd(["on: tool", "match: command~bad-pack-probe", "do: inject"], "BAD_PACK"));

          const cc = createCCDriver({ sandbox: sb, sessionId: `pack-t2-04-${variant.label}` });
          const st = await cc.status();
          assertEqual(st.status, 0);
          assert(
            /(?:\binvalid\b|malformed|mismatch|incompatible|requires\b|reflexMin|pack\.json)/i.test(
              `${st.stdout}\n${st.stderr}`,
            ),
            `expected pack.json diagnostic for ${variant.label}, got:\n${st.stdout}\n${st.stderr}`,
          );

          const call = await cc.preToolUse("Bash", { command: "echo ok" });
          assertEqual(call.status, 0);

          const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, sessionId: `pack-t2-04-omp-${variant.label}` });
          await omp.toolCall("bash", { command: "echo ok" });
        });
      }
    },
  },

  {
    id: "E2E-PACK-T2-05",
    tier: 2,
    area: 4,
    features: ["F-PARAM-PACKS"],
    wave: "v0.2-target",
    name: "FLOW_DEPTH_CAP = 2 and E6 push cycle enforced on parameterized sub-flows",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        // (a) Depth 3 parameterized stack: root -> mid(k=1) -> leaf(k=2)
        const depthDir = join(sb.out, "param-depth3");
        sb.writeFile(
          join(depthDir, "root.md"),
          [
            "---",
            "flow: 1",
            "start: prompt text~^d3$",
            "---",
            "## facts",
            "## call_mid",
            "when: mid=?",
            "run: user/mid(k=1)",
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
            "params: k",
            "---",
            "## facts",
            "## call_leaf",
            "when: leaf=?",
            "run: user/leaf(k={{k}})",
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
            "params: k",
            "---",
            "## facts",
            "from: tool~^bash$",
            "x: ok",
            "## work",
            "when: x=?",
            "act: command~^leaf-{{k}}$",
            "sets: x",
            "Leaf {{k}}.",
            "## done",
            "when: x=ok",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const depthRes = await runFlowCheck(ctx.repoRoot, ["--scope", "user", depthDir], { env: sb.env() });
        assertEqual(depthRes.status, 1);
        assertContains(depthRes.stdout, "E1");
        assertContains(depthRes.stdout, "stack depth exceeds 2");

        // (b) Parameterized E6 push cycle: cyc-a(x=1) <-> cyc-b(x=2)
        const cycDir = join(sb.out, "param-cyc");
        sb.writeFile(
          join(cycDir, "cyc-a.md"),
          [
            "---",
            "flow: 1",
            "start: parent",
            "params: x",
            "---",
            "## facts",
            "## recurse",
            "when: cyc-b=?",
            "run: user/cyc-b(x=1)",
            "Call B ({{x}}).",
            "## done",
            "when: cyc-b=done|wait|user",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        sb.writeFile(
          join(cycDir, "cyc-b.md"),
          [
            "---",
            "flow: 1",
            "start: parent",
            "params: x",
            "---",
            "## facts",
            "## recurse",
            "when: cyc-a=?",
            "run: user/cyc-a(x=2)",
            "Call A ({{x}}).",
            "## done",
            "when: cyc-a=done|wait|user",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const cycRes = await runFlowCheck(ctx.repoRoot, ["--scope", "user", cycDir], { env: sb.env() });
        assertEqual(cycRes.status, 1);
        assertContains(cycRes.stdout, "E6");
        assertContains(cycRes.stdout, "push cycle");
      });
    },
  },
];
