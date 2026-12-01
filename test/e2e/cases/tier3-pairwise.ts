import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assert, assertContains, assertDefined, assertEqual, assertNotContains } from "../lib/assert.ts";
import { CCSessionDriver, ccAdditionalContext, ccBlockReason, ccIsBlocked } from "../lib/cc-driver.ts";
import {
  pickTunedFlowPath,
  runCompileSkill,
  runFlowCheck,
  runFlowReplay,
  runFlowReplayOmp,
  runFlowTunePack,
  runRecursiveTune,
  runSkillLintText,
} from "../lib/cli-driver.ts";
import { startOmpDriver } from "../lib/omp-driver.ts";
import type { E2ECase } from "../lib/types.ts";

export const tier3Cases: E2ECase[] = [
  // T3-01: R1 + R2
  {
    id: "T3-01",
    tier: 3,
    feature: "CROSS",
    title: "Pairwise R1+R2: Comma-AND start:/act: flow gates when: flow:#step block & inject on same signal (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "r1r2",
          "mig-gate.md",
          `---
flow: 1
start: tool tool~^write$,path~^migrations/
---
## facts
verified: yes

## verify
when: verified=?
act: tool~^bash$,command~^pnpm db:verify\\b
ok: => verified=yes
Run \`pnpm db:verify\` for migrations.

## done
when: verified=yes
terminal: done
Migrations verified.
`,
        );
        sb.writePackFile(
          "r1r2",
          "inject-mig.md",
          `---
on: tool
match: tool~^(?:edit|write)$,path~^migrations/
when: flow:pack/mig-gate#verify
do: inject
---
Migration gate armed on same signal.
`,
        );
        sb.writePackFile(
          "r1r2",
          "block-push-mig.md",
          `---
on: tool
match: tool~^bash$,command~^git push\\b
when: flow:pack/mig-gate#verify
do: block
---
Cannot push while migration verification is pending.
`,
        );

        // OMP: non-migrations/ write and edit on migrations/ do not start mig-gate or trigger inject-mig
        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t3-01" });
        const nonMigWrite = await omp.toolCall("write", { path: "src/app.ts", content: "export const a = 1;" });
        assertEqual(omp.flowSnapshots().length, 0, "Non-migrations write must not start mig-gate");
        if (nonMigWrite.result && "additionalContext" in nonMigWrite.result) {
          assertNotContains(nonMigWrite.result.additionalContext, "Migration gate armed on same signal.");
        }

        const preEditMig = await omp.toolCall("edit", { path: "migrations/000.sql", content: "-- pre" });
        assertEqual(omp.flowSnapshots().length, 0, "edit must not match start: tool~^write$,path~^migrations/");
        if (preEditMig.result && "additionalContext" in preEditMig.result) {
          assertNotContains(preEditMig.result.additionalContext, "Migration gate armed on same signal.");
        }

        // Starting write on migrations/ sees when: flow:pack/mig-gate#verify inject on same signal
        const startWrite = await omp.toolCall("write", { path: "migrations/001.sql", content: "ALTER TABLE a;" });
        assertDefined(startWrite.result);
        assert("additionalContext" in startWrite.result);
        assertContains(startWrite.result.additionalContext, "Migration gate armed on same signal.");

        const pushBlocked = await omp.toolCall("bash", { command: "git push origin main" });
        assertDefined(pushBlocked.result);
        assert("block" in pushBlocked.result && pushBlocked.result.block === true);
        assertContains(pushBlocked.result.reason, "Cannot push while migration verification is pending.");

        const verifyCall = await omp.toolCall("bash", { command: "pnpm db:verify" });
        await omp.toolResult("bash", { command: "pnpm db:verify" }, "ok", { toolCallId: verifyCall.callId });
        await omp.turnStart();

        const pushOk = await omp.toolCall("bash", { command: "git push origin main" });
        if (pushOk.result && "block" in pushOk.result) {
          throw new Error(`Push should be unblocked after done: ${pushOk.result.reason}`);
        }

        // After mig-gate reaches done, edit on migrations/002.sql matches inject-mig match: but when: flow:pack/mig-gate#verify is false
        const postDoneEdit = await omp.toolCall("edit", { path: "migrations/002.sql", content: "ALTER TABLE b;" });
        if (postDoneEdit.result && "additionalContext" in postDoneEdit.result) {
          assertNotContains(postDoneEdit.result.additionalContext, "Migration gate armed on same signal.");
        }

        // CC parity
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-t3-01" });
        await cc.sessionStart();
        const ccNonMig = await cc.preToolUse("Write", { file_path: "src/app.ts", content: "const x = 1;" });
        assertEqual(cc.lastProjection?.snapshots.length ?? 0, 0, "CC non-migrations write must not start mig-gate");
        assertNotContains(ccAdditionalContext(ccNonMig.output) ?? "", "Migration gate armed on same signal.");

        const ccWrite = await cc.preToolUse("Write", { file_path: "migrations/001.sql", content: "SELECT 1;" });
        assertContains(ccAdditionalContext(ccWrite.output) ?? "", "Migration gate armed on same signal.");
        await cc.postToolUse("Write", { file_path: "migrations/001.sql" }, { filePath: "migrations/001.sql" }, { toolUseId: ccWrite.callId });
        await cc.postToolBatch();

        const ccPush = await cc.preToolUse("Bash", { command: "git push origin main" });
        assert(ccIsBlocked(ccPush.output));
        assertContains(ccBlockReason(ccPush.output) ?? "", "Cannot push while migration verification is pending.");

        const ccVerify = await cc.preToolUse("Bash", { command: "pnpm db:verify" });
        await cc.postToolUse("Bash", { command: "pnpm db:verify" }, { stdout: "ok", stderr: "" }, { toolUseId: ccVerify.callId });
        await cc.postToolBatch();

        const ccPostDoneEdit = await cc.preToolUse("Edit", { file_path: "migrations/002.sql", new_string: "SELECT 2;" });
        assertNotContains(ccAdditionalContext(ccPostDoneEdit.output) ?? "", "Migration gate armed on same signal.");
      });
    },
  },

  // T3-02: R1 + R3
  {
    id: "T3-02",
    tier: 3,
    feature: "CROSS",
    title: "Pairwise R1+R3: ttl: 3t checkpoint + start: parent Director child step visibility via when: flow:",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "r1r3",
          "child-qa.md",
          `---
flow: 1
start: parent
---
## facts
checked: yes

## run_qa
when: checked=?
act: tool~^bash$,command~^pnpm qa\\b
ok: => checked=yes
Run QA child step.

## done
when: checked=yes
terminal: done
QA child complete.
`,
        );
        sb.writePackFile(
          "r1r3",
          "director-gate.md",
          `---
flow: 1
start: prompt text~\\brelease\\b
ttl: 3t
---
## facts
stamped: yes

## qa_phase
when: child-qa=?
run: pack/child-qa
Execute QA subroutine.

## stamp_phase
when: child-qa=done, stamped=?
act: tool~^bash$,command~^echo stamp\\b
ok: => stamped=yes
Stamp release checkpoint.

## ready
when: child-qa=done, stamped=yes
terminal: wait
owner: release-bot
Checkpoint active.
`,
        );
        sb.writePackFile(
          "r1r3",
          "watch-child.md",
          `---
on: tool
match: tool~^bash$,command~^pnpm qa\\b
when: flow:pack/child-qa#run_qa
do: inject
---
Child step pack/child-qa#run_qa visible to when: flow:.
`,
        );
        sb.writePackFile(
          "r1r3",
          "block-deploy-unready.md",
          `---
on: tool
match: tool~^bash$,command~^pnpm deploy\\b
when: flow:pack/director-gate#stamp_phase
do: block
---
Release checkpoint expired or unstamped.
`,
        );

        const check = runFlowCheck(["--scope", "pack", join(sb.home, "packs", "r1r3")]);
        assertEqual(check.status, 0, `flow-check failed: ${check.stdout}\n${check.stderr}`);

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t3-02" });
        // Before director-gate/child-qa start, watch-child must NOT inject
        const preReleaseQa = await omp.toolCall("bash", { command: "pnpm qa" });
        if (preReleaseQa.result && "additionalContext" in preReleaseQa.result) {
          assertNotContains(preReleaseQa.result.additionalContext, "Child step pack/child-qa#run_qa visible to when: flow:.");
        }

        await omp.prompt("release");

        // Child step is current -> watch-child injects
        const qa = await omp.toolCall("bash", { command: "pnpm qa" });
        assertDefined(qa.result);
        assert("additionalContext" in qa.result);
        assertContains(qa.result.additionalContext, "Child step pack/child-qa#run_qa visible to when: flow:.");
        await omp.toolResult("bash", { command: "pnpm qa" }, "ok", { toolCallId: qa.callId });
        await omp.turnStart();

        // After child-qa returned done, watch-child (when: flow:pack/child-qa#run_qa) must NOT inject
        const postChildQa = await omp.toolCall("bash", { command: "pnpm qa" });
        if (postChildQa.result && "additionalContext" in postChildQa.result) {
          assertNotContains(postChildQa.result.additionalContext, "Child step pack/child-qa#run_qa visible to when: flow:.");
        }

        // Stamp checkpoint -> wait terminal
        const st = await omp.toolCall("bash", { command: "echo stamp" });
        await omp.toolResult("bash", { command: "echo stamp" }, "ok", { toolCallId: st.callId });
        await omp.turnStart();

        // Within ttl: 3t (delta 1, 2): deploy allowed
        assert(!((await omp.toolCall("bash", { command: "pnpm deploy" })).result as { block?: boolean } | undefined)?.block);
        assert(!((await omp.toolCall("bash", { command: "pnpm deploy" })).result as { block?: boolean } | undefined)?.block);

        // Call +3 expires ttl: 3t -> back to stamp_phase (child-qa=done return fact does NOT expire!) -> block-deploy-unready fires
        const expired = await omp.toolCall("bash", { command: "pnpm deploy" });
        assertDefined(expired.result);
        assert("block" in expired.result && expired.result.block === true);
        assertContains(expired.result.reason, "Release checkpoint expired or unstamped.");
      });
    },
  },

  // T3-03: R2 + R3
  {
    id: "T3-03",
    tier: 3,
    feature: "CROSS",
    title: "Pairwise R2+R3: start: parent child using multi-field comma-AND act: and fail:/ok: latches",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "r2r3",
          "tdd-child.md",
          `---
flow: 1
start: parent
---
## facts
red: seen
edited: yes
green: seen

## red_check
when: red=?, green=?
act: tool~^bash$,command~^pnpm test\\b
fail: tool~^bash$,command~^pnpm test,text~FAIL => red=seen
ok: tool~^bash$,command~^pnpm test,text~PASS => green=seen
Run failing baseline first.

## edit_fix
when: red=seen, edited=?, green=?
act: tool~^edit$,path~^src/,content~export
ok: => edited=yes
Edit src/ with export.

## green_check
when: red=seen, edited=yes, green=?
act: tool~^bash$,command~^pnpm test\\b
ok: tool~^bash$,command~^pnpm test,text~PASS => green=seen
Verify passing test.

## done
when: green=seen
terminal: done
Child TDD latch done.
`,
        );
        sb.writePackFile(
          "r2r3",
          "tdd-director.md",
          `---
flow: 1
start: prompt text~\\btdd-director\\b
---
## facts
## child_phase
when: tdd-child=?
run: pack/tdd-child
Run TDD child subroutine.
## done
when: tdd-child=done
terminal: done
Director complete.
`,
        );

        const check = runFlowCheck(["--scope", "pack", join(sb.home, "packs", "r2r3")]);
        assertEqual(check.status, 0, `flow-check failed: ${check.stdout}\n${check.stderr}`);

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t3-03" });
        await omp.prompt("run tdd-director");

        // Out-of-turn edit in src/ with export blocked while child is in red_check
        const earlyEdit = await omp.toolCall("edit", { path: "src/bug.ts", content: "export const x = 1;" });
        assertDefined(earlyEdit.result);
        assert("block" in earlyEdit.result && earlyEdit.result.block === true);

        const c1 = await omp.toolCall("bash", { command: "pnpm test" });
        await omp.toolResult("bash", { command: "pnpm test" }, "1 FAIL", { toolCallId: c1.callId, isError: true });
        await omp.turnStart();

        // Mismatched path (docs/bug.ts with export) and mismatched content (src/bug.ts without export)
        // must BOTH fail to satisfy comma-AND act: tool~^edit$,path~^src/,content~export
        const badPathEdit = await omp.toolCall("edit", { path: "docs/bug.ts", content: "export const x = 2;" });
        if (badPathEdit.result && "block" in badPathEdit.result) {
          throw new Error(`Mismatched path edit is unrelated and must not be blocked: ${badPathEdit.result.reason}`);
        }
        await omp.toolResult("edit", { path: "docs/bug.ts", content: "export const x = 2;" }, "ok", { toolCallId: badPathEdit.callId });
        await omp.turnStart();

        const badContentEdit = await omp.toolCall("edit", { path: "src/bug.ts", content: "const x = 2;" });
        if (badContentEdit.result && "block" in badContentEdit.result) {
          throw new Error(`Mismatched content edit is unrelated and must not be blocked: ${badContentEdit.result.reason}`);
        }
        await omp.toolResult("edit", { path: "src/bug.ts", content: "const x = 2;" }, "ok", { toolCallId: badContentEdit.callId });
        await omp.turnStart();

        const testAfterMismatches = await omp.toolCall("bash", { command: "pnpm test" });
        assertDefined(testAfterMismatches.result);
        assert("block" in testAfterMismatches.result && testAfterMismatches.result.block === true, "edit_fix must not advance on mismatched path or content");
        assertContains(testAfterMismatches.result.reason, 'step "edit_fix"');

        const c2 = await omp.toolCall("edit", { path: "src/bug.ts", content: "export const x = 2;" });
        if (c2.result && "block" in c2.result) throw new Error(`Expected edit admitted: ${c2.result.reason}`);
        await omp.toolResult("edit", { path: "src/bug.ts", content: "export const x = 2;" }, "ok", { toolCallId: c2.callId });
        await omp.turnStart();

        const c3 = await omp.toolCall("bash", { command: "pnpm test" });
        await omp.toolResult("bash", { command: "pnpm test" }, "1 PASS", { toolCallId: c3.callId, isError: false });
        await omp.turnStart();

        assertEqual(await omp.stop("Done"), undefined, "Director + comma-AND child should complete cleanly");
      });
    },
  },

  // T3-04: R2 + R5
  {
    id: "T3-04",
    tier: 3,
    feature: "CROSS",
    title: "Pairwise R2+R5: Opt-in when: sub flow with comma-AND act: and outside~ root enforcement",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "r2r5",
          "sub-src-flow.md",
          `---
flow: 1
start: tool tool~^bash$,command~^echo start-sub-r2r5
when: sub
---
## facts
edited: yes
tested: yes

## edit_src
when: edited=?
act: tool~^edit$,path~^src/
ok: => edited=yes
Subagent: edit file under src/.

## test_src
when: edited=yes, tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Subagent: run \`pnpm test\`.

## done
when: tested=yes
terminal: done
Done.
`,
        );
        sb.writePackFile(
          "r2r5",
          "outside-block.md",
          `---
on: tool
match: outside~(?:^|\\n)(?:edit|write)\\s
do: block
---
Subagent cannot write outside bound root.
`,
        );

        const sub = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-t3-04",
          agent: { kind: "sub", id: "W25", name: "task", depth: 1, parentId: "Main" },
          branch: [{ type: "session_init", task: `Work on src/.\nreflex-bind: write=${sb.repo}/src` }],
        });

        await sub.toolCall("bash", { command: "echo start-sub-r2r5" });

        // Out-of-turn `pnpm test` blocked while at edit_src
        const earlyTest = await sub.toolCall("bash", { command: "pnpm test" });
        assertDefined(earlyTest.result);
        assert("block" in earlyTest.result && earlyTest.result.block === true);

        // Out-of-root edit blocked by outside~
        const outWrite = await sub.toolCall("edit", { path: "docs/bad.md", content: "x" });
        assertDefined(outWrite.result);
        assert("block" in outWrite.result && outWrite.result.block === true);
        assertContains(outWrite.result.reason, "Subagent cannot write outside bound root.");

        // In-root edit matching act: tool~^edit$,path~^src/ advances to test_src -> pnpm test -> done
        const e = await sub.toolCall("edit", { path: "src/ok.ts", content: "export const a = 1;" });
        await sub.toolResult("edit", { path: "src/ok.ts" }, "ok", { toolCallId: e.callId });
        await sub.turnStart();

        const t = await sub.toolCall("bash", { command: "pnpm test" });
        await sub.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: t.callId });
        await sub.turnStart();

        assert(
          sb.readLogsOfKind("flow").some((r) => r.flow === "pack/sub-src-flow" && r.event === "done" && r.agent === "W25"),
          "Subagent comma-AND flow must reach done",
        );
      });
    },
  },

  // T3-05: R3 + R5
  {
    id: "T3-05",
    tier: 3,
    feature: "CROSS",
    title: "Pairwise R3+R5: Delegation contract + reflex-bind: flow= inherits start: parent rail while isolating parent",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "r3r5",
          "worker-subroutine.md",
          `---
flow: 1
start: parent
---
## facts
tested: yes
committed: yes

## verify
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run \`pnpm test\` in worker.

## handoff_ready
when: tested=yes, committed=?
act: tool~^bash$,command~^git status\\b
ok: => committed=yes
Check git status before handoff.

## done
when: committed=yes
terminal: done
Worker subroutine done.
`,
        );

        const parent = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t3-05-parent" });
        const parentSnapsBefore = JSON.stringify(parent.flowSnapshots());

        const worker = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-t3-05-sub",
          agent: { kind: "sub", id: "DelegatedWorker", name: "task", depth: 1, parentId: "omp-t3-05-parent" },
          branch: [{ type: "session_init", task: "Verify fix.\nreflex-bind: flow=pack/worker-subroutine" }],
        });

        // Calling git status before pnpm test is blocked out-of-turn by inherited start: parent rail
        const earlyStatus = await worker.toolCall("bash", { command: "git status" });
        assertDefined(earlyStatus.result);
        assert("block" in earlyStatus.result && earlyStatus.result.block === true);

        const t1 = await worker.toolCall("bash", { command: "pnpm test" });
        await worker.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: t1.callId });
        await worker.turnStart();

        const t2 = await worker.toolCall("bash", { command: "git status" });
        await worker.toolResult("bash", { command: "git status" }, "clean", { toolCallId: t2.callId });
        await worker.turnStart();

        assert(
          sb.readLogsOfKind("flow").some((r) => r.flow === "pack/worker-subroutine" && r.event === "done" && r.agent === "DelegatedWorker"),
          "Inherited start: parent worker subroutine must complete in subagent",
        );
        assertEqual(JSON.stringify(parent.flowSnapshots()), parentSnapsBefore, "Parent FlowRuntime must stay isolated");
      });
    },
  },

  // T3-06: R1 + R5
  {
    id: "T3-06",
    tier: 3,
    feature: "CROSS",
    title: "Pairwise R1+R5: when: sub,flow:pack/subflow#step gates rule inside active subagent without leaking to main or siblings",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "r1r5",
          "sub-rail.md",
          `---
flow: 1
start: tool tool~^write$,path~^src/
when: sub
---
## facts
tested: yes

## verify
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run \`pnpm test\`.

## done
when: tested=yes
terminal: done
Done.
`,
        );
        sb.writePackFile(
          "r1r5",
          "sub-flow-gate.md",
          `---
on: tool
match: tool~^edit$
when: sub,flow:pack/sub-rail#verify
do: block
---
Blocked by combined when: sub,flow:pack/sub-rail#verify rule.
`,
        );

        // OMP: main never triggers; active subagent blocks edit during #verify; second unbound subagent without flow allows edit
        const ompMain = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t3-06-main" });
        assertEqual((await ompMain.toolCall("edit", { path: "src/a.ts", content: "1" })).result, undefined);

        const ompSub1 = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-t3-06-sub1",
          agent: { kind: "sub", id: "Sub1", name: "task", depth: 1, parentId: "omp-t3-06-main" },
        });
        await ompSub1.toolCall("write", { path: "src/a.ts", content: "1" });
        const sub1Blocked = await ompSub1.toolCall("edit", { path: "src/a.ts", content: "2" });
        assertDefined(sub1Blocked.result);
        assert("block" in sub1Blocked.result && sub1Blocked.result.block === true);
        assertContains(sub1Blocked.result.reason, "when: sub,flow:pack/sub-rail#verify");

        const ompSub2 = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-t3-06-sub2",
          agent: { kind: "sub", id: "Sub2", name: "task", depth: 1, parentId: "omp-t3-06-main" },
        });
        assertEqual((await ompSub2.toolCall("edit", { path: "src/b.ts", content: "2" })).result, undefined);

        // CC parity across agent_id
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-t3-06" });
        await cc.sessionStart();
        await cc.sessionStart({ agentId: "s1" });
        await cc.sessionStart({ agentId: "s2" });
        const w = await cc.preToolUse("Write", { file_path: "src/a.ts", content: "1" }, { agentId: "s1" });
        await cc.postToolUse("Write", { file_path: "src/a.ts" }, { filePath: "src/a.ts" }, { toolUseId: w.callId, agentId: "s1" });
        await cc.postToolBatch({ agentId: "s1" });

        assert(ccIsBlocked((await cc.preToolUse("Edit", { file_path: "src/a.ts", new_string: "2" }, { agentId: "s1" })).output));
        assert(!ccIsBlocked((await cc.preToolUse("Edit", { file_path: "src/b.ts", new_string: "2" }, { agentId: "s2" })).output));
        assert(!ccIsBlocked((await cc.preToolUse("Edit", { file_path: "src/m.ts", new_string: "2" })).output));
      });
    },
  },

  // T3-07: R4 + R1 / R2
  {
    id: "T3-07",
    tier: 3,
    feature: "CROSS",
    title: "Pairwise R4+R1/R2: D1-compiled shadow pack with comma-AND / when: flow: passes flow:check, lint, and shadow replay",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const skillPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "tdd-guard.md");
        const skillText = readFileSync(skillPath, "utf8");
        const compileOut = join(sb.out, "d1-pack");
        const res = runCompileSkill([skillPath, "--deterministic", "--out", compileOut]);
        assertEqual(res.status, 0, `compile-skill --deterministic failed:\n${res.stdout}\n${res.stderr}`);

        const check = runFlowCheck(["--scope", "pack", compileOut]);
        assertEqual(check.status, 0, `flow:check failed on D1 output:\n${check.stdout}\n${check.stderr}`);

        for (const f of readdirSync(compileOut).filter((n) => n.endsWith(".md"))) {
          const problems = runSkillLintText(readFileSync(join(compileOut, f), "utf8"), skillText);
          assertEqual(problems.length, 0, `cc-skill-lint problems in ${f}: ${problems.join("; ")}`);
        }

        const flowName = readdirSync(compileOut).find((f) => f.endsWith(".md") && /^flow:/m.test(readFileSync(join(compileOut, f), "utf8")));
        assertDefined(flowName, "Expected compiled flow file");
        const tracesDir = join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "cc");
        const replay = runFlowReplay(join(compileOut, flowName), tracesDir, join(tracesDir, "prompt.md"), ["--reps", "1-1", "--json"]);
        assertEqual(replay.status, 0, `flow-replay failed: ${replay.stderr}`);
        const rows = JSON.parse(replay.stdout) as { id: string; divergences: unknown[] }[];
        assertEqual(rows[0]?.divergences.length, 0, "D1 shadow pack must have 0 false blocks on cc-pass-1");
      });
    },
  },

  // T3-08: R4 + R3
  {
    id: "T3-08",
    tier: 3,
    feature: "CROSS",
    title: "Pairwise R4+R3: D1-compiled shadow pack coexists with shipped packs/ in <home>/packs/ without stem collision",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.copyShippedPacks();
        const skillPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "migration-check.md");
        const compiledDir = join(sb.home, "packs", "compiled-migration-check");
        const res = runCompileSkill([skillPath, "--deterministic", "--out", compiledDir]);
        assertEqual(res.status, 0, `compile-skill --deterministic failed:\n${res.stdout}\n${res.stderr}`);

        const allPackDirs = readdirSync(join(sb.home, "packs"), { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => join(sb.home, "packs", d.name));
        const check = runFlowCheck(["--scope", "pack", ...allPackDirs]);
        assertEqual(check.status, 0, `Coexisting shipped + D1 packs must pass flow:check:\n${check.stdout}\n${check.stderr}`);

        // Live OMP session loads both without errors or shadow interference
        const shippedOnly = ctx.createSandbox();
        let shippedResult;
        try {
          shippedOnly.copyShippedPacks();
          const control = await startOmpDriver({ cwd: shippedOnly.repo, home: shippedOnly.home, sessionId: "omp-t3-08-control" });
          await control.prompt("migration check");
          shippedResult = (await control.toolCall("bash", { command: "git reset --hard" })).result;
        } finally {
          shippedOnly.cleanup();
        }
        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t3-08" });
        await omp.prompt("migration check");
        const resetCall = await omp.toolCall("bash", { command: "git reset --hard" });
        assertEqual(JSON.stringify(resetCall.result), JSON.stringify(shippedResult), "Compiled shadow pack must not change the shipped decision");
        assert(omp.flowSnapshots().some((s) => s.key === "pack/migration-check" && s.run.active),
          "Compiled migration flow must actually activate in shadow");
      });
    },
  },

  // T3-09: R6 + R1 / R2
  {
    id: "T3-09",
    tier: 3,
    feature: "CROSS",
    title: "Pairwise R6+R1/R2: flow-replay, flow_replay_omp, and flow-tune evaluate comma-AND and when: flow: traces",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writePackFile(
          "r6r1r2",
          "tdd-r1r2.md",
          `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
mode: check | skip
edited: yes
tested: yes
committed: yes
checked: yes

## edit_step
when: edited=?
act: tool~^edit$,path~^src/
ok: => edited=yes
Edit src/.

## test_step
when: edited=yes, tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run tests.

## commit_step
when: tested=yes, committed=?
act: tool~^bash$,command~^git commit\\b
ok: => committed=yes
Commit fix.

## status_step
when: committed=yes, mode=check, checked=?
act: tool~^bash$,command~^git status\\b
ok: => checked=yes
Check status.

## done
when: committed=yes
terminal: done
Done.
`,
        );
        sb.writePackFile(
          "r6r1r2",
          "when-flow-commit.md",
          `---
on: tool
match: tool~^bash$,command~^git commit\\b
when: flow:pack/tdd-r1r2#edit_step
do: block
---
Run pnpm test before commit.
`,
        );
        const packDir = dirname(flowPath);
        const gate = "pack/when-flow-commit";

        const ccTraces = join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "cc");
        const ccReplay = runFlowReplay(packDir, ccTraces, join(ccTraces, "prompt.md"), ["--json"]);
        assertEqual(ccReplay.status, 0, `flow-replay failed: ${ccReplay.stderr}`);
        const ccRows = JSON.parse(ccReplay.stdout) as { id: string; divergences: { rule?: string }[]; done: boolean }[];
        const ccPass1 = ccRows.find((r) => r.id === "cc-pass-1");
        const ccFail1 = ccRows.find((r) => r.id === "cc-fail-1");
        assertDefined(ccPass1);
        assertDefined(ccFail1);
        assertEqual(ccPass1.divergences.length, 0);
        assert(ccFail1.divergences.some((d) => d.rule === gate), "CC replay must observe the sibling rule");

        const ompTraces = join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "omp");
        const ompReplay = runFlowReplayOmp(packDir, ompTraces, ["--json"]);
        assertEqual(ompReplay.status, 0, `flow_replay_omp failed: ${ompReplay.stderr}`);
        const ompRows = JSON.parse(ompReplay.stdout) as { run: string; divergences: string[] }[];
        const ompPass1 = ompRows.find((r) => r.run === "case1.1.base");
        assertDefined(ompPass1);
        assertEqual(ompPass1.divergences.length, 0, "OMP case1.1.base must have 0 divergences on comma-AND path flow");
        assert(ompRows.find((r) => r.run === "case1.3.base")?.divergences.some((d) => d.includes(`rule block ${gate}`)),
          "OMP replay must observe the sibling rule on the untested commit");

        const tuneRes = runFlowTunePack(ompTraces, packDir);
        assertEqual(tuneRes.status, 0, `flow-tune --sessions failed: ${tuneRes.stderr}`);
        const tuned = JSON.parse(tuneRes.stdout) as { runs: { id: string; divergences: string[] }[] };
        assert(tuned.runs.some((r) => r.divergences.some((d) => d.includes(`rule block ${gate}`))),
          "OMP tuning must also observe the sibling rule");
      });
    },
  },

  // T3-10: R6 + R3 / R4 / R5 (and R4+R5 shadow safety in subagents)
  {
    id: "T3-10",
    tier: 3,
    feature: "CROSS",
    title: "Pairwise R6+R3/R4/R5: Recursive tune loop across R3 packs, D1 shadow output, and R5 subagent traces",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        // 1. Compile D1 shadow pack and confirm R4+R5 safety (non-interfering in subagent session)
        const skillPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "tdd-guard.md");
        const shadowDir = join(sb.home, "packs", "tdd-shadow-sub");
        const comp = runCompileSkill([skillPath, "--deterministic", "--out", shadowDir]);
        assertEqual(comp.status, 0, `compile-skill --deterministic failed: ${comp.stderr}`);

        const sub = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-t3-10-sub",
          agent: { kind: "sub", id: "SubShadow", name: "task", depth: 1, parentId: "Main" },
        });
        const subPush = await sub.toolCall("bash", { command: "git push --force" });
        assert(!subPush.result || !("block" in subPush.result), "D1 shadow pack must never block in subagent");

        // 2. Run recursive-tune across R3-style flow + CC traces (including a subagent-labeled trace)
        const flowPath = sb.writePackFile(
          "r6all",
          "r3-tune.md",
          `---
flow: 1
start: prompt text~\\btdd\\b
ttl: 5t
---
## facts
mode: check | skip
tested: yes
committed: yes
checked: yes

## test_step
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run \`pnpm test\`.

## commit_step
when: tested=yes, committed=?
act: tool~^bash$,command~^git commit\\b
ok: => committed=yes
Commit fix.

## status_step
when: committed=yes, mode=check, checked=?
act: tool~^bash$,command~^git status\\b
ok: => checked=yes
Check status.

## done
when: committed=yes
terminal: done
Done.
`,
        );

        const tracesDir = join(sb.sessions, "cc-cross");
        cpSync(join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "cc"), tracesDir, { recursive: true });
        // Add a second noisy passing trace so tuning resolves git status cleanly with 0 regressions
        const resultsPath = join(tracesDir, "results.jsonl");
        writeFileSync(
          resultsPath,
          readFileSync(resultsPath, "utf8") +
            `${JSON.stringify({ id: "cc-pass-sub", task: "tdd-guard", arm: "subagent", rep: 4, pass: true, prompt: "Implement the tdd fix and commit." })}\n`,
        );
        const subTrace = readFileSync(join(tracesDir, "runs", "cc-pass-2.jsonl"), "utf8").trim().split("\n")
          .map((line) => JSON.stringify({ ...JSON.parse(line), agent_id: "tune-worker" })).join("\n");
        writeFileSync(join(tracesDir, "runs", "cc-pass-sub.jsonl"), `${subTrace}\n`);

        const rt = runRecursiveTune([
          "--offline",
          "--flow",
          flowPath,
          "--runs",
          tracesDir,
          "--prompt",
          join(tracesDir, "prompt.md"),
          "--iterations",
          "3",
          "--out",
          sb.out,
          "--json",
        ]);
        assertEqual(rt.status, 0, `recursive-tune failed:\n${rt.stdout}\n${rt.stderr}`);

        assert(rt.stdout.trim().startsWith("{"), "recursive-tune --json did not emit a JSON report");
        const report = JSON.parse(rt.stdout) as Record<string, unknown>;
        const tunedFlowPath = pickTunedFlowPath(sb.out, flowPath, report);
        assertDefined(tunedFlowPath, "Expected tuned flow emitted in --out");
        const replay = runFlowReplay(tunedFlowPath, tracesDir, join(tracesDir, "prompt.md"), ["--reps", "1-4", "--json"]);
        assertEqual(replay.status, 0);
        const rows = JSON.parse(replay.stdout) as { id: string; started: boolean; divergences: unknown[] }[];
        for (const id of ["cc-pass-1", "cc-pass-sub"]) {
          const row = rows.find((r) => r.id === id);
          assertDefined(row, `Missing passing replay ${id}`);
          assertEqual(row.started, id === "cc-pass-1", `${id}: a top-level flow must not start in a subagent`);
          assertEqual(row.divergences.length, 0, `Non-regression failed on ${id}`);
        }
      });
    },
  },
];
