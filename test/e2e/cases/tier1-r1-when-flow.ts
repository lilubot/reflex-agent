import { assert, assertContains, assertDefined, assertEqual, assertNotContains } from "../lib/assert.ts";
import { CCSessionDriver, ccAdditionalContext, ccBlockReason, ccIsAsk, ccIsBlocked } from "../lib/cc-driver.ts";
import { startOmpDriver } from "../lib/omp-driver.ts";
import type { E2ECase } from "../lib/types.ts";

const SHIP_FLOW = `---
flow: 1
start: prompt text~\\bship\\b
---
## facts
tested: yes
reviewed: yes

## verify
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run \`pnpm test\` first.

## review
when: tested=yes, reviewed=?
act: tool~^bash$,command~^pnpm lint\\b
ok: => reviewed=yes
Run \`pnpm lint\` next.

## done
when: tested=yes, reviewed=yes
terminal: done
All checks complete.
`;

export const tier1R1Cases: E2ECase[] = [
  {
    id: "T1-R1-01",
    tier: 1,
    feature: "R1",
    title: "when: flow:pack/ship gates inject rule while active and stops after done (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile("ship", "ship.md", SHIP_FLOW);
        sb.writePackFile(
          "ship",
          "inject-checklist.md",
          `---
on: tool
match: tool~^bash$
when: flow:pack/ship
do: inject
---
Remember: ship flow is active.
`,
        );

        // OMP
        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r1-01" });
        const beforeStart = await omp.toolCall("bash", { command: "echo pre" });
        assertEqual(beforeStart.result, undefined, "OMP should not inject before flow starts");

        await omp.prompt("ship it");
        const whileActive = await omp.toolCall("bash", { command: "pnpm test" });
        assertDefined(whileActive.result, "OMP should inject while pack/ship is active");
        assert("additionalContext" in whileActive.result, "OMP expected additionalContext");
        assertContains(whileActive.result.additionalContext, "Remember: ship flow is active.");

        await omp.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: whileActive.callId });
        await omp.turnStart();
        const step2 = await omp.toolCall("bash", { command: "pnpm lint" });
        await omp.toolResult("bash", { command: "pnpm lint" }, "ok", { toolCallId: step2.callId });
        await omp.turnStart();

        const afterDone = await omp.toolCall("bash", { command: "echo post" });
        if (afterDone.result && "additionalContext" in afterDone.result) {
          assertNotContains(afterDone.result.additionalContext, "Remember: ship flow is active.");
        }

        // Claude Code
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r1-01" });
        await cc.sessionStart();
        const ccPre = await cc.preToolUse("Bash", { command: "echo pre" });
        assertEqual(ccAdditionalContext(ccPre.output), undefined, "CC should not inject before flow starts");

        await cc.prompt("ship it");
        const ccActive = await cc.preToolUse("Bash", { command: "pnpm test" });
        assertContains(ccAdditionalContext(ccActive.output) ?? "", "Remember: ship flow is active.");
        await cc.postToolUse("Bash", { command: "pnpm test" }, { stdout: "ok", stderr: "" }, { toolUseId: ccActive.callId });
        await cc.postToolBatch();

        const ccLint = await cc.preToolUse("Bash", { command: "pnpm lint" });
        await cc.postToolUse("Bash", { command: "pnpm lint" }, { stdout: "ok", stderr: "" }, { toolUseId: ccLint.callId });
        await cc.postToolBatch();

        const ccDone = await cc.preToolUse("Bash", { command: "echo post" });
        assertNotContains(ccAdditionalContext(ccDone.output) ?? "", "Remember: ship flow is active.");
      });
    },
  },

  {
    id: "T1-R1-02",
    tier: 1,
    feature: "R1",
    title: "when: flow:pack/ship#step gates block rule strictly to the named step (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile("ship", "ship.md", SHIP_FLOW);
        sb.writePackFile(
          "ship",
          "block-edit-in-verify.md",
          `---
on: tool
match: tool~^(?:edit|write)$
when: flow:pack/ship#verify
do: block
---
Edits are blocked during verify step.
`,
        );

        // OMP
        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r1-02" });
        const preEdit = await omp.toolCall("edit", { path: "src/a.ts", content: "x" });
        assertEqual(preEdit.result, undefined, "OMP edit allowed before flow starts");

        await omp.prompt("ship release");
        const blockedEdit = await omp.toolCall("edit", { path: "src/a.ts", content: "x" });
        assertDefined(blockedEdit.result);
        assert("block" in blockedEdit.result && blockedEdit.result.block === true, "OMP must block edit during #verify");
        assertContains(blockedEdit.result.reason, "Edits are blocked during verify step.");

        const testCall = await omp.toolCall("bash", { command: "pnpm test" });
        await omp.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: testCall.callId });
        await omp.turnStart();

        // Now flow is in #review, NOT #verify — block must no longer fire (flow admits bash lint, edit would hit flow guard if active, so test with separate non-act block check or check block reason is not rule)
        const reviewEdit = await omp.toolCall("edit", { path: "src/a.ts", content: "x" });
        if (reviewEdit.result && "block" in reviewEdit.result) {
          assertNotContains(reviewEdit.result.reason, "Edits are blocked during verify step.");
        }

        // Claude Code
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r1-02" });
        await cc.sessionStart();
        const ccBefore = await cc.preToolUse("Edit", { file_path: "src/a.ts", new_string: "x" });
        assert(!ccIsBlocked(ccBefore.output), "CC edit allowed before flow starts");

        await cc.prompt("ship release");
        const ccDuringVerify = await cc.preToolUse("Edit", { file_path: "src/a.ts", new_string: "x" });
        assert(ccIsBlocked(ccDuringVerify.output), "CC must block edit during #verify");
        assertContains(ccBlockReason(ccDuringVerify.output) ?? "", "Edits are blocked during verify step.");

        const ccTest = await cc.preToolUse("Bash", { command: "pnpm test" });
        await cc.postToolUse("Bash", { command: "pnpm test" }, { stdout: "ok", stderr: "" }, { toolUseId: ccTest.callId });
        await cc.postToolBatch();

        const ccDuringReview = await cc.preToolUse("Edit", { file_path: "src/a.ts", new_string: "x" });
        assertNotContains(ccBlockReason(ccDuringReview.output) ?? "", "Edits are blocked during verify step.");
      });
    },
  },

  {
    id: "T1-R1-03",
    tier: 1,
    feature: "R1",
    title: "when: flow:pack/ship#step gates ask rule with confirm/refusal (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile("ship", "ship.md", SHIP_FLOW);
        sb.writePackFile(
          "ship",
          "ask-git-during-review.md",
          `---
on: tool
match: tool~^bash$,command~^git status
when: flow:pack/ship#review
do: ask
---
Confirm running git status during review.
`,
        );

        let allowAsk = false;
        const omp = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-r1-03",
          hasUI: true,
          confirm: () => allowAsk,
        });
        await omp.prompt("ship release");
        // In #verify, ask does NOT fire
        const t1 = await omp.toolCall("bash", { command: "pnpm test" });
        await omp.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: t1.callId });
        await omp.turnStart();

        // Now in #review: ask fires and confirm() returns false -> blocked
        const denied = await omp.toolCall("bash", { command: "git status" });
        assertDefined(denied.result);
        assert("block" in denied.result && denied.result.block === true, "OMP ask refusal should block");
        assertContains(denied.result.reason, "Confirm running git status during review.");

        // CC PreToolUse returns permissionDecision: "ask" only in #review
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r1-03" });
        await cc.sessionStart();
        await cc.prompt("ship release");
        const ccVerifyGit = await cc.preToolUse("Bash", { command: "git status" });
        assert(!ccIsAsk(ccVerifyGit.output), "CC ask must not fire in #verify");

        const ccTest = await cc.preToolUse("Bash", { command: "pnpm test" });
        await cc.postToolUse("Bash", { command: "pnpm test" }, { stdout: "ok", stderr: "" }, { toolUseId: ccTest.callId });
        await cc.postToolBatch();

        const ccReviewAsk = await cc.preToolUse("Bash", { command: "git status" });
        assert(ccIsAsk(ccReviewAsk.output), "CC must return ask in #review");
        assertContains(ccBlockReason(ccReviewAsk.output) ?? "", "Confirm running git status during review.");
      });
    },
  },

  {
    id: "T1-R1-04",
    tier: 1,
    feature: "R1",
    title: "when: !flow:pack/ship and !flow:pack/ship#step negation semantics (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile("ship", "ship.md", SHIP_FLOW);
        sb.writePackFile(
          "ship",
          "block-deploy-outside-ship.md",
          `---
on: tool
match: tool~^bash$,command~^pnpm deploy
when: !flow:pack/ship
do: block
---
Cannot deploy unless ship flow is active.
`,
        );
        sb.writePackFile(
          "ship",
          "inject-outside-verify.md",
          `---
on: tool
match: tool~^bash$,command~^echo check
when: !flow:pack/ship#verify
do: inject
---
Not currently in verify step.
`,
        );

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r1-04" });
        const blockedBefore = await omp.toolCall("bash", { command: "pnpm deploy" });
        assertDefined(blockedBefore.result);
        assert("block" in blockedBefore.result && blockedBefore.result.block === true, "!flow must block when flow inactive");

        await omp.prompt("ship now");
        // Flow active and in #verify -> !flow:pack/ship is false, !flow:pack/ship#verify is false
        const checkDuringVerify = await omp.toolCall("bash", { command: "echo check" });
        if (checkDuringVerify.result && "additionalContext" in checkDuringVerify.result) {
          assertNotContains(checkDuringVerify.result.additionalContext, "Not currently in verify step.");
        }

        const t1 = await omp.toolCall("bash", { command: "pnpm test" });
        await omp.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: t1.callId });
        await omp.turnStart();

        // Now in #review -> !flow:pack/ship#verify is TRUE
        const checkDuringReview = await omp.toolCall("bash", { command: "echo check" });
        assertDefined(checkDuringReview.result);
        assert("additionalContext" in checkDuringReview.result);
        assertContains(checkDuringReview.result.additionalContext, "Not currently in verify step.");

        // CC verification
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r1-04" });
        await cc.sessionStart();
        const ccBlocked = await cc.preToolUse("Bash", { command: "pnpm deploy" });
        assert(ccIsBlocked(ccBlocked.output), "CC !flow must block before ship starts");
        await cc.prompt("ship now");
        const ccVerifyCheck = await cc.preToolUse("Bash", { command: "echo check" });
        assertNotContains(ccAdditionalContext(ccVerifyCheck.output) ?? "", "Not currently in verify step.");
      });
    },
  },

  {
    id: "T1-R1-05",
    tier: 1,
    feature: "R1",
    title: "Same-signal start-before-resolve ordering on prompt and tool across OMP & CC",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile("ship", "ship.md", SHIP_FLOW);
        sb.writePackFile(
          "ship",
          "tool-flow.md",
          `---
flow: 1
start: tool tool~^edit$,path~^migrations/
---
## facts
checked: yes

## check
when: checked=?
act: tool~^bash$,command~^pnpm db:verify
ok: => checked=yes
Verify migration.

## done
when: checked=yes
terminal: done
Migration verified.
`,
        );
        sb.writePackFile(
          "ship",
          "prompt-gate.md",
          `---
on: prompt
match: text~ship
when: flow:pack/ship#verify
do: inject
---
Prompt-signal rule saw pack/ship#verify on the starting prompt!
`,
        );
        sb.writePackFile(
          "ship",
          "tool-gate.md",
          `---
on: tool
match: tool~^edit$
when: flow:pack/tool-flow#check
do: block
---
Tool-signal rule saw pack/tool-flow#check on the starting tool call!
`,
        );

        // OMP
        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r1-05" });
        const promptOut = await omp.prompt("Please ship this branch");
        assertDefined(promptOut);
        assert("message" in promptOut, "OMP prompt inject should fire on same prompt that starts flow");
        assertContains(promptOut.message.content, "Prompt-signal rule saw pack/ship#verify on the starting prompt!");

        const toolOut = await omp.toolCall("edit", { path: "migrations/001.sql", content: "CREATE TABLE t(id INT);" });
        assertDefined(toolOut.result);
        assert("block" in toolOut.result && toolOut.result.block === true, "OMP tool block must fire on same tool signal that starts tool-flow");
        assertContains(toolOut.result.reason, "Tool-signal rule saw pack/tool-flow#check on the starting tool call!");

        // CC
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r1-05" });
        await cc.sessionStart();
        const ccPromptOut = await cc.prompt("Please ship this branch");
        assertContains(
          ccAdditionalContext(ccPromptOut) ?? "",
          "Prompt-signal rule saw pack/ship#verify on the starting prompt!",
        );
        const ccToolOut = await cc.preToolUse("Edit", {
          file_path: "migrations/001.sql",
          new_string: "CREATE TABLE t(id INT);",
        });
        assert(ccIsBlocked(ccToolOut.output), "CC PreToolUse must block on same tool signal that starts tool-flow");
        assertContains(
          ccBlockReason(ccToolOut.output) ?? "",
          "Tool-signal rule saw pack/tool-flow#check on the starting tool call!",
        );
      });
    },
  },

  {
    id: "T1-R1-06",
    tier: 1,
    feature: "R1",
    title: "Cross-scope when: flow: across project, user, and pack scopes (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        // Project flow (trusted), user rule gating on project flow, pack rule gating on user flow
        sb.writeProjectFile(
          "proj-deploy.md",
          `---
flow: 1
start: prompt text~\\bdeploy\\b
---
## facts
ready: yes

## prep
when: ready=?
act: tool~^bash$,command~^pnpm build
ok: => ready=yes
Build first.

## done
when: ready=yes
terminal: done
Ready to deploy.
`,
          { trust: true },
        );
        sb.writeUserFile(
          "user-watch.md",
          `---
on: tool
match: tool~^bash$
when: flow:project/proj-deploy#prep
do: inject
---
User rule observed project/proj-deploy#prep.
`,
        );
        sb.writeUserFile(
          "user-audit.md",
          `---
flow: 1
start: prompt text~\\baudit\\b
---
## facts
audited: yes

## scan
when: audited=?
act: tool~^bash$,command~^pnpm audit
ok: => audited=yes
Run audit.

## done
when: audited=yes
terminal: done
Audit complete.
`,
        );
        sb.writePackFile(
          "sec",
          "pack-on-user.md",
          `---
on: tool
match: tool~^write$
when: flow:user/user-audit#scan
do: block
---
Pack rule blocked write during user/user-audit#scan.
`,
        );

        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r1-06" });
        await omp.prompt("deploy and audit");
        const bashCall = await omp.toolCall("bash", { command: "pnpm build" });
        assertDefined(bashCall.result);
        assert("additionalContext" in bashCall.result);
        assertContains(bashCall.result.additionalContext, "User rule observed project/proj-deploy#prep.");

        const writeCall = await omp.toolCall("write", { path: "notes.txt", content: "hi" });
        assertDefined(writeCall.result);
        assert("block" in writeCall.result && writeCall.result.block === true);
        assertContains(writeCall.result.reason, "Pack rule blocked write during user/user-audit#scan.");

        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r1-06" });
        await cc.sessionStart();
        await cc.prompt("deploy and audit");
        const ccBash = await cc.preToolUse("Bash", { command: "pnpm build" });
        assertContains(ccAdditionalContext(ccBash.output) ?? "", "User rule observed project/proj-deploy#prep.");
        const ccWrite = await cc.preToolUse("Write", { file_path: "notes.txt", content: "hi" });
        assert(ccIsBlocked(ccWrite.output));
        assertContains(ccBlockReason(ccWrite.output) ?? "", "Pack rule blocked write during user/user-audit#scan.");
      });
    },
  },
];
