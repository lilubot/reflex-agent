// Adapter regression for #261/#262/#263: a `when: sub` guard fires only in a child session,
// a child's rows carry its agent identity while a main session's carry none, and a task
// dispatch's text reaches `content~` rules without `content` ever being logged.
// User scope needs no trust ceremony; drives the shared fake host like bind.test.ts.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { projectKey } from "../../src/core/index.ts";
import { checkRow } from "../../src/loop/log.ts";
import type { FlowRuntime } from "../../src/runtime/index.ts";
import reflex, { createReflexExtension } from "../../src/omp/index.ts";
import type { LogRow } from "../../src/types.ts";
import { makePi, type BranchEntry } from "./fake-host.ts";

let home = "";
let repo = "";
let oldEnv: string | undefined;

beforeEach(() => {
 home = mkdtempSync(join(tmpdir(), "reflex-home-"));
 repo = mkdtempSync(join(tmpdir(), "reflex-repo-"));
 mkdirSync(join(repo, ".reflex"), { recursive: true });
 oldEnv = process.env.REFLEX_HOME;
 process.env.REFLEX_HOME = home;
});

afterEach(() => {
 if (oldEnv === undefined) delete process.env.REFLEX_HOME;
 else process.env.REFLEX_HOME = oldEnv;
 rmSync(home, { recursive: true, force: true });
 rmSync(repo, { recursive: true, force: true });
});

const child = async () => {
 const fake = makePi(repo);
 fake.ctx.agent = { kind: "sub", id: "ChildA", name: "task", depth: 1, parentId: "Main" };
 reflex(fake.pi);
 await fake.emit("session_start", {});
 return fake;
};

const main = async () => {
 const fake = makePi(repo);
 reflex(fake.pi);
 await fake.emit("session_start", {});
 return fake;
};

const rows = (): LogRow[] => readFileSync(join(home, "log", `${projectKey(repo)}.jsonl`), "utf-8")
 .split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogRow);

const ofKind = <K extends LogRow["kind"]>(kind: K) =>
 rows().filter((r): r is Extract<LogRow, { kind: K }> => r.kind === kind);

test("a when: sub block rule blocks a child's call and not the main session's (#263)", async () => {
 writeFileSync(join(home, "subguard.md"), "---\non: tool\nmatch: tool~bash\nwhen: sub\ndo: block\n---\nNo sub bash.\n");
 const block = { block: true, reason: "No sub bash.\n— reflex user/subguard" };
 expect(await (await child()).emit("tool_call", { toolName: "bash", input: { command: "echo hi" } })).toEqual(block);
 expect(await (await main()).emit("tool_call", { toolName: "bash", input: { command: "echo hi" } })).toBeUndefined();
});

test("a child's tool and fired rows carry agent and parent; a main session's carry neither (#262)", async () => {
 writeFileSync(join(home, "fire.md"), "---\non: tool\nmatch: tool~bash\ndo: inject\n---\nCareful.\n");
 await (await child()).emit("tool_call", { toolName: "bash", input: { command: "echo hi" } });
 await (await main()).emit("tool_call", { toolName: "bash", input: { command: "echo hi" } });
 for (const kind of ["tool", "fired"] as const) {
  const all = ofKind(kind);
  expect(all).toHaveLength(2);
  expect(all.filter((r) => r.agent === "ChildA" && r.parent === "Main")).toHaveLength(1);
  expect(all.filter((r) => r.agent === undefined && r.parent === undefined)).toHaveLength(1);
 }
});

test.each(["block", "ask"])("a subagent dispatch-only %s suppresses the inherited step", async (action) => {
 writeFileSync(join(home, "pflow.md"), "---\nflow: 1\nstart: parent\n---\n## facts\nx: ok\n## work\nwhen: x=?\nact: command~^verify$\nok: => x=ok\nVerify.\n## done\nwhen: x=ok\nterminal: done\nDone.\n");
 writeFileSync(join(home, "guard.md"), `---\non: prompt\nmatch: ^hold$\nwhen: flow:user/pflow#work\ndo: ${action}\n---\nHold.\n`);
 const c = makePi(repo, { branch: [{ type: "session_init", task: "Work.\nreflex-bind: flow=user/pflow" }] });
 c.ctx.agent = { kind: "sub", id: "ChildA", name: "task", depth: 1, parentId: "Main" };
 reflex(c.pi);
 await c.emit("session_start", {});
 expect(await c.emit("before_agent_start", { prompt: "hold", systemPrompt: "" })).toBeUndefined();
 expect(c.aborts()).toBe(action === "block" ? 1 : 0);
 expect(ofKind("flow").filter(r => r.event === "step")).toEqual([]);
 expect(ofKind("fired")).toContainEqual(expect.objectContaining({ reflex: "guard", delivered: false }));
 expect(await c.emit("before_agent_start", { prompt: "go", systemPrompt: "" })).toEqual({
  message: { customType: "reflex", display: false, content: 'Flow pflow, step "work": Verify.' },
 });
});

test("a content~ rule blocks a main-session task dispatch by its task text, and the row logs no content (#261)", async () => {
 writeFileSync(join(home, "dispatch.md"), "---\non: tool\nmatch: content~NEEDLE\ndo: block\n---\nNo needles.\n");
 expect(await (await main()).emit("tool_call", { toolName: "task", input: { context: "x", tasks: [{ name: "A", task: "NEEDLE" }] } }))
  .toEqual({ block: true, reason: "No needles.\n— reflex user/dispatch" });
 const tool = ofKind("tool");
 expect(tool).toHaveLength(1);
 expect("content" in tool[0]!).toBe(false);
});

test("when: sub flow runs in child with ok:/fail:/ttl:/outside~/when: flow:, stamps agent/parent on flow rows, skips session/end/stop/prompt rows, and never runs in main", async () => {
 writeFileSync(join(home, "sub-flow.md"), [
  "---",
  "flow: 1",
  "start: tool tool~^edit$",
  "when: sub",
  "ttl: 2t",
  "---",
  "## facts",
  "linted: ok | bad",
  "shipped: yes",
  "",
  "## check",
  "when: linted=?|bad",
  "act: tool~^bash$,command~^pytest\\b",
  "ok: => linted=ok",
  "fail: text~FAIL => linted=bad",
  "Run pytest.",
  "",
  "## ship",
  "when: linted=ok, shipped=?",
  "act: tool~^bash$,command~^ship$",
  "ok: => shipped=yes",
  "Run ship.",
  "",
  "## fin",
  "when: shipped=yes",
  "terminal: done",
  "Done.",
 ].join("\n"));
 writeFileSync(join(home, "main-only.md"), "---\nflow: 1\nstart: tool command~^main-go$\n---\n## facts\nx: ok\n## work\nwhen: x=?\nact: command~^main-work$\nok: => x=ok\nWork.\n## fin\nwhen: x=ok\nterminal: done\nDone.\n");
 writeFileSync(join(home, "sub-gate.md"), "---\non: tool\nmatch: tool~^write$\nwhen: sub, flow:user/sub-flow#check\ndo: block\n---\nBlocked during check.\n");
 writeFileSync(join(home, "prompt-rule.md"), "---\non: prompt\nmatch: .*\ndo: inject\n---\nMain prompt only.\n");

 // Main never activates when: sub flow
 const m = await main();
 expect(await m.emit("tool_call", { toolName: "edit", input: { path: "a.ts" } })).toBeUndefined();
 expect(await m.emit("tool_call", { toolName: "write", input: { path: "b.ts" } })).toBeUndefined();

 // Child runs when: sub flow, never activates main-only flow, never evaluates on: prompt rules
 const c = makePi(repo, { branch: [{ type: "session_init", task: "Work.\nreflex-bind: write=/allowed" } as BranchEntry] });
 c.ctx.agent = { kind: "sub", id: "ChildFlow", name: "task", depth: 1, parentId: "MainFlow" };
 reflex(c.pi);
 await c.emit("session_start", {});
 expect(await c.emit("before_agent_start", { prompt: "hi", systemPrompt: "" })).toBeUndefined();
 expect(await c.emit("tool_call", { toolName: "bash", toolCallId: "c0", input: { command: "main-go" } })).toBeUndefined();
 await c.emit("tool_result", { toolName: "bash", toolCallId: "c0", content: [{ type: "text", text: "ok" }], isError: false });
 // Main-only flow did not activate: main-work is not enforced
 expect(await c.emit("tool_call", { toolName: "bash", toolCallId: "c0b", input: { command: "other" } })).toBeUndefined();

 const startRes = await c.emit("tool_call", { toolName: "edit", toolCallId: "c1", input: { path: "/allowed/a.ts" } });
 expect(startRes).toMatchObject({ additionalContext: expect.stringContaining('step "check"') });
 await c.emit("tool_result", { toolName: "edit", toolCallId: "c1", content: [{ type: "text", text: "ok" }], isError: false });

 // when: flow: gates inside subagent
 expect(await c.emit("tool_call", { toolName: "write", toolCallId: "c2", input: { path: "/allowed/b.ts" } })).toEqual({
  block: true,
  reason: "Blocked during check.\n— reflex user/sub-gate",
 });

 // fail: keeps at check; ok: moves to ship
 await c.emit("tool_call", { toolName: "bash", toolCallId: "c3", input: { command: "pytest -q" } });
 await c.emit("tool_result", { toolName: "bash", toolCallId: "c3", content: [{ type: "text", text: "FAIL" }], isError: true });
 await c.emit("tool_call", { toolName: "bash", toolCallId: "c4", input: { command: "pytest -q" } });
 const stepShip = await c.emit("tool_result", { toolName: "bash", toolCallId: "c4", content: [{ type: "text", text: "ok" }], isError: false });
 expect(stepShip).toMatchObject({ additionalContext: expect.stringContaining('step "ship"') });

 // 2 more tool calls expire linted (ttl: 2t) -> back to check!
 await c.emit("tool_call", { toolName: "read", toolCallId: "c5", input: { path: "/allowed/a.ts" } });
 await c.emit("tool_result", { toolName: "read", toolCallId: "c5", content: [{ type: "text", text: "x" }], isError: false });
 await c.emit("tool_call", { toolName: "read", toolCallId: "c6", input: { path: "/allowed/a.ts" } });
 await c.emit("tool_result", { toolName: "read", toolCallId: "c6", content: [{ type: "text", text: "x" }], isError: false });
 expect(await c.emit("tool_call", { toolName: "bash", toolCallId: "c7", input: { command: "ship" } })).toMatchObject({ block: true });

 // Complete without session_stop
 await c.emit("tool_call", { toolName: "bash", toolCallId: "c8", input: { command: "pytest -q" } });
 await c.emit("tool_result", { toolName: "bash", toolCallId: "c8", content: [{ type: "text", text: "ok" }], isError: false });
 await c.emit("tool_call", { toolName: "bash", toolCallId: "c9", input: { command: "ship" } });
 const finRes = await c.emit("tool_result", { toolName: "bash", toolCallId: "c9", content: [{ type: "text", text: "ok" }], isError: false });
 expect(finRes).toMatchObject({ additionalContext: expect.stringContaining('step "fin"') });
 expect(await c.emit("session_stop", { text: "done" })).toBeUndefined();
 await c.emit("session_shutdown", {});

 const all = rows();
 expect(all.filter((r) => r.kind === "prompt")).toHaveLength(0);
 expect(all.filter((r) => r.kind === "stop")).toHaveLength(0);
 expect(all.filter((r) => r.kind === "session")).toHaveLength(1); // main only
 expect(all.filter((r) => r.kind === "end")).toHaveLength(0);
 const subFlowRows = all.filter((r): r is Extract<LogRow, { kind: "flow" }> => r.kind === "flow" && r.agent === "ChildFlow");
 expect(subFlowRows.length).toBeGreaterThan(0);
 for (const row of subFlowRows) {
  expect(row.parent).toBe("MainFlow");
  expect(() => checkRow(row)).not.toThrow();
 }
});

test("inherited start: prompt flow never re-enters mid-flow, after tool_call stepText(), or restarts after done", async () => {
 writeFileSync(
  join(home, "pflow.md"),
  [
   "---",
   "flow: 1",
   "start: prompt text~.*",
   "---",
   "## facts",
   "a: ok",
   "b: ok",
   "",
   "## s1",
   "when: a=?",
   "act: command~^step1$",
   "ok: => a=ok",
   "Do step1.",
   "",
   "## s2",
   "when: a=ok, b=?",
   "act: command~^step2$",
   "ok: => b=ok",
   "Do step2.",
   "",
   "## fin",
   "when: b=ok",
   "terminal: done",
   "Done.",
  ].join("\n"),
 );

 // (a) tool_call runs stepText() before first before_agent_start -> no re-entry on subsequent prompt
 let rtA!: FlowRuntime;
 const cA = makePi(repo, { branch: [{ type: "session_init", task: "Work.\nreflex-bind: flow=user/pflow" } as BranchEntry] });
 cA.ctx.agent = { kind: "sub", id: "SubA", name: "task", depth: 1, parentId: "Main" };
 createReflexExtension({ observe: (_s, f) => { rtA = f; } })(cA.pi);
 await cA.emit("session_start", {});
 const genA = rtA.snapshot()[0]!.run.gen;

 const toolFirst = await cA.emit("tool_call", { toolName: "bash", toolCallId: "a0", input: { command: "ls" } });
 expect(toolFirst).toEqual({ additionalContext: 'Flow pflow, step "s1": Do step1.' });
 await cA.emit("tool_result", { toolName: "bash", toolCallId: "a0", content: [{ type: "text", text: "ok" }], isError: false });
 expect(await cA.emit("before_agent_start", { prompt: "Turn 1", systemPrompt: "" })).toBeUndefined();
 expect(rtA.snapshot()[0]!.run.gen).toBe(genA);
 expect(rtA.activeFlows({ event: "prompt", fields: { text: "Turn 1" } })).toEqual([{ key: "user/pflow", step: "s1" }]);

 // (b) Turn 2 mid-flow after fact updates preserves facts & gen, no reentry
 // (c) Turn 3 after terminal: done keeps active === false, no restart, no step injection
 let rtB!: FlowRuntime;
 const cB = makePi(repo, { branch: [{ type: "session_init", task: "Work.\nreflex-bind: flow=user/pflow" } as BranchEntry] });
 cB.ctx.agent = { kind: "sub", id: "SubB", name: "task", depth: 1, parentId: "Main" };
 createReflexExtension({ observe: (_s, f) => { rtB = f; } })(cB.pi);
 await cB.emit("session_start", {});
 const genB = rtB.snapshot()[0]!.run.gen;

 expect(await cB.emit("before_agent_start", { prompt: "Turn 1", systemPrompt: "" })).toEqual({
  message: { customType: "reflex", content: 'Flow pflow, step "s1": Do step1.', display: false },
 });
 await cB.emit("tool_call", { toolName: "bash", toolCallId: "b1", input: { command: "step1" } });
 const step2Res = await cB.emit("tool_result", { toolName: "bash", toolCallId: "b1", content: [{ type: "text", text: "ok" }], isError: false });
 expect(step2Res).toEqual({ additionalContext: 'Flow pflow, step "s2": Do step2.' });

 // Turn 2 mid-flow
 expect(await cB.emit("before_agent_start", { prompt: "Turn 2", systemPrompt: "" })).toBeUndefined();
 expect(rtB.snapshot()[0]!.run.gen).toBe(genB);
 expect(rtB.snapshot()[0]!.run.facts.a?.v).toBe("ok");
 expect(rtB.activeFlows({ event: "prompt", fields: { text: "Turn 2" } })).toEqual([{ key: "user/pflow", step: "s2" }]);

 // Complete flow
 await cB.emit("tool_call", { toolName: "bash", toolCallId: "b2", input: { command: "step2" } });
 const finRes = await cB.emit("tool_result", { toolName: "bash", toolCallId: "b2", content: [{ type: "text", text: "ok" }], isError: false });
 expect(finRes).toEqual({ additionalContext: 'Flow pflow, step "fin": Done.' });
 expect(rtB.snapshot()[0]!.run.active).toBe(false);

 // Turn 3 after done
 expect(await cB.emit("before_agent_start", { prompt: "Turn 3", systemPrompt: "" })).toBeUndefined();
 expect(rtB.snapshot()[0]!.run.active).toBe(false);
 expect(rtB.snapshot()[0]!.run.gen).toBe(genB);
 expect(rtB.activeFlows({ event: "prompt", fields: { text: "Turn 3" } })).toEqual([]);
 const flowLogs = ofKind("flow").filter((r) => r.agent === "SubB");
 expect(flowLogs.filter((r) => r.event === "start")).toHaveLength(1);
 expect(flowLogs.filter((r) => r.event === "reentry")).toHaveLength(0);
});

test("guardTool skips terminal: done steps while another OMP call is inFlight()", async () => {
 writeFileSync(
  join(home, "sub-fix.md"),
  [
   "---",
   "flow: 1",
   "start: tool tool~^edit$",
   "when: sub",
   "---",
   "## facts",
   "fixed: ok",
   "",
   "## repair",
   "when: fixed=?",
   "act: command~^repair$",
   "ok: => fixed=ok",
   "Run repair.",
   "",
   "## fin",
   "when: fixed=ok",
   "terminal: done",
   "Done.",
  ].join("\n"),
 );
 const c = await child();
 await c.emit("tool_call", { toolName: "edit", toolCallId: "e1", input: { path: "a.ts" } });
 await c.emit("tool_result", { toolName: "edit", toolCallId: "e1", content: [{ type: "text", text: "ok" }], isError: false });

 // Two parallel calls: r0 stays inFlight while p1 completes the flow to terminal: done
 expect(await c.emit("tool_call", { toolName: "bash", toolCallId: "r0", input: { command: "ls" } })).toBeUndefined();
 expect(await c.emit("tool_call", { toolName: "bash", toolCallId: "p1", input: { command: "repair" } })).toBeUndefined();
 // p1 completes to `fin` (terminal: done), but r0 is still inFlight so stepText() is deferred
 expect(await c.emit("tool_result", { toolName: "bash", toolCallId: "p1", content: [{ type: "text", text: "ok" }], isError: false })).toBeUndefined();

 // A subsequent call matching repair's act: before r0 completes must NOT be falsely blocked at step "fin";
 // tool_call admits it and delivers the pending "fin" step text.
 expect(await c.emit("tool_call", { toolName: "bash", toolCallId: "p2", input: { command: "repair" } })).toEqual({
  additionalContext: 'Flow sub-fix, step "fin": Done.',
 });
 await c.emit("tool_result", { toolName: "bash", toolCallId: "p2", content: [{ type: "text", text: "ok" }], isError: false });
 // Last inFlight call finishes (fin was already delivered above)
 expect(await c.emit("tool_result", { toolName: "bash", toolCallId: "r0", content: [{ type: "text", text: "ok" }], isError: false })).toBeUndefined();
});

test("paused subagent beforeAgentStart advances flowRt bookkeeping without delivering", async () => {
 writeFileSync(
  join(home, "pflow-paused.md"),
  [
   "---",
   "flow: 1",
   "start: prompt text~.*",
   "---",
   "## facts",
   "x: ok",
   "",
   "## s1",
   "when: x=?",
   "act: command~^step1$",
   "ok: => x=ok",
   "Step 1.",
   "",
   "## fin",
   "when: x=ok",
   "terminal: done",
   "Done.",
  ].join("\n"),
 );
 let rt!: FlowRuntime;
 const c = makePi(repo, {
  branch: [
   { type: "session_init", task: "Work.\nreflex-bind: flow=user/pflow-paused" } as BranchEntry,
   { type: "custom", customType: "dev.reflex.pause", data: { version: 1, paused: true } } as BranchEntry,
  ],
 });
 c.ctx.agent = { kind: "sub", id: "SubPaused", name: "task", depth: 1, parentId: "Main" };
 createReflexExtension({ observe: (_s, f) => { rt = f; } })(c.pi);
 await c.emit("session_start", {});

 expect(await c.emit("before_agent_start", { prompt: "go", systemPrompt: "" })).toBeUndefined();
 expect(rt.snapshot()[0]!.run.injected).toBe("s1");
 const flowLogs = ofKind("flow").filter((r) => r.agent === "SubPaused");
 expect(flowLogs.filter((r) => r.event === "step")).toEqual([
  expect.objectContaining({ flow: "user/pflow-paused", step: "s1", delivered: false }),
 ]);
 expect(c.messages).toEqual([]);
});

test("inherited flow with step.run without force: fails consistently in subagents without pushing child or injecting run step", async () => {
 writeFileSync(
  join(home, "child.md"),
  "---\nflow: 1\nstart: parent\n---\n## facts\nx: ok\n## work\nwhen: x=?\nact: command~^child$\nok: => x=ok\nChild.\n## fin\nwhen: x=ok\nterminal: done\nDone.\n",
 );
 writeFileSync(
  join(home, "dir-noforce.md"),
  "---\nflow: 1\nstart: parent\n---\n## facts\n## delegate\nwhen: child=?\nrun: user/child\nDelegate.\n## fin\nwhen: child!=?\nterminal: done\nDone.\n",
 );
 let rt!: FlowRuntime;
 const c = makePi(repo, { branch: [{ type: "session_init", task: "Work.\nreflex-bind: flow=user/dir-noforce" } as BranchEntry] });
 c.ctx.agent = { kind: "sub", id: "SubDir", name: "task", depth: 1, parentId: "Main" };
 createReflexExtension({ observe: (_s, f) => { rt = f; } })(c.pi);
 await c.emit("session_start", {});

 expect(await c.emit("before_agent_start", { prompt: "go", systemPrompt: "" })).toBeUndefined();
 expect(rt.snapshot()[0]!.run.active).toBe(false);
 expect(rt.snapshot()[0]!.stack?.disposition).toBe("Fail");
 expect(rt.activeFlows()).toEqual([]);
 const flowLogs = ofKind("flow").filter((r) => r.agent === "SubDir");
 expect(flowLogs.some((r) => r.event === "stuck" && r.reason === "subagents cannot push child flows")).toBe(true);
 expect(c.entries().some((e) => e.customType === "dev.reflex.flowstuck")).toBe(true);
});

test("parameterized child flow executes and survives branch restore across session_branch", async () => {
 writeFileSync(
  join(home, "param-child.md"),
  "---\nflow: 1\nstart: parent\nparams: cmd\n---\n## facts\nok: yes\n## run\nwhen: ok=?\nact: cmd \"{{cmd}}\"\nok: => ok=yes\nRun {{cmd}}.\n## done\nwhen: ok=yes\nterminal: done\nDone.\n",
 );
 writeFileSync(
  join(home, "param-parent.md"),
  "---\nflow: 1\nstart: prompt text~^go-branch$\n---\n## facts\n## call\nwhen: param-child=?\nrun: user/param-child(cmd=\"pnpm test\")\nCall.\n## done\nwhen: param-child=done\nterminal: done\nDone.\n",
 );
 const c = makePi(repo);
 createReflexExtension()(c.pi);
 await c.emit("session_start", {});

 const startMsg = await c.emit("before_agent_start", { prompt: "go-branch", systemPrompt: "" });
 expect(startMsg).toEqual({ message: { customType: "reflex", content: 'Flow param-child, step "run": Run pnpm test.', display: false } });

 // Branch after push, retaining snapshot on branch: wrong command ignored, right command completes child + parent
 const pushEntry = c.entries().at(-1)!.id!;
 await c.forkAfter(pushEntry);

 expect(await c.emit("tool_call", { toolName: "bash", toolCallId: "c1", input: { command: "pnpm lint" } })).toBeUndefined();
 await c.emit("tool_result", { toolName: "bash", toolCallId: "c1", content: [{ type: "text", text: "ok" }], isError: false });
 expect(await c.emit("session_stop", { text: "done" })).toMatchObject({ decision: "block" });

 expect(await c.emit("tool_call", { toolName: "bash", toolCallId: "c2", input: { command: "pnpm test" } })).toBeUndefined();
 await c.emit("tool_result", { toolName: "bash", toolCallId: "c2", content: [{ type: "text", text: "ok" }], isError: false });
 expect(await c.emit("session_stop", { text: "done" })).toBeUndefined();
});
