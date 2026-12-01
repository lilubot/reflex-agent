import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { compiledProvenance } from "../../../src/loop/dashboard.ts";
import { assert, assertContains, assertDefined, assertEqual, assertNotContains } from "../lib/assert.ts";
import { CCSessionDriver, ccAdditionalContext, ccBlockReason, ccIsBlocked } from "../lib/cc-driver.ts";
import {
  runCompileSkill,
  runFlowCheck,
  runFlowReplay,
  runFlowReplayOmp,
  runFlowTuneSessions,
  runRecursiveTune,
} from "../lib/cli-driver.ts";
import { startOmpDriver } from "../lib/omp-driver.ts";
import type { E2ECase } from "../lib/types.ts";

export const tier2Cases: E2ECase[] = [
  // =========================================================================
  // R1 Boundaries (5 cases)
  // =========================================================================
  {
    id: "T2-R1-01",
    tier: 2,
    feature: "R1",
    title: "Shadow flow invisibility: shadow flow never triggers when: flow: and satisfies !flow:",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "shadow",
          "ghost.md",
          `---
flow: 1
start: prompt text~\\bghost\\b
state: shadow
---
## facts
done_flag: yes

## work
when: done_flag=?
act: tool~^bash$,command~^pnpm test
ok: => done_flag=yes
Shadow step.

## done
when: done_flag=yes
terminal: done
Done.
`,
        );
        sb.writePackFile(
          "shadow",
          "active-on-ghost.md",
          `---
on: tool
match: tool~^bash$
when: flow:pack/ghost
do: block
---
Should NEVER block because pack/ghost is shadow.
`,
        );
        sb.writePackFile(
          "shadow",
          "active-not-ghost.md",
          `---
on: tool
match: tool~^bash$
when: !flow:pack/ghost
do: inject
---
Ghost is inactive/shadow.
`,
        );

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t2-r1-01" });
        await omp.prompt("ghost");
        const call = await omp.toolCall("bash", { command: "echo hi" });
        assertDefined(call.result);
        assert(!("block" in call.result), "Shadow flow must not trigger active when: flow: block");
        assert("additionalContext" in call.result);
        assertContains(call.result.additionalContext, "Ghost is inactive/shadow.");

        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-t2-r1-01" });
        await cc.sessionStart();
        await cc.prompt("ghost");
        const ccCall = await cc.preToolUse("Bash", { command: "echo hi" });
        assert(!ccIsBlocked(ccCall.output), "CC shadow flow must not trigger when: flow: block");
        assertContains(ccAdditionalContext(ccCall.output) ?? "", "Ghost is inactive/shadow.");
      });
    },
  },

  {
    id: "T2-R1-02",
    tier: 2,
    feature: "R1",
    title: "Paused flow invisibility: OMP /reflex pause and CC pause / REFLEX_PAUSED=1 suppress when: flow:",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "p",
          "active-flow.md",
          `---
flow: 1
start: prompt text~\\bpausecheck\\b
---
## facts
done_flag: yes

## work
when: done_flag=?
act: tool~^bash$,command~^pnpm test
ok: => done_flag=yes
Active step.

## done
when: done_flag=yes
terminal: done
Done.
`,
        );
        sb.writePackFile(
          "p",
          "gate.md",
          `---
on: tool
match: tool~^edit$
when: flow:pack/active-flow
do: block
---
Blocked during active-flow.
`,
        );

        // OMP /reflex pause
        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t2-r1-02" });
        await omp.prompt("pausecheck");
        const active = (await omp.toolCall("edit", { path: "a.ts", content: "1" })).result;
        assert(active && "block" in active && active.block);
        assertContains(active.reason, "Blocked during active-flow.");
        await omp.command("pause");
        const whilePaused = await omp.toolCall("edit", { path: "a.ts", content: "1" });
        assertEqual(whilePaused.result, undefined, "OMP paused session must not deliver when: flow: block");

        // CC pause & REFLEX_PAUSED=1
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-t2-r1-02" });
        await cc.sessionStart();
        await cc.prompt("pausecheck");
        const edit = { file_path: "a.ts", new_string: "1" };
        assertContains(ccBlockReason((await cc.preToolUse("Edit", edit)).output) ?? "", "Blocked during active-flow.");
        assertEqual(cc.execCli(["pause"]).status, 0);
        const ccPaused = cc.hookCli("PreToolUse", {
          tool_name: "Edit",
          tool_input: { file_path: "a.ts", new_string: "1" },
          tool_use_id: "c1",
        });
        assert(!ccIsBlocked(ccPaused.json), "CC pause must suppress when: flow: block");

        assertEqual(cc.execCli(["resume"]).status, 0);
        assertContains(ccBlockReason((await cc.preToolUse("Edit", edit)).output) ?? "", "Blocked during active-flow.");
        const ccEnvPaused = cc.hookCli(
          "PreToolUse",
          { tool_name: "Edit", tool_input: { file_path: "a.ts", new_string: "1" }, tool_use_id: "c2" },
          { REFLEX_PAUSED: "1" },
        );
        assert(!ccIsBlocked(ccEnvPaused.json), "REFLEX_PAUSED=1 must suppress when: flow: block");
      });
    },
  },

  {
    id: "T2-R1-03",
    tier: 2,
    feature: "R1",
    title: "when: flow: is rejected on Flow files at load",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const badFlow = sb.writePackFile(
          "bad",
          "bad-when-flow.md",
          `---
flow: 1
start: prompt text~hi
when: flow:pack/other
---
## facts
ok: yes

## work
when: ok=?
act: tool~^bash$
ok: => ok=yes
Work.

## done
when: ok=yes
terminal: done
Done.
`,
        );

        const res = runFlowCheck(["--scope", "pack", badFlow]);
        assertEqual(res.status, 1, "flow-check must reject when: flow: on a Flow file");
        assertContains(res.stdout + res.stderr, "when: flow does not apply to flows");
      });
    },
  },

  {
    id: "T2-R1-04",
    tier: 2,
    feature: "R1",
    title: "Director stack root+child visibility vs popped child invisibility",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "dir",
          "child.md",
          `---
flow: 1
start: parent
---
## facts
done_c: yes

## cstep
when: done_c=?
act: tool~^bash$,command~^echo child
ok: => done_c=yes
Child step.

## done
when: done_c=yes
terminal: done
Child done.
`,
        );
        sb.writePackFile(
          "dir",
          "root.md",
          `---
flow: 1
start: prompt text~\\bstack\\b
---
## facts
done_r: yes

## push_child
when: child=?
run: pack/child
Push child.

## after_child
when: child=done, done_r=?
act: tool~^bash$,command~^echo root
ok: => done_r=yes
Root finish.

## done
when: done_r=yes
terminal: done
All done.
`,
        );
        sb.writePackFile(
          "dir",
          "watch-root.md",
          `---
on: tool
match: tool~^bash$
when: flow:pack/root#push_child
do: inject
---
ROOT_VISIBLE
`,
        );
        sb.writePackFile(
          "dir",
          "watch-child.md",
          `---
on: tool
match: tool~^bash$
when: flow:pack/child#cstep
do: inject
---
CHILD_VISIBLE
`,
        );

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t2-r1-04" });
        await omp.prompt("stack");

        // While child is on stack, BOTH root#push_child and child#cstep are visible
        const c1 = await omp.toolCall("bash", { command: "echo child" });
        assertDefined(c1.result);
        assert("additionalContext" in c1.result);
        assertContains(c1.result.additionalContext, "ROOT_VISIBLE");
        assertContains(c1.result.additionalContext, "CHILD_VISIBLE");

        // Pop child -> child#cstep is no longer active, root is at #after_child
        await omp.toolResult("bash", { command: "echo child" }, "ok", { toolCallId: c1.callId });
        await omp.turnStart();

        const c2 = await omp.toolCall("bash", { command: "echo root" });
        assert(sb.readLogsOfKind("flow").some((flow) => flow.flow === "pack/root" && flow.step === "after_child"),
          "Root must advance to after_child after a successful child return");
        const context = c2.result && "additionalContext" in c2.result ? c2.result.additionalContext : "";
        assertNotContains(context, "CHILD_VISIBLE");
        assertNotContains(context, "ROOT_VISIBLE");
      });
    },
  },

  {
    id: "T2-R1-05",
    tier: 2,
    feature: "R1",
    title: "CRLF frontmatter on when: flow: rules and flows behaves identically to LF",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "crlf",
          "ship-crlf.md",
          `---
flow: 1
start: prompt text~\\bcrlfship\\b
---
## facts
ok: yes

## verify
when: ok=?
act: tool~^bash$,command~^pnpm test
ok: => ok=yes
Verify.

## done
when: ok=yes
terminal: done
Done.
`,
          { crlf: true },
        );
        sb.writePackFile(
          "crlf",
          "rule-crlf.md",
          `---
on: tool
match: tool~^edit$
when: flow:pack/ship-crlf#verify
do: block
---
Blocked by CRLF when: flow: rule.
`,
          { crlf: true },
        );

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t2-r1-05" });
        await omp.prompt("crlfship");
        const res = await omp.toolCall("edit", { path: "a.ts", content: "1" });
        assertDefined(res.result);
        assert("block" in res.result && res.result.block === true);
        assertContains(res.result.reason, "Blocked by CRLF when: flow: rule.");

        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-t2-r1-05" });
        await cc.sessionStart();
        await cc.prompt("crlfship");
        const ccRes = await cc.preToolUse("Edit", { file_path: "a.ts", new_string: "1" });
        assert(ccIsBlocked(ccRes.output));
        assertContains(ccBlockReason(ccRes.output) ?? "", "Blocked by CRLF when: flow: rule.");
      });
    },
  },

  // =========================================================================
  // R2 Boundaries (5 cases)
  // =========================================================================
  {
    id: "T2-R2-01",
    tier: 2,
    feature: "R2",
    title: "Quantifier {1,2} preserved in single-condition Flow act: and §2 comma-AND collapse boundary",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        // Part (a): single-condition {1,2} preserves quantifier (SPEC §2 & §13.2)
        const quantFile = sb.writePackFile(
          "quant",
          "quant-single.md",
          `---
flow: 1
start: prompt text~\\bquant\\b
---
## facts
ok: yes

## step1
when: ok=?
act: command~^a{1,2}$
ok: => ok=yes
Run \`a\` or \`aa\`.

## done
when: ok=yes
terminal: done
Done.
`,
        );

        // Part (b): docs/SPEC.md §2 line 122 (splitTopLevelCommas, conformance/parse.jsonl:422)
        // preserves {1,2} quantifiers inside multi-field comma-AND FlowMatcher.
        const quantAndFile = sb.writePackFile(
          "quant",
          "quant-and.md",
          `---
flow: 1
start: prompt text~\\bquantand\\b
---
## facts
ok: yes

## step1
when: ok=?
act: tool~^bash$,command~^a{1,2}$
ok: => ok=yes
Comma-AND with quantifier.

## done
when: ok=yes
terminal: done
Done.
`,
        );

        // Part (c): docs/SPEC.md §2 line 122 actual collapse boundary: an unescaped top-level comma
        // whose segment lacks field~ (here `b$`) silently collapses back to one tool~ regex.
        const collapseFile = sb.writePackFile(
          "quant",
          "quant-collapse.md",
          `---
flow: 1
start: prompt text~\\bcollapse\\b
---
## facts
ok: yes

## step1
when: ok=?
act: tool~^bash$,command~^a,b$
ok: => ok=yes
Collapsed matcher.

## done
when: ok=yes
terminal: done
Done.
`,
        );

        const checkQuant = runFlowCheck(["--scope", "pack", quantFile]);
        assertEqual(checkQuant.status, 0, `flow-check must preserve {1,2} in single-condition act:\n${checkQuant.stdout}\n${checkQuant.stderr}`);
        const checkQuantAnd = runFlowCheck(["--scope", "pack", quantAndFile]);
        assertEqual(checkQuantAnd.status, 0, `flow-check must accept {1,2} in comma-AND act:\n${checkQuantAnd.stdout}\n${checkQuantAnd.stderr}`);
        const checkCollapse = runFlowCheck(["--scope", "pack", collapseFile]);
        assertEqual(checkCollapse.status, 0, `flow-check on collapsed regex:\n${checkCollapse.stdout}\n${checkCollapse.stderr}`);

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t2-r2-01a" });
        await omp.prompt("quant");
        const bad = await omp.toolCall("bash", { command: "aaa" });
        await omp.toolResult("bash", { command: "aaa" }, "ok", { toolCallId: bad.callId });
        await omp.turnStart();
        const stopBeforeMatch = await omp.stop("Done");
        assertDefined(stopBeforeMatch, "aaa must not match ^a{1,2}$ and must not advance step1");
        assert("decision" in stopBeforeMatch && stopBeforeMatch.decision === "block");
        assertContains(stopBeforeMatch.reason, 'step "step1"');

        const good1 = await omp.toolCall("bash", { command: "a" });
        if (good1.result && "block" in good1.result) {
          throw new Error(`Expected a to match ^a{1,2}$, got block: ${good1.result.reason}`);
        }
        await omp.toolResult("bash", { command: "a" }, "ok", { toolCallId: good1.callId });
        await omp.turnStart();
        assertEqual(await omp.stop("Done"), undefined, "a must match ^a{1,2}$ and advance to done");

        // Also check "aa" matches in a fresh session
        const omp2 = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t2-r2-01b" });
        await omp2.prompt("quant");
        const good2 = await omp2.toolCall("bash", { command: "aa" });
        await omp2.toolResult("bash", { command: "aa" }, "ok", { toolCallId: good2.callId });
        await omp2.turnStart();
        assertEqual(await omp2.stop("Done"), undefined, "aa must match ^a{1,2}$ and advance to done");

        // Part (b): tool~^bash$,command~^a{1,2}$ preserves {1,2} as 2-field comma-AND (SPEC §2 line 122)
        const ompAndGood = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t2-r2-01b2" });
        await ompAndGood.prompt("quantand");
        const andGood = await ompAndGood.toolCall("bash", { command: "aa" });
        await ompAndGood.toolResult("bash", { command: "aa" }, "ok", { toolCallId: andGood.callId });
        await ompAndGood.turnStart();
        assertEqual(await ompAndGood.stop("Done"), undefined, "bash + aa must match tool~^bash$,command~^a{1,2}$");

        const ompAndBad = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t2-r2-01b3" });
        await ompAndBad.prompt("quantand");
        const andWrongCmd = await ompAndBad.toolCall("bash", { command: "aaa" });
        await ompAndBad.toolResult("bash", { command: "aaa" }, "ok", { toolCallId: andWrongCmd.callId });
        const andWrongTool = await ompAndBad.toolCall("edit", { path: "a.ts", content: "aa" });
        await ompAndBad.toolResult("edit", { path: "a.ts", content: "aa" }, "ok", { toolCallId: andWrongTool.callId });
        await ompAndBad.turnStart();
        const andBadStop = await ompAndBad.stop("Done");
        assertDefined(andBadStop, "bash+aaa and edit+aa must not satisfy tool~^bash$,command~^a{1,2}$");
        assert("decision" in andBadStop && andBadStop.decision === "block");
        assertContains(andBadStop.reason, 'step "step1"');

        // Part (c): collapsed `tool~^bash$,command~^a,b$` becomes single tool~ regex so normal `bash` does NOT match (SPEC §2 line 122)
        const ompCol = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t2-r2-01c" });
        await ompCol.prompt("collapse");
        const colCall = await ompCol.toolCall("bash", { command: "a" });
        await ompCol.toolResult("bash", { command: "a" }, "ok", { toolCallId: colCall.callId });
        await ompCol.turnStart();
        const colStop = await ompCol.stop("Done");
        assertDefined(colStop, "SPEC §2 collapse: tool~^bash$,command~^a,b$ must collapse to one tool~ regex and not match tool=bash");
        assert("decision" in colStop && colStop.decision === "block");
        assertContains(colStop.reason, 'step "step1"');
      });
    },
  },

  {
    id: "T2-R2-02",
    tier: 2,
    feature: "R2",
    title: "Invalid or unknown field rejected at load in Flow start: and act:",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const badAct = sb.writePackFile(
          "badf",
          "bad-act-field.md",
          `---
flow: 1
start: prompt text~hi
---
## facts
ok: yes
## s1
when: ok=?
act: tool~^bash$,bogus~foo
ok: => ok=yes
Step.
## done
when: ok=yes
terminal: done
Done.
`,
        );
        const badStart = sb.writePackFile(
          "badf",
          "bad-start-field.md",
          `---
flow: 1
start: prompt text~hi,command~ls
---
## facts
ok: yes
## s1
when: ok=?
act: tool~^bash$
ok: => ok=yes
Step.
## done
when: ok=yes
terminal: done
Done.
`,
        );

        assertEqual(runFlowCheck(["--scope", "pack", badAct]).status, 1, "Unknown field bogus~ in act: must fail load");
        assertEqual(runFlowCheck(["--scope", "pack", badStart]).status, 1, "Invalid field command~ in start: prompt must fail load");
      });
    },
  },

  {
    id: "T2-R2-03",
    tier: 2,
    feature: "R2",
    title: "Repeated field in comma-AND rejected at load in Flow start: and act:",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const dupAct = sb.writePackFile(
          "dup",
          "dup-act.md",
          `---
flow: 1
start: prompt text~hi
---
## facts
ok: yes
## s1
when: ok=?
act: tool~^bash$,tool~^sh$
ok: => ok=yes
Step.
## done
when: ok=yes
terminal: done
Done.
`,
        );
        const dupStart = sb.writePackFile(
          "dup",
          "dup-start.md",
          `---
flow: 1
start: tool command~a,command~b
---
## facts
ok: yes
## s1
when: ok=?
act: tool~^bash$
ok: => ok=yes
Step.
## done
when: ok=yes
terminal: done
Done.
`,
        );

        assertEqual(runFlowCheck(["--scope", "pack", dupAct]).status, 1, "Repeated field in act: must fail load");
        assertEqual(runFlowCheck(["--scope", "pack", dupStart]).status, 1, "Repeated field in start: must fail load");
      });
    },
  },

  {
    id: "T2-R2-04",
    tier: 2,
    feature: "R2",
    title: "Absent signal field never matches comma-AND in Flow start: or act:",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const startFlow = sb.writePackFile(
          "abs",
          "absent-start.md",
          `---
flow: 1
start: tool tool~^bash$,path~^src/
---
## facts
ok: yes
## s1
when: ok=?
act: tool~^edit$,path~^src/
ok: => ok=yes
Step.
## done
when: ok=yes
terminal: done
Done.
`,
        );
        const actFlow = sb.writePackFile(
          "abs",
          "absent-act.md",
          `---
flow: 1
start: prompt text~\\babsact\\b
---
## facts
ok: yes
## s1
when: ok=?
act: tool~^(?:bash|edit)$,path~^src/
ok: => ok=yes
Step requiring path under src/.
## done
when: ok=yes
terminal: done
Done.
`,
        );

        const check1 = runFlowCheck(["--scope", "pack", startFlow]);
        assertEqual(check1.status, 0, `flow-check must accept absent-start: ${check1.stdout}\n${check1.stderr}`);
        const check2 = runFlowCheck(["--scope", "pack", actFlow]);
        assertEqual(check2.status, 0, `flow-check must accept absent-act: ${check2.stdout}\n${check2.stderr}`);

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t2-r2-04" });
        // bash call has no `path` field -> must NOT start absent-start
        await omp.toolCall("bash", { command: "echo src/foo.ts" });
        assertEqual(omp.flowSnapshots().length, 0, "Absent path field must not match start: tool~^bash$,path~^src/");

        // Start absent-act via prompt -> bash without `path` must NOT match act: tool~^(?:bash|edit)$,path~^src/
        await omp.prompt("absact");
        const noPathBash = await omp.toolCall("bash", { command: "echo src/foo.ts" });
        await omp.toolResult("bash", { command: "echo src/foo.ts" }, "ok", { toolCallId: noPathBash.callId });
        await omp.turnStart();
        const stillAtS1 = await omp.stop("Done");
        assertDefined(stillAtS1, "Absent path field on bash must not advance act: tool~^(?:bash|edit)$,path~^src/");
        assert("decision" in stillAtS1 && stillAtS1.decision === "block");
        assertContains(stillAtS1.reason, 'step "s1"');

        // edit WITH path~^src/ DOES match act: and reaches done
        const withPathEdit = await omp.toolCall("edit", { path: "src/foo.ts", content: "1" });
        await omp.toolResult("edit", { path: "src/foo.ts", content: "1" }, "ok", { toolCallId: withPathEdit.callId });
        await omp.turnStart();
        assertEqual(await omp.stop("Done"), undefined, "edit with path under src/ must advance act: to done");
      });
    },
  },

  {
    id: "T2-R2-05",
    tier: 2,
    feature: "R2",
    title: "force: with multi-field act: falls back safely to text guidance without crash",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const flowFile = sb.writePackFile(
          "frc",
          "force-multi.md",
          `---
flow: 1
start: prompt text~\\bforcemulti\\b
---
## facts
ok: yes

## run_it
when: ok=?
act: tool~^bash$,command~^pnpm test\\b
force: bash
ok: => ok=yes
Run \`pnpm test\`.

## done
when: ok=yes
terminal: done
Done.
`,
        );

        const check = runFlowCheck(["--scope", "pack", flowFile]);
        assertEqual(check.status, 0, `flow-check must accept force: with multi-field act: ${check.stdout}\n${check.stderr}`);

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t2-r2-05" });
        const promptOut = await omp.prompt("forcemulti");
        assertDefined(promptOut);
        assert("message" in promptOut);
        assertContains(promptOut.message.content, "Run `pnpm test`.");

        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-t2-r2-05" });
        await cc.sessionStart();
        const ccOut = await cc.prompt("forcemulti");
        assertContains(ccAdditionalContext(ccOut) ?? "", "Run `pnpm test`.");
      });
    },
  },

  // =========================================================================
  // R3 Boundaries (5 cases)
  // =========================================================================
  {
    id: "T2-R3-01",
    tier: 2,
    feature: "R3",
    title: "FLOW_DEPTH_CAP = 2 violation rejected with E1 by flow:check",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const dir = join(sb.home, "packs", "deep");
        sb.writePackFile(
          "deep",
          "grandchild.md",
          `---
flow: 1
start: parent
---
## facts
g: yes
## do_g
when: g=?
act: tool~^bash$,command~^echo g
ok: => g=yes
Grandchild.
## done
when: g=yes
terminal: done
Done.
`,
        );
        sb.writePackFile(
          "deep",
          "child.md",
          `---
flow: 1
start: parent
---
## facts
## call_g
when: grandchild=?
run: pack/grandchild
Call grandchild.
## done
when: grandchild=done
terminal: done
Done.
`,
        );
        sb.writePackFile(
          "deep",
          "root.md",
          `---
flow: 1
start: prompt text~deep
---
## facts
## call_c
when: child=?
run: pack/child
Call child.
## done
when: child=done
terminal: done
Done.
`,
        );

        const res = runFlowCheck(["--scope", "pack", dir]);
        assertEqual(res.status, 1, "Depth > 2 must fail flow-check");
        assertContains(res.stdout + res.stderr, "E1");
        assertContains(res.stdout + res.stderr, "depth");
      });
    },
  },

  {
    id: "T2-R3-02",
    tier: 2,
    feature: "R3",
    title: "Missing owner: on stack wait/user terminal rejected with E1 by flow:check",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const dir = join(sb.home, "packs", "noowner");
        sb.writePackFile(
          "noowner",
          "child-noowner.md",
          `---
flow: 1
start: parent
---
## facts
w: yes
## wait_step
when: w=?
terminal: wait
Missing owner on wait terminal.
`,
        );

        const res = runFlowCheck(["--scope", "pack", dir]);
        assertEqual(res.status, 1, "Missing owner: on stack wait terminal must fail flow-check");
        assertContains(res.stdout + res.stderr, "E1");
        assertContains(res.stdout + res.stderr, "owner:");
      });
    },
  },

  {
    id: "T2-R3-03",
    tier: 2,
    feature: "R3",
    title: "Duplicate flow stem across packs/ rejected with E1 by flow:check",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const p1 = join(sb.home, "packs", "pack-a");
        const p2 = join(sb.home, "packs", "pack-b");
        const body = `---
flow: 1
start: prompt text~dupstem
---
## facts
ok: yes
## s1
when: ok=?
act: tool~^bash$
ok: => ok=yes
Step.
## done
when: ok=yes
terminal: done
Done.
`;
        sb.writePackFile("pack-a", "same-stem.md", body);
        sb.writePackFile("pack-b", "same-stem.md", body);

        const res = runFlowCheck(["--scope", "pack", p1, p2]);
        assertEqual(res.status, 1, "Duplicate pack/<stem> across packs must fail flow-check");
        assertContains(res.stdout + res.stderr, "E1");
        assertContains(res.stdout + res.stderr, "duplicate");
      });
    },
  },

  {
    id: "T2-R3-04",
    tier: 2,
    feature: "R3",
    title: "ttl: Nt exact boundary (valid for N tool calls, expired to ? on N+1) in OMP & CC",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "ttl",
          "checkpoint-3t.md",
          `---
flow: 1
start: prompt text~\\bttlcheck\\b
ttl: 3t
---
## facts
verified: yes

## verify
when: verified=?
act: tool~^bash$,command~^pnpm test
ok: => verified=yes
Run \`pnpm test\`.

## ready
when: verified=yes
terminal: wait
owner: agent
Checkpoint valid.
`,
        );
        sb.writePackFile(
          "ttl",
          "gate-on-verify.md",
          `---
on: tool
match: tool~^bash$,command~^git push
when: flow:pack/checkpoint-3t#verify
do: block
---
Checkpoint expired or unverified; run pnpm test.
`,
        );

        // OMP: start -> run pnpm test (call 1) -> make 2 more calls (call 2, 3 valid) -> call 4 triggers expiry back to #verify
        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t2-r3-04" });
        await omp.prompt("ttlcheck");
        const t1 = await omp.toolCall("bash", { command: "pnpm test" });
        await omp.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: t1.callId });
        await omp.turnStart();

        // Call 2 & 3 (delta 1, 2): git push allowed because verified=yes still valid
        const push2 = await omp.toolCall("bash", { command: "git push origin a" });
        assert(!push2.result || !("block" in push2.result), "Tool call +1 after verify must remain valid within ttl: 3t");
        const push3 = await omp.toolCall("bash", { command: "git push origin b" });
        assert(!push3.result || !("block" in push3.result), "Tool call +2 after verify must remain valid within ttl: 3t");

        // Call 4 (delta 3 -> ttl: 3t expires!): verified resets to ? -> #verify is current -> gate-on-verify blocks git push!
        const push4 = await omp.toolCall("bash", { command: "git push origin c" });
        assertDefined(push4.result);
        assert("block" in push4.result && push4.result.block === true, "Tool call +3 must expire ttl: 3t back to ? and block");

        // CC verification
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-t2-r3-04" });
        await cc.sessionStart();
        await cc.prompt("ttlcheck");
        const ccT1 = await cc.preToolUse("Bash", { command: "pnpm test" });
        await cc.postToolUse("Bash", { command: "pnpm test" }, { stdout: "ok", stderr: "" }, { toolUseId: ccT1.callId });
        await cc.postToolBatch();
        assert(!ccIsBlocked((await cc.preToolUse("Bash", { command: "git push a" })).output));
        assert(!ccIsBlocked((await cc.preToolUse("Bash", { command: "git push b" })).output));
        assert(ccIsBlocked((await cc.preToolUse("Bash", { command: "git push c" })).output), "CC ttl: 3t must expire on 3rd tool call after verify");
      });
    },
  },

  {
    id: "T2-R3-05",
    tier: 2,
    feature: "R3",
    title: "run: child invoked twice or with non-? guard rejected by flow:check",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const dir = join(sb.home, "packs", "badrun");
        sb.writePackFile(
          "badrun",
          "child.md",
          `---
flow: 1
start: parent
---
## facts
x: yes
## s
when: x=?
act: tool~^bash$
ok: => x=yes
Run.
## done
when: x=yes
terminal: done
Done.
`,
        );
        sb.writePackFile(
          "badrun",
          "parent-twice.md",
          `---
flow: 1
start: prompt text~twice
---
## facts
## r1
when: child=?
run: pack/child
First.
## r2
when: child=done
run: pack/child
Second invocation of same child.
## done
when: child=done
terminal: done
Done.
`,
        );

        const res = runFlowCheck(["--scope", "pack", dir]);
        assertEqual(res.status, 1, "run: child invoked twice / non-? guard must fail flow-check");
      });
    },
  },

  // =========================================================================
  // R4 Boundaries (5 cases)
  // =========================================================================
  {
    id: "T2-R4-01",
    tier: 2,
    feature: "R4",
    title: "Invalid/empty skill refused cleanly by compile-skill --deterministic with no .md outputs",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const emptySkill = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "invalid-empty.md");
        const res = runCompileSkill([emptySkill, "--deterministic", "--out", sb.out]);
        assert(res.status !== 0, "Empty skill must exit non-zero");
        assertContains(`${res.stdout}\n${res.stderr}`, "skill body is empty");
        assertNotContains(res.stderr, "TypeError", "Deterministic compiler must not crash with TypeError");
        assertNotContains(res.stderr, "claude exited", "Deterministic compiler must not invoke claude CLI");
        const emittedMd = readdirSync(sb.out).filter((f) => f.endsWith(".md"));
        assertEqual(emittedMd.length, 0, "Refused skill must not emit any .md files");
      });
    },
  },

  {
    id: "T2-R4-02",
    tier: 2,
    feature: "R4",
    title: "Oversized/unbounded skill handled cleanly without crash or unbounded rule emission",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const hugeLines = [
          "---",
          "name: huge-skill",
          "description: Oversized skill stress test.",
          "---",
          "# Huge Skill",
          ...Array.from({ length: 2200 }, (_, i) => `${i + 1}. Run \`echo step-${i + 1}\` and inspect output.`),
        ].join("\n");
        const hugePath = sb.writeFile("huge-skill.md", hugeLines);

        const res = runCompileSkill([hugePath, "--deterministic", "--out", sb.out]);
        assertNotContains(res.stderr, "TypeError", "Deterministic compiler must not crash with TypeError");
        assertNotContains(res.stderr, "claude exited", "Deterministic compiler must not invoke claude CLI");
        const emittedMd = readdirSync(sb.out).filter((f) => f.endsWith(".md") && f !== "SKILL.md");
        if (res.status !== 0) {
          assertEqual(emittedMd.length, 0, "Rejected oversized skill must not emit .md pack files");
        } else {
          assert(emittedMd.length >= 1, "Zero-exit oversized compile must emit valid bounded pack");
          // docs/SPEC.md §15.3: `echo` is excluded from KNOWN_CLIS, yielding a 0-step rule-only pack (`on: prompt` inject) with no flow file.
          const hasFlow = emittedMd.some((f) => /^flow:/m.test(readFileSync(join(sb.out, f), "utf8")));
          if (!hasFlow) assertEqual(emittedMd.length, 1, "Rule-only output must be the single prompt fallback");
          if (hasFlow) {
            const check = runFlowCheck(["--scope", "pack", sb.out]);
            assertEqual(check.status, 0, `Bounded oversized compile must pass flow:check:\n${check.stdout}\n${check.stderr}`);
            for (const f of emittedMd) {
              const text = readFileSync(join(sb.out, f), "utf8");
              if (/^flow:/m.test(text)) {
                const stepHeaders = text.match(/^##\s+(?!facts\b|never\b)\S+/gm) ?? [];
                assert(stepHeaders.length <= 32, `${f} exceeded 32-step cap (${stepHeaders.length})`);
              }
            }
          }
        }

        // Also test a 2200-step skill using a KNOWN_CLIS command (`bun run`) to directly exercise flow:check and the <= 32 step-header cap.
        const hugeKnownLines = [
          "---",
          "name: huge-known-skill",
          "description: Oversized KNOWN_CLIS skill stress test.",
          "---",
          "# Huge Known Skill",
          ...Array.from({ length: 2200 }, (_, i) => `${i + 1}. Run \`bun run step-${i + 1}\` and inspect output.`),
        ].join("\n");
        const hugeKnownPath = sb.writeFile("huge-known-skill.md", hugeKnownLines);
        const outKnown = join(sb.root, "out-known");
        const resKnown = runCompileSkill([hugeKnownPath, "--deterministic", "--out", outKnown]);
        assertNotContains(resKnown.stderr, "TypeError", "Deterministic compiler must not crash with TypeError on KNOWN_CLIS");
        assertNotContains(resKnown.stderr, "claude exited", "Deterministic compiler must not invoke claude CLI on KNOWN_CLIS");
        assertEqual(resKnown.status, 0, `2200-step KNOWN_CLIS compile must succeed:\n${resKnown.stdout}\n${resKnown.stderr}`);
        const knownMd = readdirSync(outKnown).filter((f) => f.endsWith(".md") && f !== "SKILL.md");
        const knownFlows = knownMd.filter((f) => /^flow:/m.test(readFileSync(join(outKnown, f), "utf8")));
        assert(knownFlows.length >= 1, "2200-step KNOWN_CLIS skill must emit bounded flow file");
        const checkKnown = runFlowCheck(["--scope", "pack", outKnown]);
        assertEqual(checkKnown.status, 0, `Bounded KNOWN_CLIS compile must pass flow:check:\n${checkKnown.stdout}\n${checkKnown.stderr}`);
        for (const f of knownFlows) {
          const text = readFileSync(join(outKnown, f), "utf8");
          const stepHeaders = text.match(/^##\s+(?!facts\b|never\b)\S+/gm) ?? [];
          assert(stepHeaders.length <= 32, `${f} exceeded 32-step cap (${stepHeaders.length})`);
        }
      });
    },
  },

  {
    id: "T2-R4-03",
    tier: 2,
    feature: "R4",
    title: "Secret-bearing / private machine-path skill rejected or scrubbed cleanly",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const secretSkill = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "secret-bearing.md");
        const res = runCompileSkill([secretSkill, "--deterministic", "--out", sb.out]);
        assertNotContains(res.stderr, "TypeError", "Deterministic compiler must not crash with TypeError");
        assertNotContains(res.stderr, "claude exited", "Deterministic compiler must not invoke claude CLI");

        // Either compiler refuses it (non-zero) OR if any files exist, NO secret or machine path may appear in them!
        const mdFiles = existsSync(sb.out) ? readdirSync(sb.out).filter((f) => f.endsWith(".md")) : [];
        if (res.status === 0) {
          assert(mdFiles.length > 0);
        }
        for (const f of mdFiles) {
          const content = readFileSync(join(sb.out, f), "utf8");
          assertNotContains(content, "sk-proj-", `${f} must not leak OpenAI key`);
          assertNotContains(content, "ghp_", `${f} must not leak GitHub token`);
          assertNotContains(content, "/Users/alice/", `${f} must not leak private machine path`);
        }
        assert(
          res.status !== 0 || mdFiles.every((f) => !readFileSync(join(sb.out, f), "utf8").includes("/Users/alice/")),
          "Secret-bearing skill must be rejected or fully scrubbed",
        );
      });
    },
  },

  {
    id: "T2-R4-04",
    tier: 2,
    feature: "R4",
    title: "Shadow false-block safety check produces 0 false blocks on valid traces",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const skillPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "tdd-guard.md");
        const compileRes = runCompileSkill([skillPath, "--deterministic", "--out", sb.out]);
        assertEqual(compileRes.status, 0, `compile-skill --deterministic failed: ${compileRes.stdout}`);

        const flowName = readdirSync(sb.out).find((f) => f.endsWith(".md") && /^flow:/m.test(readFileSync(join(sb.out, f), "utf8")));
        assertDefined(flowName, "Expected compiled flow file");
        const tracesDir = join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "cc");
        const replay = runFlowReplay(join(sb.out, flowName), tracesDir, join(tracesDir, "prompt.md"), ["--reps", "1-1", "--json"]);
        assertEqual(replay.status, 0, `flow-replay failed: ${replay.stderr}`);
        const rows = JSON.parse(replay.stdout) as { id: string; divergences: unknown[] }[];
        assertEqual(rows[0]?.divergences.length, 0, "Compiled shadow flow must produce 0 false blocks on valid trace");
      });
    },
  },

  {
    id: "T2-R4-05",
    tier: 2,
    feature: "R4",
    title: "CRLF SKILL.md compiles with raw-byte SHA-256 provenance on last non-blank line outside fences",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const skillPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "crlf-deploy.md");
        const rawBytes = readFileSync(skillPath);
        assertContains(rawBytes.toString("utf8"), "\r\n", "Fixture crlf-deploy.md must contain CRLF");
        const rawSha = createHash("sha256").update(rawBytes).digest("hex");

        const res = runCompileSkill([skillPath, "--deterministic", "--out", sb.out]);
        assertEqual(res.status, 0, `compile-skill --deterministic on CRLF skill failed:\n${res.stdout}\n${res.stderr}`);

        const mdFiles = readdirSync(sb.out).filter((f) => f.endsWith(".md") && f !== "SKILL.md");
        assert(mdFiles.length >= 1, "Expected compiled pack files from CRLF skill");
        for (const f of mdFiles) {
          const text = readFileSync(join(sb.out, f), "utf8");
          const prov = compiledProvenance(text);
          assertDefined(prov, `${f} must have valid compiled provenance outside fences on last non-blank line`);
          assertEqual(prov.sha256, rawSha, `${f} must preserve raw CRLF SHA-256`);
        }
      });
    },
  },

  // =========================================================================
  // R5 Boundaries (5 cases)
  // =========================================================================
  {
    id: "T2-R5-01",
    tier: 2,
    feature: "R5",
    title: "CC <session>:<agent_id> journal isolation prevents cross-leakage between main and sibling agents",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "iso",
          "sub-iso.md",
          `---
flow: 1
start: tool tool~^write$,path~^src/
when: sub
---
## facts
tested: yes
## verify
when: tested=?
act: tool~^bash$,command~^pnpm test
ok: => tested=yes
Verify sub.
## done
when: tested=yes
terminal: done
Done.
`,
        );
        sb.writePackFile(
          "iso",
          "block-edit-during-verify.md",
          `---
on: tool
match: tool~^edit$
when: flow:pack/sub-iso#verify
do: block
---
Subagent verify step active: run pnpm test before editing again.
`,
        );

        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-iso" });
        await cc.sessionStart();
        await cc.sessionStart({ agentId: "ag1" });
        await cc.sessionStart({ agentId: "ag2" });

        // ag1 triggers flow via Write -> enters #verify
        const w1 = await cc.preToolUse("Write", { file_path: "src/a.ts", content: "1" }, { agentId: "ag1" });
        assert(!ccIsBlocked(w1.output));
        await cc.postToolUse("Write", { file_path: "src/a.ts" }, { filePath: "src/a.ts" }, { toolUseId: w1.callId, agentId: "ag1" });
        await cc.postToolBatch({ agentId: "ag1" });

        // ag1 is now blocked from editing src/b.ts until pnpm test
        const ag1Blocked = await cc.preToolUse("Edit", { file_path: "src/b.ts", new_string: "2" }, { agentId: "ag1" });
        assert(ccIsBlocked(ag1Blocked.output), "ag1 must be in #verify");

        // ag2 has NOT started the flow -> Edit is allowed
        const ag2Allowed = await cc.preToolUse("Edit", { file_path: "src/c.ts", new_string: "3" }, { agentId: "ag2" });
        assert(!ccIsBlocked(ag2Allowed.output), "ag2 must remain isolated from ag1 flow state");

        // Main session never saw subagent flow
        const mainEdit = await cc.preToolUse("Edit", { file_path: "src/main.ts", new_string: "4" });
        assert(!ccIsBlocked(mainEdit.output), "Main session must remain isolated from subagent flow");
      });
    },
  },

  {
    id: "T2-R5-02",
    tier: 2,
    feature: "R5",
    title: "OMP subagent cannot push start: parent into parent or mutate parent FlowRuntime",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "parent-iso",
          "child.md",
          `---
flow: 1
start: parent
---
## facts
done_c: yes
## c1
when: done_c=?
act: tool~^bash$,command~^pnpm test
ok: => done_c=yes
Child.
## done
when: done_c=yes
terminal: done
Done.
`,
        );
        const badSubCaller = sb.writePackFile(
          "bad-sub-run",
          "sub-caller.md",
          `---
flow: 1
start: tool tool~^bash$,command~^echo startsub
when: sub
---
## facts
## push_c
when: child=?
run: pack/child
Push child.
## done
when: child=done
terminal: done
Done.
`,
        );

        // SPEC §13.1: when: sub flows cannot use run:
        const badCheck = runFlowCheck(["--scope", "pack", join(sb.home, "packs", "parent-iso"), badSubCaller]);
        assertEqual(badCheck.status, 1, "flow-check must reject when: sub flow using run:");
        assertContains(badCheck.stdout + badCheck.stderr, "cannot use run:");

        // Valid when: sub flow runs in isolated subagent FlowRuntime without mutating parent
        sb.writePackFile(
          "sub-valid",
          "sub-only.md",
          `---
flow: 1
start: tool tool~^bash$,command~^echo startsub
when: sub
---
## facts
done_s: yes
## s1
when: done_s=?
act: tool~^bash$,command~^pnpm test
ok: => done_s=yes
Sub step.
## done
when: done_s=yes
terminal: done
Done.
`,
        );

        const parent = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-parent" });
        const parentBefore = JSON.stringify(parent.flowSnapshots());

        const sub = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-child",
          agent: { kind: "sub", id: "SubWorker", name: "task", depth: 1, parentId: "omp-parent" },
          branch: [{ type: "session_init", task: "Run child.\nreflex-bind: flow=pack/child" }],
        });
        await sub.toolCall("bash", { command: "echo startsub" });
        assert(
          sb.readLogsOfKind("flow").some((r) => r.agent === "SubWorker"),
          "Subagent flow must have started in SubWorker",
        );

        // Parent FlowRuntime must remain completely untouched
        assertEqual(JSON.stringify(parent.flowSnapshots()), parentBefore, "Subagent must never mutate parent FlowRuntime");
      });
    },
  },

  {
    id: "T2-R5-03",
    tier: 2,
    feature: "R5",
    title: "Invalid reflex-bind: directive fails closed across write & flow bindings in OMP subagent",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "bindguard",
          "block-outside.md",
          `---
on: tool
match: outside~(?:^|\\n)(?:edit|write)\\s
do: block
---
Blocked outside bound roots.
`,
        );
        sb.writePackFile(
          "bindguard",
          "valid-rail.md",
          `---
flow: 1
start: parent
---
## facts
ok: yes
## check
when: ok=?
act: tool~^bash$,command~^pnpm test
ok: => ok=yes
Rail.
## done
when: ok=yes
terminal: done
Done.
`,
        );

        const subValid = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-badbind-valid",
          agent: { kind: "sub", id: "ValidBind", name: "task", depth: 1, parentId: "Main" },
          branch: [{ type: "session_init", task: "Do work.\nreflex-bind: flow=pack/valid-rail" }],
        });
        assert(subValid.flowSnapshots().some((flow) => flow.key === "pack/valid-rail" && flow.run.active), "Valid-only binding must activate");

        // Invalid directive (missing scope on flow= + malformed key) fails closed to write: [] and flows: []
        const subInvalid = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-badbind-invalid",
          agent: { kind: "sub", id: "BadBind", name: "task", depth: 1, parentId: "Main" },
          branch: [
            {
              type: "session_init",
              task: `Do work.\nreflex-bind: write=${sb.repo}; flow=pack/valid-rail; flow=invalid-no-scope`,
            },
          ],
        });

        const res = await subInvalid.toolCall("edit", { path: "src/a.ts", content: "1" });
        assertDefined(res.result, "Invalid reflex-bind: directive must fail closed to write: []");
        assert("block" in res.result && res.result.block === true, "Invalid reflex-bind: must block writes via write: []");
        assertContains(res.result.reason, "Blocked outside bound roots.");
        assertEqual(subInvalid.flowSnapshots().length, 0, "Invalid reflex-bind: must fail closed with zero inherited flows");

        // Syntactically valid flow= pointing to nonexistent flow id handles cleanly without activating ghost flow
        const subMissing = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-badbind-missing",
          agent: { kind: "sub", id: "MissingBind", name: "task", depth: 1, parentId: "Main" },
          branch: [
            {
              type: "session_init",
              task: "Do work.\nreflex-bind: flow=pack/does-not-exist",
            },
          ],
        });
        await subMissing.toolCall("read", { path: "src/a.ts" });
        assertEqual(subMissing.flowSnapshots().length, 0, "Missing inherited flow id must not activate");
      });
    },
  },

  {
    id: "T2-R5-04",
    tier: 2,
    feature: "R5",
    title: "Subagent Stop (CC) and session_stop (OMP) never trigger main stop blocks or write stop rows",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "stopg",
          "main-stop.md",
          `---
on: stop
match: text~.
do: block
once: session
---
Main stop block.
`,
        );

        // First prove the rule genuinely blocks in a main session (non-tautological!)
        const ompMain = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-main-stop" });
        const mainStop = await ompMain.stop("Main finished");
        assertDefined(mainStop, "Main session must trigger main-stop.md");
        assert("decision" in mainStop && mainStop.decision === "block");
        assertContains(mainStop.reason, "Main stop block.");

        const stopRowsBeforeSub = sb.readLogsOfKind("stop").length;

        const ompSub = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-sub-stop",
          agent: { kind: "sub", id: "SubStop", name: "task", depth: 1, parentId: "Main" },
        });
        assertEqual(await ompSub.stop("Sub finished"), undefined, "OMP subagent session_stop must return undefined");

        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-sub-stop" });
        await cc.sessionStart({ agentId: "sub-stop-1" });
        assertEqual(await cc.stop("Sub finished", { agentId: "sub-stop-1" }), undefined, "CC subagent Stop must return undefined");

        assertEqual(sb.readLogsOfKind("stop").length, stopRowsBeforeSub, "Subagent stop must not write stop log rows");
      });
    },
  },

  {
    id: "T2-R5-05",
    tier: 2,
    feature: "R5",
    title: "Main-only prompt/tool flow never activates in subagent",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "m",
          "prompt-main.md",
          `---
flow: 1
start: prompt text~\\bstartmain\\b
---
## facts
ok: yes
## s1
when: ok=?
act: tool~^bash$,command~^pnpm test
ok: => ok=yes
Main step.
## done
when: ok=yes
terminal: done
Done.
`,
        );

        const ompSub = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-sub-prompt",
          agent: { kind: "sub", id: "SubP", name: "task", depth: 1, parentId: "Main" },
        });
        assertEqual(await ompSub.prompt("startmain"), undefined);
        assertEqual(ompSub.flowSnapshots().length, 0, "Main-only prompt flow must not activate in OMP subagent");

        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-sub-prompt" });
        await cc.sessionStart({ agentId: "sub-p" });
        assertEqual(await cc.prompt("startmain", { agentId: "sub-p" }), undefined);
        assertEqual(cc.lastProjection?.snapshots.length ?? 0, 0, "Main-only prompt flow must not activate in CC subagent");
      });
    },
  },

  // =========================================================================
  // R6 Boundaries (5 cases)
  // =========================================================================
  {
    id: "T2-R6-01",
    tier: 2,
    feature: "R6",
    title: "Empty or missing sessions directory fails cleanly with non-zero exit and no corruption",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writePackFile(
          "empty",
          "f.md",
          `---
flow: 1
start: prompt text~hi
---
## facts
ok: yes
## s1
when: ok=?
act: tool~^bash$
ok: => ok=yes
Step.
## done
when: ok=yes
terminal: done
Done.
`,
        );
        const missingDir = join(sb.sessions, "does-not-exist");
        const emptyDir = join(sb.sessions, "empty-dir");
        mkdirSync(emptyDir, { recursive: true });

        const tuneEmpty = runFlowTuneSessions(emptyDir, flowPath);
        assert(tuneEmpty.status !== 0, "flow-tune --sessions on empty dir must exit non-zero");

        const rtMissing = runRecursiveTune([
          "--offline",
          "--flow",
          flowPath,
          "--runs",
          missingDir,
          "--out",
          sb.out,
        ]);
        assert(rtMissing.status !== 0, "recursive-tune on missing sessions dir must exit non-zero cleanly");
      });
    },
  },

  {
    id: "T2-R6-02",
    tier: 2,
    feature: "R6",
    title: "Malformed/partial JSONL trace lines handled cleanly without crashing replay or tune",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writePackFile(
          "mal",
          "f.md",
          `---
flow: 1
start: prompt text~tdd
---
## facts
ok: yes
## s1
when: ok=?
act: tool~^bash$,command~^pnpm test
ok: => ok=yes
Run test.
## done
when: ok=yes
terminal: done
Done.
`,
        );

        // CC malformed trace
        const ccDir = join(sb.sessions, "cc-mal");
        mkdirSync(join(ccDir, "runs"), { recursive: true });
        writeFileSync(join(ccDir, "prompt.md"), "tdd\n");
        writeFileSync(
          join(ccDir, "results.jsonl"),
          `${JSON.stringify({ id: "r1", task: "t", arm: "a", rep: 1, pass: true })}\n{broken json line\n`,
        );
        writeFileSync(
          join(ccDir, "runs", "r1.jsonl"),
          `${JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } }] } })}\n{"type":"user", truncated\n`,
        );

        const ccReplay = runFlowReplay(flowPath, ccDir, join(ccDir, "prompt.md"), ["--json"]);
        assertEqual(ccReplay.status, 0, `flow-replay must survive malformed JSONL lines: ${ccReplay.stderr}`);

        // OMP malformed trace
        const ompDir = join(sb.sessions, "omp-mal", "burst_g1", "c.1.a");
        mkdirSync(ompDir, { recursive: true });
        writeFileSync(
          join(ompDir, "session.jsonl"),
          `{"type":"message","message":{"role":"user","content":"tdd"}}\n{corrupt_jsonl\n`,
        );
        const ompReplay = runFlowReplayOmp(flowPath, join(sb.sessions, "omp-mal"), ["--json"]);
        assertEqual(ompReplay.status, 0, `flow_replay_omp must survive malformed JSONL lines: ${ompReplay.stderr}`);
      });
    },
  },

  {
    id: "T2-R6-03",
    tier: 2,
    feature: "R6",
    title: "Regression guard rejects tuning proposal that introduces false blocks on passing traces",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writePackFile(
          "reg",
          "good-flow.md",
          `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
tested: yes
committed: yes

## test_step
when: tested=?
act: tool~^bash$,command~^(?:pnpm test|git status)\\b
ok: command~^pnpm test => tested=yes
Run \`pnpm test\`.

## commit_step
when: tested=yes, committed=?
act: tool~^bash$,command~^git commit\\b
ok: => committed=yes
Commit.

## done
when: committed=yes
terminal: done
Done.
`,
        );
        const ccDir = join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "cc");
        const res = runRecursiveTune([
          "--offline",
          "--flow",
          flowPath,
          "--runs",
          ccDir,
          "--prompt",
          join(ccDir, "prompt.md"),
          "--iterations",
          "2",
          "--out",
          sb.out,
          "--json",
        ]);
        assertEqual(res.status, 0, `recursive-tune failed:\n${res.stdout}\n${res.stderr}`);

        // Passing traces cc-pass-1 & cc-pass-2 start with 0 false blocks and tuned flow MUST stay at 0 false blocks!
        const tunedFlow = readdirSync(sb.out).find((f) => f.endsWith(".md") && /^flow:/m.test(readFileSync(join(sb.out, f), "utf8")));
        assertDefined(tunedFlow, "Expected tuned .md flow emitted in --out");
        const replay = runFlowReplay(join(sb.out, tunedFlow), ccDir, join(ccDir, "prompt.md"), ["--reps", "1-2", "--json"]);
        assertEqual(replay.status, 0);
        const rows = JSON.parse(replay.stdout) as { id: string; divergences: unknown[] }[];
        for (const id of ["cc-pass-1", "cc-pass-2"]) {
          const row = rows.find((r) => r.id === id);
          assertDefined(row, `Missing passing trace ${id}`);
          assertEqual(row.divergences.length, 0, `Regression guard failed on ${id}`);
        }
      });
    },
  },

  {
    id: "T2-R6-04",
    tier: 2,
    feature: "R6",
    title: "Secret and private-path hygiene in recursive-tune feedback report",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writePackFile(
          "hyg",
          "f.md",
          `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
tested: yes
## test_step
when: tested=?
act: tool~^bash$,command~^pnpm test
ok: => tested=yes
Run test.
## done
when: tested=yes
terminal: done
Done.
`,
        );

        const ccDir = join(sb.sessions, "cc-secret");
        mkdirSync(join(ccDir, "runs"), { recursive: true });
        writeFileSync(join(ccDir, "prompt.md"), "tdd\n");
        writeFileSync(
          join(ccDir, "results.jsonl"),
          `${JSON.stringify({ id: "s1", task: "t", arm: "a", rep: 1, pass: true })}\n`,
        );
        writeFileSync(
          join(ccDir, "runs", "s1.jsonl"),
          `${JSON.stringify({
            type: "assistant",
            message: {
              id: "m1",
              content: [
                {
                  type: "tool_use",
                  id: "t1",
                  name: "Bash",
                  input: { command: "TOKEN=sk-proj-secret1234567890abcdef /Users/alice/.ssh/id_rsa" },
                },
              ],
            },
          })}\n`,
        );

        const res = runRecursiveTune([
          "--offline",
          "--flow",
          flowPath,
          "--runs",
          ccDir,
          "--prompt",
          join(ccDir, "prompt.md"),
          "--iterations",
          "1",
          "--out",
          sb.out,
          "--json",
        ]);
        assertEqual(res.status, 0, `recursive-tune failed:\n${res.stdout}\n${res.stderr}`);

        const allReportText = [
          res.stdout,
          ...readdirSync(sb.out).map((f) => readFileSync(join(sb.out, f), "utf8")),
        ].join("\n");
        assertNotContains(allReportText, "sk-proj-secret1234567890abcdef", "Report must scrub OpenAI secret");
        assertNotContains(allReportText, "/Users/alice/", "Report must scrub private machine path");
      });
    },
  },

  {
    id: "T2-R6-05",
    tier: 2,
    feature: "R6",
    title: "Offline mode without claude/omp credentials runs cleanly without crashing",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writePackFile(
          "offline",
          "f.md",
          `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
tested: yes
## test_step
when: tested=?
act: tool~^bash$,command~^pnpm test
ok: => tested=yes
Run test.
## done
when: tested=yes
terminal: done
Done.
`,
        );
        const ccDir = join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "cc");
        const noAuthEnv = {
          ANTHROPIC_API_KEY: undefined,
          ANTHROPIC_AUTH_TOKEN: undefined,
          OPENAI_API_KEY: undefined,
          REFLEX_HOME: sb.home,
          HOME: sb.home,
          USERPROFILE: sb.home,
        };

        const rt = runRecursiveTune(
          [
            "--offline",
            "--flow",
            flowPath,
            "--runs",
            ccDir,
            "--prompt",
            join(ccDir, "prompt.md"),
            "--iterations",
            "1",
            "--out",
            sb.out,
            "--json",
          ],
          { env: noAuthEnv },
        );
        assertEqual(rt.status, 0, `recursive-tune --offline must succeed without credentials:\n${rt.stderr}`);

        const skillPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "tdd-guard.md");
        const cs = runCompileSkill([skillPath, "--deterministic", "--out", join(sb.out, "compiled")], { env: noAuthEnv });
        assertEqual(cs.status, 0, `compile-skill --deterministic must succeed without credentials:\n${cs.stderr}`);
      });
    },
  },
];
