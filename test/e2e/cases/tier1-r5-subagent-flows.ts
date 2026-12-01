import { assert, assertContains, assertDefined, assertEqual } from "../lib/assert.ts";
import { CCSessionDriver, ccAdditionalContext, ccBlockReason, ccIsBlocked } from "../lib/cc-driver.ts";
import { runFlowCheck } from "../lib/cli-driver.ts";
import { startOmpDriver } from "../lib/omp-driver.ts";
import type { E2ECase } from "../lib/types.ts";

const SUB_FLOW = `---
flow: 1
start: tool tool~^(?:edit|write)$,path~^src/
when: sub
---
## facts
tested: yes

## verify
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Subagent rail: run \`pnpm test\` after editing src/.

## done
when: tested=yes
terminal: done
Subagent verification complete.
`;

export const tier1R5Cases: E2ECase[] = [
  {
    id: "T1-R5-01",
    tier: 1,
    feature: "R5",
    title: "Opt-in when: sub flow executes in OMP subagent with ok:/fail: without session_stop",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "sub",
          "sub-tdd.md",
          `---
flow: 1
start: tool tool~^bash$,command~^pnpm test\\s+--init\\b
when: sub
---
## facts
saw_fail: yes
passed: yes
committed: yes

## check_fail
when: saw_fail=?, passed=?
act: tool~^bash$,command~^pnpm test\\b
fail: => saw_fail=yes
ok: => passed=yes
Run test first.

## confirm_pass
when: saw_fail=yes, passed=?
act: tool~^bash$,command~^pnpm test\\b
ok: => passed=yes
Fix and re-run \`pnpm test\`.

## commit
when: passed=yes, committed=?
act: tool~^bash$,command~^git commit\\b
ok: => committed=yes
Commit passing change.

## done
when: committed=yes
terminal: done
Subagent TDD complete.
`,
        );

        const sub = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-sub-r5-01",
          agent: { kind: "sub", id: "WorkerA", name: "task", depth: 1, parentId: "MainSession" },
        });

        // Start + fail
        const c1 = await sub.toolCall("bash", { command: "pnpm test --init" });
        await sub.toolResult("bash", { command: "pnpm test" }, "1 fail", { toolCallId: c1.callId, isError: true });
        await sub.turnStart();

        // Later step `git commit` blocked out of turn while in confirm_pass
        const blockedCommit = await sub.toolCall("bash", { command: "git commit -m wip" });
        assertDefined(blockedCommit.result);
        assert("block" in blockedCommit.result && blockedCommit.result.block === true, "Subagent flow must enforce act: guard");

        // Pass + commit -> reaches done without needing session_stop
        const c2 = await sub.toolCall("bash", { command: "pnpm test" });
        await sub.toolResult("bash", { command: "pnpm test" }, "1 pass", { toolCallId: c2.callId, isError: false });
        await sub.turnStart();

        const c3 = await sub.toolCall("bash", { command: "git commit -m fix" });
        await sub.toolResult("bash", { command: "git commit -m fix" }, "ok", { toolCallId: c3.callId, isError: false });
        await sub.turnStart();

        const flowRows = sb.readLogsOfKind("flow");
        assert(flowRows.some((r) => r.event === "done" && r.flow === "pack/sub-tdd"), "Subagent flow must reach done without session_stop");
      });
    },
  },

  {
    id: "T1-R5-02",
    tier: 1,
    feature: "R5",
    title: "Opt-in when: sub flow executes in Claude Code subagent (agent_id) across hooks",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile("sub", "sub-verify.md", SUB_FLOW);
        sb.writePackFile(
          "sub",
          "block-sub-commit.md",
          `---
on: tool
match: tool~^bash$,command~^git commit\\b
when: flow:pack/sub-verify#verify
do: block
---
Subagent commit blocked until pnpm test runs.
`,
        );

        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-sub-r5-02" });
        await cc.sessionStart({ agentId: "worker-1" });

        // Edit in src/ starts sub-verify flow; PreToolUse delivers stepText() immediately when midBatch() is false
        const edit1 = await cc.preToolUse("Edit", { file_path: "src/app.ts", new_string: "export const a = 1;" }, { agentId: "worker-1" });
        assert(!ccIsBlocked(edit1.output));
        assertContains(ccAdditionalContext(edit1.output) ?? "", "pnpm test");
        await cc.postToolUse("Edit", { file_path: "src/app.ts" }, { filePath: "src/app.ts" }, { toolUseId: edit1.callId, agentId: "worker-1" });
        await cc.postToolBatch({ agentId: "worker-1" });

        // Commit without pnpm test is blocked by when: flow:pack/sub-verify#verify
        const commitBlocked = await cc.preToolUse("Bash", { command: "git commit -m wip" }, { agentId: "worker-1" });
        assert(ccIsBlocked(commitBlocked.output), "CC subagent flow must block commit during #verify");

        // Run pnpm test -> done
        const testCall = await cc.preToolUse("Bash", { command: "pnpm test" }, { agentId: "worker-1" });
        assert(!ccIsBlocked(testCall.output));
        await cc.postToolUse("Bash", { command: "pnpm test" }, { stdout: "ok", stderr: "" }, { toolUseId: testCall.callId, agentId: "worker-1" });
        await cc.postToolBatch({ agentId: "worker-1" });

        const flowRows = sb.readLogsOfKind("flow");
        assert(flowRows.some((r) => r.event === "done" && r.agent === "worker-1"), "CC subagent flow must complete done");
      });
    },
  },

  {
    id: "T1-R5-03",
    tier: 1,
    feature: "R5",
    title: "Parent-bound reflex-bind: flow=<scope>/<id> inheritance enforces bound flow in OMP subagent",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "rails",
          "worker-rail.md",
          `---
flow: 1
start: parent
---
## facts
checked: yes

## check
when: checked=?
act: tool~^bash$,command~^pnpm test\\b
ok: => checked=yes
Inherited rail: run \`pnpm test\`.

## done
when: checked=yes
terminal: done
Inherited rail complete.
`,
        );
        sb.writePackFile(
          "rails",
          "block-worker-edit.md",
          `---
on: tool
match: tool~^(?:edit|write)$
when: flow:pack/worker-rail#check
do: block
---
Inherited worker rail active: run pnpm test before editing.
`,
        );

        const sub = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-bind-flow-r5-03",
          agent: { kind: "sub", id: "ChildBind", name: "task", depth: 1, parentId: "ParentMain" },
          branch: [
            {
              type: "session_init",
              task: "Implement feature.\nreflex-bind: flow=pack/worker-rail",
            },
          ],
        });

        // Out-of-turn edit should be blocked while inherited pack/worker-rail#check is active
        const blockedEdit = await sub.toolCall("edit", { path: "src/a.ts", content: "x" });
        assertDefined(blockedEdit.result);
        assert("block" in blockedEdit.result && blockedEdit.result.block === true, "Inherited flow rail must block out-of-turn edit");

        // Admitted pnpm test completes the inherited rail
        const t = await sub.toolCall("bash", { command: "pnpm test" });
        if (t.result && "block" in t.result) {
          throw new Error(`Expected pnpm test admitted by inherited flow, got: ${t.result.reason}`);
        }
        await sub.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: t.callId });
        await sub.turnStart();

        const afterDone = await sub.toolCall("edit", { path: "src/a.ts", content: "x" });
        if (afterDone.result && "block" in afterDone.result) {
          throw new Error(`Edit should succeed after inherited rail reaches done, got: ${afterDone.result.reason}`);
        }
      });
    },
  },

  {
    id: "T1-R5-04",
    tier: 1,
    feature: "R5",
    title: "Main-only flow (without when: sub) never activates in OMP or CC subagent",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "mainonly",
          "main-guard.md",
          `---
flow: 1
start: tool tool~^bash$,command~^echo trigger
---
## facts
done_flag: yes

## hold
when: done_flag=?
act: tool~^bash$,command~^pnpm test
ok: => done_flag=yes
Main-only flow active.

## done
when: done_flag=yes
terminal: done
Main done.
`,
        );

        // OMP subagent: main-guard must NOT activate
        const ompSub = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-sub-r5-04",
          agent: { kind: "sub", id: "Sub1", name: "task", depth: 1, parentId: "Main" },
        });
        await ompSub.toolCall("bash", { command: "echo trigger" });
        assertEqual(ompSub.flowSnapshots().length, 0, "Main-only flow must not activate in OMP subagent");
        const subEdit = await ompSub.toolCall("edit", { path: "src/a.ts", content: "x" });
        assertEqual(subEdit.result, undefined);

        // OMP main: DOES activate
        const ompMain = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-main-r5-04" });
        await ompMain.toolCall("bash", { command: "echo trigger" });
        assert(ompMain.flowSnapshots().some((s) => s.key === "pack/main-guard" && s.run.active), "Main flow must activate in main session");

        // CC subagent: must NOT activate
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r5-04" });
        await cc.sessionStart({ agentId: "worker-mainonly" });
        await cc.preToolUse("Bash", { command: "echo trigger" }, { agentId: "worker-mainonly" });
        assertEqual(cc.lastProjection?.snapshots.length ?? 0, 0, "Main-only flow must not activate in CC subagent");
      });
    },
  },

  {
    id: "T1-R5-05",
    tier: 1,
    feature: "R5",
    title: "flow-check accepts when: sub flows with 0 errors",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const file = sb.writePackFile("sub", "sub-verify.md", SUB_FLOW);
        const res = runFlowCheck(["--scope", "pack", file]);
        assertEqual(res.status, 0, `flow-check must accept when: sub on flow:\n${res.stdout}\n${res.stderr}`);
        assertContains(res.stdout, "ok —");
      });
    },
  },

  {
    id: "T1-R5-06",
    tier: 1,
    feature: "R5",
    title: "Subagent log stamping records agent/parent on flow rows and omits session row",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile("sub", "sub-verify.md", SUB_FLOW);

        // OMP subagent
        const sub = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-stamp-sub",
          agent: { kind: "sub", id: "AgentOne", name: "task", depth: 1, parentId: "ParentZero" },
        });
        const c1 = await sub.toolCall("edit", { path: "src/x.ts", content: "1" });
        await sub.toolResult("edit", { path: "src/x.ts" }, "ok", { toolCallId: c1.callId });
        await sub.turnStart();

        const ompRows = sb.readLogs();
        assertEqual(ompRows.filter((r) => r.kind === "session").length, 0, "OMP subagent must not write session row");
        const ompFlowRows = ompRows.filter((r) => r.kind === "flow");
        assert(ompFlowRows.length >= 1, "Expected OMP subagent flow rows");
        for (const r of ompFlowRows) {
          assertEqual(r.agent, "AgentOne", "OMP subagent flow row must stamp agent");
          assertEqual(r.parent, "ParentZero", "OMP subagent flow row must stamp parent");
        }

        // CC subagent in fresh sandbox
        await ctx.withSandbox(async (sb2) => {
          sb2.writePackFile("sub", "sub-verify.md", SUB_FLOW);
          const cc = new CCSessionDriver({ home: sb2.home, cwd: sb2.repo, sessionId: "cc-stamp-sub" });
          await cc.sessionStart({ agentId: "cc-worker-9" });
          const c = await cc.preToolUse("Edit", { file_path: "src/y.ts", new_string: "2" }, { agentId: "cc-worker-9" });
          await cc.postToolUse("Edit", { file_path: "src/y.ts" }, { filePath: "src/y.ts" }, { toolUseId: c.callId, agentId: "cc-worker-9" });
          await cc.postToolBatch({ agentId: "cc-worker-9" });

          const ccRows = sb2.readLogs();
          assertEqual(ccRows.filter((r) => r.kind === "session").length, 0, "CC subagent must not write session row");
          const ccFlowRows = ccRows.filter((r) => r.kind === "flow");
          assert(ccFlowRows.length >= 1, "Expected CC subagent flow rows");
          for (const r of ccFlowRows) {
            assertEqual(r.agent, "cc-worker-9", "CC subagent flow row must stamp agent");
            assertEqual(r.parent, undefined, "CC subagent flow row must not have parent");
          }
        });
      });
    },
  },
];
