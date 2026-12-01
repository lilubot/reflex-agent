import { assert, assertContains, assertDefined, assertEqual } from "../lib/assert.ts";
import { CCSessionDriver, ccBlockReason, ccIsBlocked } from "../lib/cc-driver.ts";
import { runFlowCheck } from "../lib/cli-driver.ts";
import { startOmpDriver } from "../lib/omp-driver.ts";
import type { E2ECase } from "../lib/types.ts";

export const tier1R2Cases: E2ECase[] = [
  {
    id: "T1-R2-01",
    tier: 1,
    feature: "R2",
    title: "Comma-AND in Flow start: tool~...,path~... (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "mig",
          "migration-flow.md",
          `---
flow: 1
start: tool tool~^(?:edit|write)$,path~^migrations/
---
## facts
verified: yes

## verify
when: verified=?
act: tool~^bash$,command~^pnpm db:verify
ok: => verified=yes
Run \`pnpm db:verify\` after touching migrations.

## done
when: verified=yes
terminal: done
Migration verified.
`,
        );

        // OMP: edit outside migrations/ does NOT start flow
        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r2-01" });
        const nonMig = await omp.toolCall("edit", { path: "src/app.ts", content: "x" });
        assertEqual(nonMig.result, undefined);
        assertEqual(omp.flowSnapshots().length, 0, "OMP flow must not start on non-matching path");

        // bash referencing migrations/ without edit/write does NOT start flow
        const readOnly = await omp.toolCall("read", { path: "migrations/001.sql" });
        assertEqual(readOnly.result, undefined);
        assertEqual(omp.flowSnapshots().length, 0, "OMP flow must not start on non-matching tool");

        // edit + migrations/ DOES start flow
        await omp.toolCall("edit", { path: "migrations/001.sql", content: "ALTER TABLE t;" });
        assert(omp.flowSnapshots().some((s) => s.key === "pack/migration-flow" && s.run.active), "OMP flow must start when both tool and path match");

        // CC: same semantics
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r2-01" });
        await cc.sessionStart();
        await cc.preToolUse("Edit", { file_path: "src/app.ts", new_string: "x" });
        assertEqual(cc.lastProjection?.snapshots.length ?? 0, 0, "CC flow must not start on src/app.ts");

        await cc.preToolUse("Edit", { file_path: "migrations/001.sql", new_string: "ALTER TABLE t;" });
        assert(
          (cc.lastProjection?.snapshots ?? []).some((s) => s.key === "pack/migration-flow" && s.run.active),
          "CC flow must start when both Edit and migrations/ match",
        );
      });
    },
  },

  {
    id: "T1-R2-02",
    tier: 1,
    feature: "R2",
    title: "Comma-AND in Flow start: tool~...,command~... (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "rel",
          "push-guard.md",
          `---
flow: 1
start: tool tool~^bash$,command~^git\\s+push\\b
---
## facts
checked: yes

## check
when: checked=?
act: tool~^bash$,command~^pnpm test\\b
ok: => checked=yes
Run tests after push.

## done
when: checked=yes
terminal: done
Push checked.
`,
        );

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r2-02" });
        await omp.toolCall("bash", { command: "git status" });
        assertEqual(omp.flowSnapshots().length, 0, "git status must not start push-guard");

        // write whose content mentions git push does not match tool~^bash$,command~...
        await omp.toolCall("write", { path: "README.md", content: "git push origin main" });
        assertEqual(omp.flowSnapshots().length, 0, "write must not start bash command flow");

        await omp.toolCall("bash", { command: "git push origin feat" });
        assert(omp.flowSnapshots().some((s) => s.key === "pack/push-guard" && s.run.active));

        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r2-02" });
        await cc.sessionStart();
        await cc.preToolUse("Bash", { command: "git status" });
        assertEqual(cc.lastProjection?.snapshots.length ?? 0, 0);
        await cc.preToolUse("Bash", { command: "git push origin feat" });
        assert((cc.lastProjection?.snapshots ?? []).some((s) => s.key === "pack/push-guard" && s.run.active));
      });
    },
  },

  {
    id: "T1-R2-03",
    tier: 1,
    feature: "R2",
    title: "Comma-AND in Flow act: tool~^bash$,command~^pnpm test (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "tdd",
          "act-bash.md",
          `---
flow: 1
start: prompt text~\\brun-act-bash\\b
---
## facts
tested: yes
committed: yes

## test
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run \`pnpm test\`.

## commit
when: tested=yes, committed=?
act: tool~^bash$,command~^git commit\\b
ok: => committed=yes
Commit fix.

## done
when: committed=yes
terminal: done
Done.
`,
        );

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r2-03" });
        await omp.prompt("run-act-bash");

        // Later step's act (`git commit`) is blocked out of turn while at `test`
        const outOfTurn = await omp.toolCall("bash", { command: "git commit -m wip" });
        assertDefined(outOfTurn.result);
        assert("block" in outOfTurn.result && outOfTurn.result.block === true, "git commit out of turn must be blocked");

        // `edit` mentioning `pnpm test` does NOT match tool~^bash$,command~^pnpm test so step does NOT advance
        const wrongTool = await omp.toolCall("edit", { path: "run.sh", content: "pnpm test" });
        await omp.toolResult("edit", { path: "run.sh", content: "pnpm test" }, "ok", { toolCallId: wrongTool.callId });
        await omp.turnStart();
        const stillAtTest = await omp.stop("Done");
        assertDefined(stillAtTest, "edit must not advance tool~^bash$,command~^pnpm test");
        assert("decision" in stillAtTest && stillAtTest.decision === "block");
        assertContains(stillAtTest.reason, 'step "test"', "Stop block must remain at step test after wrong tool");

        // Matching tool AND command -> admitted and advances to `commit`!
        const okCall = await omp.toolCall("bash", { command: "pnpm test --filter core" });
        if (okCall.result && "block" in okCall.result) {
          throw new Error(`Expected matching comma-AND act to be admitted, got block: ${okCall.result.reason}`);
        }
        await omp.toolResult("bash", { command: "pnpm test --filter core" }, "ok", { toolCallId: okCall.callId });
        await omp.turnStart();

        const commitCall = await omp.toolCall("bash", { command: "git commit -m ok" });
        if (commitCall.result && "block" in commitCall.result) {
          throw new Error(`Expected commit admitted after test passed, got block: ${commitCall.result.reason}`);
        }
        await omp.toolResult("bash", { command: "git commit -m ok" }, "ok", { toolCallId: commitCall.callId });
        await omp.turnStart();
        assertEqual(await omp.stop("Done"), undefined, "Should reach done after matching comma-AND acts");

        // CC verification
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r2-03" });
        await cc.sessionStart();
        await cc.prompt("run-act-bash");
        const ccWrong = await cc.preToolUse("Bash", { command: "git commit -m wip" });
        assert(ccIsBlocked(ccWrong.output), "CC must block out-of-turn git commit");
        const ccRight = await cc.preToolUse("Bash", { command: "pnpm test" });
        assert(!ccIsBlocked(ccRight.output), "CC must admit matching tool+command");
        await cc.postToolUse("Bash", { command: "pnpm test" }, { stdout: "ok", stderr: "" }, { toolUseId: ccRight.callId });
        await cc.postToolBatch();
        const ccCommit = await cc.preToolUse("Bash", { command: "git commit -m ok" });
        assert(!ccIsBlocked(ccCommit.output), "CC must admit commit after test");
        await cc.postToolUse("Bash", { command: "git commit -m ok" }, { stdout: "ok", stderr: "" }, { toolUseId: ccCommit.callId });
        await cc.postToolBatch();
        assertEqual(await cc.stop("Done"), undefined);
      });
    },
  },

  {
    id: "T1-R2-04",
    tier: 1,
    feature: "R2",
    title: "Comma-AND in Flow act: tool~^edit$,path~^src/,content~export (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "api",
          "act-edit.md",
          `---
flow: 1
start: prompt text~\\brun-act-edit\\b
---
## facts
edited: yes
committed: yes

## implement
when: edited=?
act: tool~^edit$,path~^src/,content~export
ok: => edited=yes
Edit a file under src/ with an export.

## commit
when: edited=yes, committed=?
act: tool~^bash$,command~^git commit\\b
ok: => committed=yes
Commit the export.

## done
when: committed=yes
terminal: done
Done.
`,
        );

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r2-04" });
        await omp.prompt("run-act-edit");

        // Later step `git commit` is blocked out of turn before `implement`
        const earlyCommit = await omp.toolCall("bash", { command: "git commit -m wip" });
        assertDefined(earlyCommit.result);
        assert("block" in earlyCommit.result && earlyCommit.result.block === true, "git commit before implement must be blocked");

        // edit on docs/ does NOT match path~^src/ -> must NOT advance `implement`
        const badPath = await omp.toolCall("edit", { path: "docs/readme.md", content: "export const a = 1;" });
        await omp.toolResult("edit", { path: "docs/readme.md", content: "export const a = 1;" }, "ok", { toolCallId: badPath.callId });
        await omp.turnStart();
        const stopAfterBadPath = await omp.stop("Done");
        assertDefined(stopAfterBadPath, "docs/ edit must not advance path~^src/ act");
        assert("decision" in stopAfterBadPath && stopAfterBadPath.decision === "block");
        assertContains(stopAfterBadPath.reason, 'step "implement"', "Must remain at implement after wrong path");

        // edit on src/ without `export` does NOT match content~export -> must NOT advance `implement`
        const badContent = await omp.toolCall("edit", { path: "src/a.ts", content: "const internal = 1;" });
        await omp.toolResult("edit", { path: "src/a.ts", content: "const internal = 1;" }, "ok", { toolCallId: badContent.callId });
        await omp.turnStart();
        const stopAfterBadContent = await omp.stop("Done");
        assertDefined(stopAfterBadContent, "edit without export must not advance content~export act");
        assert("decision" in stopAfterBadContent && stopAfterBadContent.decision === "block");
        assertContains(stopAfterBadContent.reason, 'step "implement"', "Must remain at implement after missing content");

        // Matching edit on src/ WITH export -> advances to `commit`!
        const good = await omp.toolCall("edit", { path: "src/a.ts", content: "export const a = 1;" });
        if (good.result && "block" in good.result) {
          throw new Error(`Expected matching edit act to succeed, got block: ${good.result.reason}`);
        }
        await omp.toolResult("edit", { path: "src/a.ts", content: "export const a = 1;" }, "ok", { toolCallId: good.callId });
        await omp.turnStart();

        const c2 = await omp.toolCall("bash", { command: "git commit -m api" });
        if (c2.result && "block" in c2.result) {
          throw new Error(`Expected commit admitted after matching src/ export edit, got block: ${c2.result.reason}`);
        }
        await omp.toolResult("bash", { command: "git commit -m api" }, "ok", { toolCallId: c2.callId });
        await omp.turnStart();
        assertEqual(await omp.stop("Done"), undefined);

        // CC verification
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r2-04" });
        await cc.sessionStart();
        await cc.prompt("run-act-edit");
        const ccEarlyCommit = await cc.preToolUse("Bash", { command: "git commit -m wip" });
        assert(ccIsBlocked(ccEarlyCommit.output), "CC must block out-of-turn commit");
        const ccGood = await cc.preToolUse("Edit", { file_path: "src/a.ts", new_string: "export const x = 1;" });
        assert(!ccIsBlocked(ccGood.output), "CC must admit src/ edit with export");
        await cc.postToolUse("Edit", { file_path: "src/a.ts", new_string: "export const x = 1;" }, { filePath: "src/a.ts" }, { toolUseId: ccGood.callId });
        await cc.postToolBatch();
        const ccCommit = await cc.preToolUse("Bash", { command: "git commit -m api" });
        assert(!ccIsBlocked(ccCommit.output), "CC must admit commit after src/ export edit");
        await cc.postToolUse("Bash", { command: "git commit -m api" }, { stdout: "ok", stderr: "" }, { toolUseId: ccCommit.callId });
        await cc.postToolBatch();
        assertEqual(await cc.stop("Done"), undefined);
      });
    },
  },

  {
    id: "T1-R2-05",
    tier: 1,
    feature: "R2",
    title: "outside field allowed in Flow TOOL_FIELDS for start: tool, act:, from:, shared:",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const flowFile = sb.writePackFile(
          "scope",
          "outside-flow.md",
          `---
flow: 1
start: tool tool~^edit$,outside~.
---
## facts
from: tool~^edit$,outside~.
shared: tool~^edit$,outside~.
ack: yes

## explain
when: ack=?
act: tool~^edit$,outside~.
sets: ack
Acknowledge out-of-bounds target.

## done
when: ack=yes
terminal: done
Acknowledged.
`,
        );

        const check = runFlowCheck(["--scope", "pack", flowFile]);
        assertEqual(check.status, 0, `flow-check must accept outside in TOOL_FIELDS: ${check.stdout}\n${check.stderr}`);
        assertContains(check.stdout, "ok —");
      });
    },
  },

  {
    id: "T1-R2-06",
    tier: 1,
    feature: "R2",
    title: "ok:/fail:/read:/from:/shared: matcher parity with comma-AND and single-condition quantifiers",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        // Part (a): multi-field comma-AND across from:, shared:, read:, fail:, ok: (comma-free regexes per SPEC §2)
        const commaFlow = sb.writePackFile(
          "parity",
          "parity-comma.md",
          `---
flow: 1
start: prompt text~\\brun-parity-comma\\b
---
## facts
from: tool~^bash$,command~^git status\\b
shared: tool~^bash$,command~^git status\\b
red: seen
green: seen
note: recorded

## probe
when: note=?, green=?
read: tool~^bash$,command~^git status\\b
sets: note
Read repo state.

## fail_first
when: note=recorded, red=?, green=?
act: tool~^bash$,command~^(?:pnpm test|echo PASS)\\b
fail: tool~^bash$,command~^pnpm test,text~FAIL+ => red=seen
ok: tool~^bash$,command~^pnpm test,text~PASS+ => green=seen
Run failing test first.

## pass_next
when: red=seen, green=?
act: tool~^bash$,command~^(?:pnpm test|echo PASS)\\b
ok: tool~^bash$,command~^pnpm test,text~PASS+ => green=seen
Run passing test.

## done
when: green=seen
terminal: done
Parity complete.
`,
        );

        // Part (b): {1,2} quantifier preservation in single-condition matchers across from:, read:, fail:, ok: (SPEC §2 & §13.2)
        const quantFlow = sb.writePackFile(
          "parity",
          "parity-quant.md",
          `---
flow: 1
start: prompt text~\\brun-parity-quant\\b
---
## facts
from: command~^git statu{1,2}s\\b
read_ok: yes
red: seen
green: seen

## probe
when: read_ok=?, green=?
read: command~^git statu{1,2}s\\b
sets: read_ok
Read repo state with quantifier.

## fail_first
when: read_ok=yes, red=?, green=?
act: tool~^bash$,command~^pnpm test\\b
fail: text~^FAIL{1,2}$ => red=seen
ok: text~^PASS{1,2}$ => green=seen
Run failing test first.

## pass_next
when: red=seen, green=?
act: tool~^bash$,command~^pnpm test\\b
ok: text~^PASS{1,2}$ => green=seen
Run passing test.

## done
when: green=seen
terminal: done
Quantifier parity complete.
`,
        );

        const checkComma = runFlowCheck(["--scope", "pack", commaFlow]);
        assertEqual(checkComma.status, 0, `flow-check failed on commaFlow: ${checkComma.stdout}\n${checkComma.stderr}`);
        const checkQuant = runFlowCheck(["--scope", "pack", quantFlow]);
        assertEqual(checkQuant.status, 0, `flow-check failed on quantFlow: ${checkQuant.stdout}\n${checkQuant.stderr}`);

        // Run Part (a) in OMP
        const ompA = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r2-06a" });
        await ompA.prompt("run-parity-comma");

        const r0 = await ompA.toolCall("bash", { command: "git status" });
        await ompA.toolResult("bash", { command: "git status" }, "clean\nFACT @seq=1\nFACT note=recorded", { toolCallId: r0.callId });
        await ompA.turnStart();

        // echo PASS does NOT match `command~^pnpm test,text~PASS+` -> remains at fail_first
        const echoPass = await ompA.toolCall("bash", { command: "echo PASS" });
        await ompA.toolResult("bash", { command: "echo PASS" }, "PASS", { toolCallId: echoPass.callId, isError: false });
        await ompA.turnStart();
        const stillFailFirst = await ompA.stop("Done");
        assertDefined(stillFailFirst);
        assert("decision" in stillFailFirst && stillFailFirst.decision === "block");
        assertContains(stillFailFirst.reason, 'step "fail_first"');

        // Fail step
        const c1 = await ompA.toolCall("bash", { command: "pnpm test" });
        await ompA.toolResult("bash", { command: "pnpm test" }, "FAIL", { toolCallId: c1.callId, isError: true });
        await ompA.turnStart();

        // Pass step
        const c2 = await ompA.toolCall("bash", { command: "pnpm test" });
        await ompA.toolResult("bash", { command: "pnpm test" }, "PASS", { toolCallId: c2.callId, isError: false });
        await ompA.turnStart();
        assertEqual(await ompA.stop("Done"), undefined, "Should complete after comma-AND fail: and ok: matched");

        // Run Part (b) in OMP: verify single-condition {1,2} quantifier behavior
        const ompB = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r2-06b" });
        await ompB.prompt("run-parity-quant");

        // `git stats` does NOT match `statu{1,2}s`; `git statuus` DOES match
        const badStat = await ompB.toolCall("bash", { command: "git stats" });
        await ompB.toolResult("bash", { command: "git stats" }, "FACT read_ok=yes", { toolCallId: badStat.callId });
        await ompB.turnStart();
        const stillProbe = await ompB.stop("Done");
        assertDefined(stillProbe);
        assert("decision" in stillProbe && stillProbe.decision === "block");
        assertContains(stillProbe.reason, 'step "probe"');

        const goodStat = await ompB.toolCall("bash", { command: "git statuus" });
        await ompB.toolResult("bash", { command: "git statuus" }, "FACT read_ok=yes", { toolCallId: goodStat.callId });
        await ompB.turnStart();

        // `FAI` must NOT match `^FAIL{1,2}$`; `FAILL` DOES match
        const badFail = await ompB.toolCall("bash", { command: "pnpm test" });
        await ompB.toolResult("bash", { command: "pnpm test" }, "FAI", { toolCallId: badFail.callId, isError: true });
        await ompB.turnStart();
        const stillAtFail = await ompB.stop("Done");
        assertDefined(stillAtFail);
        assert("decision" in stillAtFail && stillAtFail.decision === "block");
        assertContains(stillAtFail.reason, 'step "fail_first"');

        const goodFail = await ompB.toolCall("bash", { command: "pnpm test" });
        await ompB.toolResult("bash", { command: "pnpm test" }, "FAILL", { toolCallId: goodFail.callId, isError: true });
        await ompB.turnStart();

        // `PASSSS` (3 trailing S's) must NOT match `^PASS{1,2}$`; `PASS` (1 trailing S) matches!
        const badPass = await ompB.toolCall("bash", { command: "pnpm test" });
        await ompB.toolResult("bash", { command: "pnpm test" }, "PASSSS", { toolCallId: badPass.callId, isError: false });
        await ompB.turnStart();
        const stillAtPass = await ompB.stop("Done");
        assertDefined(stillAtPass);
        assert("decision" in stillAtPass && stillAtPass.decision === "block");
        assertContains(stillAtPass.reason, 'step "pass_next"');

        const goodPass = await ompB.toolCall("bash", { command: "pnpm test" });
        await ompB.toolResult("bash", { command: "pnpm test" }, "PASS", { toolCallId: goodPass.callId, isError: false });
        await ompB.turnStart();
        assertEqual(await ompB.stop("Done"), undefined, "Should complete after single-condition {1,2} quantifiers matched");
      });
    },
  },
];
