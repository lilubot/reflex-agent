import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assert, assertContains, assertDefined, assertEqual } from "../lib/assert.ts";
import { CCSessionDriver, ccBlockReason, ccIsBlocked } from "../lib/cc-driver.ts";
import { runFlowCheck } from "../lib/cli-driver.ts";
import { startOmpDriver } from "../lib/omp-driver.ts";
import type { E2ECase } from "../lib/types.ts";

const BASELINE_PACKS = new Set(["git-safety", "kill-switch", "node-pnpm", "python-uv", "subagent-bind"]);

function listPackDirs(repoRoot: string): string[] {
  return readdirSync(join(repoRoot, "packs"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

function readAllPackFlows(repoRoot: string): { pack: string; file: string; text: string }[] {
  const out: { pack: string; file: string; text: string }[] = [];
  for (const pack of listPackDirs(repoRoot)) {
    const dir = join(repoRoot, "packs", pack);
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
      const text = readFileSync(join(dir, file), "utf8");
      if (/^flow\s*:/m.test(text)) out.push({ pack, file, text });
    }
  }
  return out;
}

export const tier1R3Cases: E2ECase[] = [
  {
    id: "T1-R3-01",
    tier: 1,
    feature: "R3",
    title: "All shipped packs/ pass global flow:check and include new R3 standard library packs",
    run: (ctx) => {
      const packs = listPackDirs(ctx.repoRoot);
      const newPacks = packs.filter((p) => !BASELINE_PACKS.has(p));
      assert(newPacks.length >= 3, `Expected R3 standard library packs beyond baseline 5, found: ${packs.join(", ")}`);

      const packPaths = packs.map((p) => join(ctx.repoRoot, "packs", p));
      const res = runFlowCheck(["--scope", "pack", ...packPaths]);
      assertEqual(res.status, 0, `flow:check across packs/ failed:\n${res.stdout}\n${res.stderr}`);

      const flows = readAllPackFlows(ctx.repoRoot);
      const newFlows = flows.filter((f) => !BASELINE_PACKS.has(f.pack));
      assert(newFlows.length >= 5, `Expected >= 5 new R3 flow files across packs/, found ${newFlows.length}`);
    },
  },

  {
    id: "T1-R3-02",
    tier: 1,
    feature: "R3",
    title: "Verification latch pack/flow blocks commit/stop until test succeeds (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.copyShippedPacks(["verify-latch"]);

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r3-02" });
        await omp.toolCall("edit", { path: "src/app.ts", content: "export const v = 1;" });

        const commitBlocked = await omp.toolCall("bash", { command: "git commit -m 'wip'" });
        assertDefined(commitBlocked.result);
        assert("block" in commitBlocked.result && commitBlocked.result.block === true);
        assertContains(commitBlocked.result.reason, "Verification latch is armed");

        const stopBlocked = await omp.stop("Done");
        assertDefined(stopBlocked);
        assert("decision" in stopBlocked && stopBlocked.decision === "block");

        const testCall = await omp.toolCall("bash", { command: "pnpm test" });
        await omp.toolResult("bash", { command: "pnpm test" }, "all green", { toolCallId: testCall.callId });
        await omp.turnStart();

        const commitAllowed = await omp.toolCall("bash", { command: "git commit -m 'verified'" });
        if (commitAllowed.result && "block" in commitAllowed.result) {
          throw new Error(`Expected commit allowed after verification latch cleared, got: ${commitAllowed.result.reason}`);
        }
        assertEqual(await omp.stop("Done"), undefined);

        // CC verification
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r3-02" });
        await cc.sessionStart();
        await cc.preToolUse("Edit", { file_path: "src/app.ts", new_string: "export const v = 2;" });
        const ccCommitBlocked = await cc.preToolUse("Bash", { command: "git commit -m 'wip'" });
        assert(ccIsBlocked(ccCommitBlocked.output));
        const ccTest = await cc.preToolUse("Bash", { command: "pnpm test" });
        await cc.postToolUse("Bash", { command: "pnpm test" }, { stdout: "all green", stderr: "" }, { toolUseId: ccTest.callId });
        await cc.postToolBatch();
        assertEqual(await cc.stop("Done"), undefined);
      });
    },
  },

  {
    id: "T1-R3-03",
    tier: 1,
    feature: "R3",
    title: "Shipped TDD rail requires a failing scoped test before implementation edits (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.copyShippedPacks(["tdd-rail"]);
        const testCommand = "pnpm test regression.test.ts";

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r3-03" });
        await omp.prompt("Use tdd-rail for this bug");

        // Editing before red test fails must be blocked
        const earlyEdit = await omp.toolCall("edit", { path: "src/fix.ts", content: "export const x = 1;" });
        assertDefined(earlyEdit.result);
        assert("block" in earlyEdit.result && earlyEdit.result.block === true, "Edit before red failure must be blocked");

        const initiallyGreen = await omp.toolCall("bash", { command: testCommand });
        await omp.toolResult("bash", { command: testCommand }, "1 pass", { toolCallId: initiallyGreen.callId });
        await omp.turnStart();
        const editAfterGreen = (await omp.toolCall("edit", { path: "src/fix.ts", content: "export const x = 1;" })).result;
        assert(editAfterGreen && "block" in editAfterGreen && editAfterGreen.block, "Initially green run cannot unlock implementation");

        // Run test and fail -> advances to implement
        const redTest = await omp.toolCall("bash", { command: testCommand });
        await omp.toolResult("bash", { command: testCommand }, "1 fail", { toolCallId: redTest.callId, isError: true });
        await omp.turnStart();

        const implEdit = await omp.toolCall("edit", { path: "src/fix.ts", content: "export const x = 2;" });
        if (implEdit.result && "block" in implEdit.result) {
          throw new Error(`Expected edit admitted after red failure, got: ${implEdit.result.reason}`);
        }
        await omp.toolResult("edit", { path: "src/fix.ts", content: "export const x = 2;" }, "ok", { toolCallId: implEdit.callId });
        await omp.turnStart();

        const greenTest = await omp.toolCall("bash", { command: "pnpm test" });
        await omp.toolResult("bash", { command: "pnpm test" }, "1 pass", { toolCallId: greenTest.callId, isError: false });
        await omp.turnStart();

        assertEqual(await omp.stop("Done"), undefined);

        // CC verification
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r3-03" });
        await cc.sessionStart();
        await cc.prompt("Use tdd-rail for this bug");
        const ccEarly = await cc.preToolUse("Edit", { file_path: "src/fix.ts", new_string: "x" });
        assert(ccIsBlocked(ccEarly.output));
        const ccInitiallyGreen = await cc.preToolUse("Bash", { command: testCommand });
        await cc.postToolUse("Bash", { command: testCommand }, { stdout: "1 pass" }, { toolUseId: ccInitiallyGreen.callId });
        await cc.postToolBatch();
        assert(ccIsBlocked((await cc.preToolUse("Edit", { file_path: "src/fix.ts", new_string: "x" })).output),
          "CC initially green run cannot unlock implementation");
        const ccRed = await cc.preToolUse("Bash", { command: testCommand });
        await cc.postToolUseFailure("Bash", { command: testCommand }, "1 fail", { toolUseId: ccRed.callId });
        await cc.postToolBatch();
        const ccImpl = await cc.preToolUse("Edit", { file_path: "src/fix.ts", new_string: "x" });
        assert(!ccIsBlocked(ccImpl.output));
      });
    },
  },

  {
    id: "T1-R3-04",
    tier: 1,
    feature: "R3",
    title: "Synthetic parent/child flow propagates wait, user, and done terminals",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "pr-release",
          "pr-checks.md",
          `---
flow: 1
start: parent
---
## facts
ci: pass | pending | fail

## check_ci
when: ci=?
act: tool~^bash$,command~^gh pr checks\\b
ok: text~\\bPASS\\b => ci=pass
ok: text~\\bPENDING\\b => ci=pending
fail: text~\\bFAIL\\b => ci=fail
Check PR CI status.

## ready
when: ci=pass
terminal: done
PR checks green.

## wait_ci
when: ci=pending
terminal: wait
owner: ci-runner
CI checks pending; wait for completion.

## needs_human
when: ci=fail
terminal: user
owner: release-owner
CI failed; release owner must inspect.
`,
        );
        sb.writePackFile(
          "pr-release",
          "release-root.md",
          `---
flow: 1
start: prompt text~\\brelease\\b
---
## facts

## gate
when: pr-checks=?
run: pack/pr-checks
Run PR checks subroutine.

## done
when: pr-checks=done
terminal: done
Release checks passed.

## waiting
when: pr-checks=wait
terminal: wait
owner: ci-runner
Waiting on CI runner.

## blocked
when: pr-checks=user
terminal: user
owner: release-owner
Escalated to release owner.
`,
        );

        const check = runFlowCheck([
          "--scope",
          "pack",
          join(sb.home, "packs", "pr-release"),
        ]);
        assertEqual(check.status, 0, `pr-release check failed: ${check.stdout}\n${check.stderr}`);

        // OMP wait yield & owner visibility
        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r3-04" });
        await omp.prompt("prepare release");
        const c1 = await omp.toolCall("bash", { command: "gh pr checks" });
        await omp.toolResult("bash", { command: "gh pr checks" }, "PENDING", { toolCallId: c1.callId });
        await omp.turnStart();
        await omp.command("status");
        assertContains(omp.lastNotify() ?? "", "ci-runner");
        assertEqual(await omp.stop("Waiting on CI"), undefined, "wait terminal should yield stop cleanly");

        const failed = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r3-04-user" });
        await failed.prompt("prepare release");
        const failedChecks = await failed.toolCall("bash", { command: "gh pr checks" });
        await failed.toolResult("bash", { command: "gh pr checks" }, "FAIL", { toolCallId: failedChecks.callId, isError: true });
        await failed.turnStart();
        const owner = failed.flowSnapshots().find((s) => s.key === "pack/release-root")?.stack?.yieldOwner;
        assertDefined(owner, "Parent must yield on the child's user return");
        assertEqual(owner.step, "blocked");
        assertEqual(owner.owner, "release-owner");
        assertEqual(owner.terminal, "user");

        // CC done return pops child back to parent done
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r3-04" });
        await cc.sessionStart();
        await cc.prompt("prepare release");
        const cc1 = await cc.preToolUse("Bash", { command: "gh pr checks" });
        await cc.postToolUse("Bash", { command: "gh pr checks" }, { stdout: "PASS", stderr: "" }, { toolUseId: cc1.callId });
        await cc.postToolBatch();
        assertEqual(await cc.stop("Ready"), undefined);
      });
    },
  },

  {
    id: "T1-R3-05",
    tier: 1,
    feature: "R3",
    title: "Synthetic delegation exercises outside~ and explicit inherited flow bindings",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "delegation",
          "delegate-worker.md",
          `---
flow: 1
start: tool tool~^task$
---
## facts
verified: yes

## review_worker
when: verified=?
act: tool~^bash$,command~^pnpm test\\b
ok: => verified=yes
Verify delegated worker changes with \`pnpm test\`.

## done
when: verified=yes
terminal: done
Delegation verified.
`,
        );
        sb.writePackFile(
          "delegation",
          "require-bind-in-task.md",
          `---
on: tool
match: tool~^task$
when: flow:pack/delegate-worker
do: inject
---
Include \`reflex-bind:\` contract in delegated task dispatch.
`,
        );
        sb.writePackFile(
          "delegation",
          "block-outside-write.md",
          `---
on: tool
match: outside~(?:^|\\n)(?:edit|write)\\s
do: block
---
Target path is outside bound subagent roots.
`,
        );
        sb.writePackFile(
          "delegation",
          "worker-rail.md",
          `---
flow: 1
start: parent
---
## facts
checked: yes

## verify
when: checked=?
act: tool~^bash$,command~^pnpm test\\b
ok: => checked=yes
Worker rail: run \`pnpm test\`.

## done
when: checked=yes
terminal: done
Worker rail satisfied.
`,
        );
        sb.writePackFile("delegation", "worker-gate.md", `---
on: tool
match: tool~^write$
when: sub,flow:pack/worker-rail#verify
do: block
---
Finish pack/worker-rail before writing.
`);

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r3-05" });
        const taskOut = await omp.toolCall("task", { context: "Delegated task", tasks: [{ name: "w1", task: "Implement" }] });
        assertDefined(taskOut.result);
        assert("additionalContext" in taskOut.result);
        assertContains(taskOut.result.additionalContext, "reflex-bind:");

        // Complete parent delegate-worker flow (`pnpm test` -> done)
        const pTest = await omp.toolCall("bash", { command: "pnpm test" });
        await omp.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: pTest.callId });
        await omp.turnStart();
        assertEqual(await omp.stop("Done"), undefined, "delegate-worker must reach done after pnpm test");

        // Bound OMP subagent enforces outside~ AND inherited flow=pack/worker-rail
        const sub = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-r3-05-sub",
          agent: { kind: "sub", id: "DelegatedSub", name: "task", depth: 1, parentId: "omp-r3-05" },
          branch: [
            {
              type: "session_init",
              task: `Implement under src/.\nreflex-bind: write=${sb.repo}/src; flow=pack/worker-rail`,
            },
          ],
        });
        const outBlocked = await sub.toolCall("write", { path: "docs/escape.md", content: "nope" });
        assertDefined(outBlocked.result);
        assert("block" in outBlocked.result && outBlocked.result.block === true, "outside~ must block out-of-root write");
        assertContains(outBlocked.result.reason, "outside bound subagent roots");

        const inBlocked = (await sub.toolCall("write", { path: "src/ok.ts", content: "export const ok = 1;" })).result;
        assert(inBlocked && "block" in inBlocked && inBlocked.block, "Inherited worker rail must block an in-root write before verifying");
        assertContains(inBlocked.reason, "pack/worker-rail");

        const subTest = await sub.toolCall("bash", { command: "pnpm test" });
        await sub.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: subTest.callId });
        await sub.turnStart();
        const inAllowed = await sub.toolCall("write", { path: "src/ok.ts", content: "export const ok = 1;" });
        if (inAllowed.result && "block" in inAllowed.result) {
          throw new Error(`Expected in-root write allowed after rail, got: ${inAllowed.result.reason}`);
        }

        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r3-05" });
        await cc.sessionStart();
        const ccTask = await cc.preToolUse("Task", { prompt: "Implement feature" });
        assertContains(ccAdditionalTextOrEmpty(ccTask.output), "reflex-bind:");
        const ccTest = await cc.preToolUse("Bash", { command: "pnpm test" });
        await cc.postToolUse("Bash", { command: "pnpm test" }, { stdout: "ok", stderr: "" }, { toolUseId: ccTest.callId });
        await cc.postToolBatch();
        assertEqual(await cc.stop("Done"), undefined, "CC delegate-worker must reach done after pnpm test");
      });
    },
  },

  {
    id: "T1-R3-06",
    tier: 1,
    feature: "R3",
    title: "Selective tool-freeze / quarantine latch blocks writes while allowing read-only until cleared",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.copyShippedPacks(["quarantine-latch"]);

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r3-06" });
        await omp.toolCall("edit", { path: "migrations/change.sql", content: "SELECT 1;" });

        const editBlocked = await omp.toolCall("edit", { path: "src/a.ts", content: "x" });
        assertDefined(editBlocked.result);
        assert("block" in editBlocked.result && editBlocked.result.block === true);
        assertContains(editBlocked.result.reason, "Selective tool-freeze active");

        const readAllowed = await omp.toolCall("read", { path: "src/a.ts" });
        if (readAllowed.result && "block" in readAllowed.result) {
          throw new Error(`Read-only tool should not be frozen: ${readAllowed.result.reason}`);
        }
        await omp.toolResult("read", { path: "src/a.ts" }, "content", { toolCallId: readAllowed.callId });
        await omp.turnStart();

        const diag = await omp.toolCall("bash", { command: "git diff" });
        await omp.toolResult("bash", { command: "git diff" }, "inspected", { toolCallId: diag.callId });
        await omp.turnStart();

        const editCleared = await omp.toolCall("edit", { path: "src/a.ts", content: "x" });
        if (editCleared.result && "block" in editCleared.result) {
          throw new Error(`Edit should succeed after quarantine cleared: ${editCleared.result.reason}`);
        }

        // CC verification
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r3-06" });
        await cc.sessionStart();
        await cc.preToolUse("Edit", { file_path: "migrations/change.sql", new_string: "SELECT 1;" });
        const ccEditBlocked = await cc.preToolUse("Edit", { file_path: "src/a.ts", new_string: "x" });
        assert(ccIsBlocked(ccEditBlocked.output));
        assertContains(ccBlockReason(ccEditBlocked.output) ?? "", "Selective tool-freeze active");
      });
    },
  },

  {
    id: "T1-R3-07",
    tier: 1,
    feature: "R3",
    title: "Synthetic two-child director re-stamps an expired turn-based checkpoint (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "checkpoint",
          "child-lint.md",
          `---
flow: 1
start: parent
---
## facts
linted: yes

## run_lint
when: linted=?
act: tool~^bash$,command~^pnpm lint\\b
ok: => linted=yes
Run lint child.

## done
when: linted=yes
terminal: done
Lint child done.
`,
        );
        sb.writePackFile(
          "checkpoint",
          "child-test.md",
          `---
flow: 1
start: parent
---
## facts
tested: yes

## run_test
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run test child.

## done
when: tested=yes
terminal: done
Test child done.
`,
        );
        sb.writePackFile(
          "checkpoint",
          "director-ttl.md",
          `---
flow: 1
start: prompt text~\\bcheckpoint\\b
ttl: 2t
---
## facts
approved: yes

## step_lint
when: child-lint=?
run: pack/child-lint
Run lint subroutine first.

## step_test
when: child-lint=done, child-test=?
run: pack/child-test
Run test subroutine second.

## stamp
when: child-lint=done, child-test=done, approved=?
act: tool~^bash$,command~^echo approved
ok: => approved=yes
Stamp checkpoint.

## ready
when: child-lint=done, child-test=done, approved=yes
terminal: wait
owner: agent
Checkpoint active.
`,
        );
        sb.writePackFile(
          "checkpoint",
          "gate-ttl.md",
          `---
on: tool
match: tool~^bash$,command~^git push
when: flow:pack/director-ttl#stamp
do: block
---
Checkpoint expired; re-stamp with echo approved.
`,
        );

        const check = runFlowCheck(["--scope", "pack", join(sb.home, "packs", "checkpoint")]);
        assertEqual(check.status, 0, `Multi-child director check failed: ${check.stdout}\n${check.stderr}`);

        // OMP: compose 2 children, stamp checkpoint, verify valid at +1 tool call, expired at +2t, re-stamped
        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r3-07" });
        await omp.prompt("run checkpoint");

        const c1 = await omp.toolCall("bash", { command: "pnpm lint" });
        await omp.toolResult("bash", { command: "pnpm lint" }, "ok", { toolCallId: c1.callId });
        await omp.turnStart();

        const c2 = await omp.toolCall("bash", { command: "pnpm test" });
        await omp.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: c2.callId });
        await omp.turnStart();

        const c3 = await omp.toolCall("bash", { command: "echo approved" });
        await omp.toolResult("bash", { command: "echo approved" }, "ok", { toolCallId: c3.callId });
        await omp.turnStart();

        const pushOk = await omp.toolCall("bash", { command: "git push a" });
        assert(!pushOk.result || !("block" in pushOk.result), "Push +1 within ttl: 2t must be allowed");

        const pushExpired = await omp.toolCall("bash", { command: "git push b" });
        assertDefined(pushExpired.result);
        assert("block" in pushExpired.result && pushExpired.result.block === true, "Push +2 must expire ttl: 2t and trigger stamp gate");
        assertContains(pushExpired.result.reason, "Checkpoint expired");

        const restamp = await omp.toolCall("bash", { command: "echo approved" });
        await omp.toolResult("bash", { command: "echo approved" }, "ok", { toolCallId: restamp.callId });
        await omp.turnStart();
        const retry = (await omp.toolCall("bash", { command: "git push b" })).result;
        assert(!retry || !("block" in retry), "Re-stamp must unlock the blocked push");
        assertEqual(await omp.stop("Checkpoint done"), undefined);

        // CC: same multi-child + ttl: 2t expiry verification
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r3-07" });
        await cc.sessionStart();
        await cc.prompt("run checkpoint");
        const cc1 = await cc.preToolUse("Bash", { command: "pnpm lint" });
        await cc.postToolUse("Bash", { command: "pnpm lint" }, { stdout: "ok", stderr: "" }, { toolUseId: cc1.callId });
        await cc.postToolBatch();
        const cc2 = await cc.preToolUse("Bash", { command: "pnpm test" });
        await cc.postToolUse("Bash", { command: "pnpm test" }, { stdout: "ok", stderr: "" }, { toolUseId: cc2.callId });
        await cc.postToolBatch();
        const cc3 = await cc.preToolUse("Bash", { command: "echo approved" });
        await cc.postToolUse("Bash", { command: "echo approved" }, { stdout: "ok", stderr: "" }, { toolUseId: cc3.callId });
        await cc.postToolBatch();

        assert(!ccIsBlocked((await cc.preToolUse("Bash", { command: "git push a" })).output), "CC push +1 within ttl: 2t must be allowed");
        assert(ccIsBlocked((await cc.preToolUse("Bash", { command: "git push b" })).output), "CC push +2 must expire ttl: 2t");
        const ccRestamp = await cc.preToolUse("Bash", { command: "echo approved" });
        await cc.postToolUse("Bash", { command: "echo approved" }, { stdout: "ok", stderr: "" }, { toolUseId: ccRestamp.callId });
        await cc.postToolBatch();
        assert(!ccIsBlocked((await cc.preToolUse("Bash", { command: "git push b" })).output),
          "CC re-stamp must unlock the blocked push");
        assertEqual(await cc.stop("Checkpoint done"), undefined);
      });
    },
  },
  {
    id: "T1-R3-08",
    tier: 1,
    feature: "R3",
    title: "Shipped release, delegation, deploy checkpoint, and ship gates deliver on both hosts",
    run: async (ctx) => {
      const scenarios = [
        { packs: ["release-subroutines"], prompt: "Use prepare-release", tool: "Bash", input: { command: "gh pr create" }, rule: "block-release-before-preflight" },
        { packs: ["delegation-contract", "subagent-bind"], prompt: "Use delegation-contract", tool: "Task", input: { prompt: "Inspect project" }, rule: "require-subagent-bind" },
        { packs: ["ttl-checkpoint"], prompt: "Use deploy-checkpoint", tool: "Bash", input: { command: "deploy staging" }, rule: "gate-deploy-without-checkpoint" },
        { packs: ["ship-director", "tdd-rail", "release-subroutines"], prompt: "Use ship-director", tool: "Bash", input: { command: "git push" }, rule: "gate-ship-director" },
      ];
      for (const { packs, prompt, tool, input, rule } of scenarios) {
        await ctx.withSandbox(async (sb) => {
          sb.copyShippedPacks(packs);
          const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: `omp-${rule}` });
          const cc = new CCSessionDriver({ cwd: sb.repo, home: sb.home, sessionId: `cc-${rule}` });
          await omp.prompt(prompt);
          await cc.sessionStart();
          await cc.prompt(prompt);
          const ompInput = tool === "Task" ? { tasks: [{ name: "worker", task: input.prompt }] } : input;
          const om = await omp.toolCall(tool.toLowerCase(), ompInput);
          const cl = await cc.preToolUse(tool, input);
          assert(om.result && "block" in om.result && om.result.block, `OMP must enforce ${rule}`);
          assert(ccIsBlocked(cl.output), `CC must enforce ${rule}`);
          const hits = sb.readLogsOfKind("fired");
          for (const id of [om.callId, cl.callId]) {
            assert(hits.some((row) => row.call === id && row.reflex === rule && row.action === "block" && row.delivered),
              `${rule} must deliver a block for ${id}`);
          }
        });
      }
    },
  },
];

function ccAdditionalTextOrEmpty(out: Record<string, unknown> | undefined): string {
  if (!out || typeof out.hookSpecificOutput !== "object" || out.hookSpecificOutput === null) return "";
  const ctx = (out.hookSpecificOutput as Record<string, unknown>).additionalContext;
  return typeof ctx === "string" ? ctx : "";
}
