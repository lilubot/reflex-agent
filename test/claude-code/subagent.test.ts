// Claude Code subagent sessions: `when: sub` gating (#263), row identity fields (#262) and
// Task/Agent dispatch text as `content` (#261). In-process `runHook` with temp homes, like
// hook.test.ts; never the real ~/.reflex.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/claude-code/cli.ts";
import { runHook } from "../../src/claude-code/hook.ts";
import type { HookOutput } from "../../src/claude-code/hook.ts";
import { journalPath, readJournal } from "../../src/claude-code/journal.ts";
import { toolFields } from "../../src/claude-code/tools.ts";
import { checkRow } from "../../src/loop/log.ts";
import type { LogRow } from "../../src/types.ts";

const temps: string[] = [];
const temp = (tag: string) => {
 const d = mkdtempSync(join(tmpdir(), `reflex-cc-${tag}-`));
 temps.push(d);
 return d;
};
afterAll(() => {
 for (const t of temps) rmSync(t, { recursive: true, force: true });
});

let home = "";
let root = "";
beforeEach(() => {
 home = temp("home");
 root = temp("root");
});
const noGit = () => undefined;
const rule = (name: string, front: string, body: string) => {
 writeFileSync(join(home, name), `---\n${front}\n---\n${body}\n`);
};
const hook = async (event: string, extra: Record<string, unknown> = {}, session = "s1"): Promise<HookOutput | undefined> =>
 await runHook(event, JSON.stringify({ session_id: session, cwd: root, hook_event_name: event, transcript_path: "/dev/null", ...extra }), { home, git: noGit });
const rows = (): LogRow[] => {
 const dir = join(home, "log");
 if (!existsSync(dir)) return [];
 return readdirSync(dir).flatMap((n) => readFileSync(join(dir, n), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogRow));
};

describe("subagent sessions", () => {
 test("`when: sub` blocks a subagent tool call but never the main session's (#263)", async () => {
  rule("sub-bash.md", "on: tool\nmatch: tool~^bash$\nwhen: sub\ndo: block", "Subagents may not run bash.");
  expect(await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "m1" })).toBeUndefined();
  expect(await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "c1", agent_id: "ag1" })).toEqual({
   hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Subagents may not run bash.\n— reflex user/sub-bash" },
  });
 });

 test("subagent tool and fired rows carry `agent` (no `parent`); main rows carry neither (#262)", async () => {
  rule("hint.md", "on: tool\nmatch: tool~^bash$\ndo: inject", "Use the checklist.");
  await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "m1" });
  await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "c1", agent_id: "ag1" });
  const toolRows = rows().filter((r) => r.kind === "tool");
  expect(toolRows).toHaveLength(2);
  expect(toolRows[0]).not.toHaveProperty("agent");
  expect(toolRows[0]).not.toHaveProperty("parent");
  expect(toolRows[1]).toMatchObject({ agent: "ag1" });
  expect(toolRows[1]).not.toHaveProperty("parent");
  const firedRows = rows().filter((r) => r.kind === "fired");
  expect(firedRows).toHaveLength(2);
  expect(firedRows[0]).not.toHaveProperty("agent");
  expect(firedRows[0]).not.toHaveProperty("parent");
  expect(firedRows[1]).toMatchObject({ agent: "ag1" });
  expect(firedRows[1]).not.toHaveProperty("parent");
 });

 test("a Task dispatch's prompt is the `content` a content~ rule matches (#261)", async () => {
  expect(toolFields("Task", { prompt: "find it" })).toEqual({ tool: "Task", content: "find it" });
  expect(toolFields("Agent", { prompt: "find it" })).toEqual({ tool: "Agent", content: "find it" });
  expect(toolFields("Task", { description: "d" })).toEqual({ tool: "Task" }); // no prompt string: no content
  rule("no-needle.md", "on: tool\nmatch: content~NEEDLE\ndo: block", "Never dispatch that.");
  expect(await hook("PreToolUse", { tool_name: "Task", tool_input: { prompt: "go find the NEEDLE in the haystack" }, tool_use_id: "t1" })).toEqual({
   hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Never dispatch that.\n— reflex user/no-needle" },
  });
  expect(await hook("PreToolUse", { tool_name: "Task", tool_input: { prompt: "nothing to see" }, tool_use_id: "t2" })).toBeUndefined();
  expect(JSON.stringify(rows())).not.toContain("NEEDLE"); // content is never logged on rows
 });

 test("when: sub flow runs in isolated <session>:<agent_id> journal, stamps agent on flow rows, blocks main-only flows, and never sets outside", async () => {
  rule("sub-flow.md", "flow: 1\nstart: tool tool~^edit$\nwhen: sub\nttl: 2t", "## facts\nx: ok | bad\ny: ok\n\n## check\nwhen: x=?|bad\nact: tool~^bash$,command~^pytest\\b\nok: => x=ok\nfail: text~FAIL => x=bad\nRun pytest.\n\n## ship\nwhen: x=ok, y=?\nact: tool~^bash$,command~^ship$\nok: => y=ok\nRun ship.\n\n## fin\nwhen: y=ok\nterminal: done\nDone.");
  rule("main-tool.md", "flow: 1\nstart: tool tool~^bash$,command~^mtool$", "## facts\nm: ok\n## work\nwhen: m=?\nact: command~^mact$\nok: => m=ok\nRun mact.\n## fin\nwhen: m=ok\nterminal: done\nDone.");
  rule("main-result.md", "flow: 1\nstart: result tool~^bash$,text~MRES", "## facts\nr: ok\n## rwork\nwhen: r=?\nact: command~^ract$\nok: => r=ok\nRun ract.\n## fin\nwhen: r=ok\nterminal: done\nDone.");
  rule("sub-gate.md", "on: tool\nmatch: tool~^write$\nwhen: sub, flow:user/sub-flow#check\ndo: block", "Run pytest first.");
  rule("outside-rule.md", "on: tool\nmatch: outside~.\nwhen: sub\ndo: block", "Outside.");

  // Main does not activate when: sub flow
  expect(await hook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "a.ts" }, tool_use_id: "m1" })).toBeUndefined();

  // Subagent ag1 activates when: sub flow, never activates main-tool or main-result, never triggers outside~
  const startOut = await hook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "a.ts" }, tool_use_id: "c1", agent_id: "ag1" });
  expect(JSON.stringify(startOut)).toContain('step \\"check\\"');
  await hook("PostToolUse", { tool_name: "Edit", tool_input: {}, tool_use_id: "c1", agent_id: "ag1", tool_response: { filePath: "a.ts", type: "update" } });
  await hook("PostToolBatch", { tool_calls: [], agent_id: "ag1" });

  // Main-only flows never start in subagent
  expect(await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "mtool" }, tool_use_id: "c2", agent_id: "ag1" })).toBeUndefined();
  await hook("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "c2", agent_id: "ag1", tool_response: { stdout: "MRES", stderr: "" } });
  await hook("PostToolBatch", { tool_calls: [], agent_id: "ag1" });

  // Sibling ag2 has isolated journal: sub-gate does not block ag2
  expect(await hook("PreToolUse", { tool_name: "Write", tool_input: { file_path: "b.ts" }, tool_use_id: "s1", agent_id: "ag2" })).toBeUndefined();

  // ag1 IS gated by when: sub, flow:user/sub-flow#check
  expect(await hook("PreToolUse", { tool_name: "Write", tool_input: { file_path: "b.ts" }, tool_use_id: "c3", agent_id: "ag1" })).toEqual({
   hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Run pytest first.\n— reflex user/sub-gate" },
  });

  // ag1 advances via PostToolUseFailure (fail:) then PostToolUse (ok:) + PostToolBatch
  await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "pytest" }, tool_use_id: "c4", agent_id: "ag1" });
  await hook("PostToolUseFailure", { tool_name: "Bash", tool_input: {}, tool_use_id: "c4", agent_id: "ag1", error: "FAIL" });
  await hook("PostToolBatch", { tool_calls: [], agent_id: "ag1" });

  await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "pytest" }, tool_use_id: "c5", agent_id: "ag1" });
  await hook("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "c5", agent_id: "ag1", tool_response: { stdout: "ok", stderr: "" } });
  const batchShip = await hook("PostToolBatch", { tool_calls: [], agent_id: "ag1" });
  expect(JSON.stringify(batchShip)).toContain('step \\"ship\\"');

  // Complete flow without Stop
  await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "ship" }, tool_use_id: "c6", agent_id: "ag1" });
  await hook("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "c6", agent_id: "ag1", tool_response: { stdout: "shipped", stderr: "" } });
  const batchFin = await hook("PostToolBatch", { tool_calls: [], agent_id: "ag1" });
  expect(JSON.stringify(batchFin)).toContain('step \\"fin\\"');

  expect(await hook("Stop", { stop_hook_active: false, last_assistant_message: "done", agent_id: "ag1" })).toBeUndefined();
  expect(await hook("SessionEnd", { agent_id: "ag1" })).toBeUndefined();

  const all = rows();
  expect(all.filter((r) => r.kind === "session")).toHaveLength(1); // main m1 only; subagents write none
  expect(all.filter((r) => r.kind === "end" || r.kind === "stop")).toHaveLength(0);
  const flowRows = all.filter((r) => r.kind === "flow");
  expect(flowRows.length).toBeGreaterThan(0);
  expect(flowRows.every((r) => r.agent === "ag1" && r.session === "s1:ag1" && r.flow === "user/sub-flow")).toBe(true);
  for (const r of flowRows) expect(() => checkRow(r)).not.toThrow();
 });

 test("guardTool skips terminal: done steps in sequential CC batch Pre1 -> Post1(done) -> Pre2 before PostToolBatch", async () => {
  rule(
   "sub-fix.md",
   "flow: 1\nstart: tool tool~^edit$\nwhen: sub",
   "## facts\nfixed: ok\n\n## repair\nwhen: fixed=?\nact: tool~^bash$,command~^repair$\nok: => fixed=ok\nRun repair.\n\n## fin\nwhen: fixed=ok\nterminal: done\nDone.",
  );
  await hook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "a.ts" }, tool_use_id: "e1", agent_id: "ag-seq" });
  await hook("PostToolUse", { tool_name: "Edit", tool_input: {}, tool_use_id: "e1", agent_id: "ag-seq", tool_response: { filePath: "a.ts", type: "update" } });
  await hook("PostToolBatch", { tool_calls: [], agent_id: "ag-seq" });

  // Pre1 -> Post1 reaches terminal: done (`fin`), before PostToolBatch runs stepText()
  expect(await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "repair" }, tool_use_id: "c1", agent_id: "ag-seq" })).toBeUndefined();
  await hook("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "c1", agent_id: "ag-seq", tool_response: { stdout: "ok", stderr: "" } });

  // Pre2 arrives before PostToolBatch: must NOT be blocked at terminal: done step "fin"
  expect(await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "repair" }, tool_use_id: "c2", agent_id: "ag-seq" })).toBeUndefined();
  await hook("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "c2", agent_id: "ag-seq", tool_response: { stdout: "ok", stderr: "" } });

  const batchFin = await hook("PostToolBatch", { tool_calls: [], agent_id: "ag-seq" });
  expect(JSON.stringify(batchFin)).toContain('step \\"fin\\"');
 });

 test("fresh hooks restore a child's pending call; siblings are isolated and terminal delivery releases it", async () => {
  rule("sub-producer.md", "flow: 1\nstart: tool tool~^edit$\nwhen: sub",
   "## facts\nfrom: command~^pnpm test$\nchecked: yes\n\n## check\nwhen: checked=?\nact: command~^pnpm test$\nok: => checked=yes\nRun tests.\n\n## fin\nwhen: checked=yes\nterminal: done\nChecked.");
  const extra = { agent_id: "ag-pending" };
  await hook("PreToolUse", { ...extra, tool_name: "Edit", tool_input: { file_path: "src/a.ts" }, tool_use_id: "edit" });
  await hook("PostToolUse", { ...extra, tool_name: "Edit", tool_use_id: "edit", tool_response: {} });
  await hook("PostToolBatch", { ...extra, tool_calls: [] });
  const pre = (id: string, agent = extra.agent_id) =>
   hook("PreToolUse", { agent_id: agent, tool_name: "Bash", tool_input: { command: "pnpm test" }, tool_use_id: id });
  expect(await pre("first")).toBeUndefined();
  const session = journalPath(home, "s1:ag-pending");
  expect(readJournal(session)).toContainEqual(expect.objectContaining({
   customType: "dev.reflex.cc.bind", data: expect.objectContaining({ call: "first" }),
  }));
  expect(await pre("overlap")).toMatchObject({
   hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("fact-producing call in flight") },
  });
  expect(await pre("sibling", "ag-sibling")).toBeUndefined();
  await hook("PostToolUse", { ...extra, tool_name: "Bash", tool_use_id: "first", tool_response: { stdout: "ok" } });
  expect(await hook("PostToolBatch", { ...extra, tool_calls: [] })).toMatchObject({
   hookSpecificOutput: { additionalContext: 'Flow sub-producer, step "fin": Checked.' },
  });
  expect(readJournal(session)).toContainEqual(expect.objectContaining({
   customType: "dev.reflex.cc.unbind", data: { call: "first" },
  }));
  expect(await pre("after")).toBeUndefined();
 });

 test("reflex-cc status displays active when: sub subagent flows and persists isSub on CC.start", async () => {
  const packDir = join(home, "packs", "delegation-contract");
  mkdirSync(packDir, { recursive: true });
  const railPath = join(import.meta.dir, "..", "..", "packs", "delegation-contract", "subagent-verify-rail.md");
  writeFileSync(join(packDir, "subagent-verify-rail.md"), readFileSync(railPath, "utf8"), "utf8");

  const startOut = await hook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "a.ts" }, tool_use_id: "e1", agent_id: "ag1" }, "s-status");
  expect(JSON.stringify(startOut)).toContain('step \\"check\\"');
  await hook("PostToolUse", { tool_name: "Edit", tool_input: {}, tool_use_id: "e1", agent_id: "ag1", tool_response: { filePath: "a.ts", type: "update" } }, "s-status");
  await hook("PostToolBatch", { tool_calls: [], agent_id: "ag1" }, "s-status");

  const startEntry = readJournal(journalPath(home, "s-status:ag1")).find((e) => e.customType === "dev.reflex.cc.start");
  expect(startEntry?.data).toMatchObject({ writer: "s-status:ag1", isSub: true });

  const captureStatus = async (): Promise<{ code: number; stdout: string }> => {
   const prevEnv = process.env.REFLEX_HOME;
   const prevLog = console.log;
   const out: string[] = [];
   process.env.REFLEX_HOME = home;
   console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
   try {
    const code = await main(["status", root]);
    return { code, stdout: out.join("\n") };
   } finally {
    console.log = prevLog;
    if (prevEnv === undefined) delete process.env.REFLEX_HOME;
    else process.env.REFLEX_HOME = prevEnv;
   }
  };

  const activeStatus = await captureStatus();
  expect(activeStatus.code).toBe(0);
  expect(activeStatus.stdout).toContain("pack/subagent-verify-rail");
  expect(activeStatus.stdout).toContain("flow pack/subagent-verify-rail at check");

  // Legacy subagent journal lacking isSub on CC.start is still detected via persisted when: sub flow key
  const flowSnapshot = readJournal(journalPath(home, "s-status:ag1")).filter((e) => e.customType === "dev.reflex.flow").at(-1)!;
  writeFileSync(
   journalPath(home, "s-legacy:ag2"),
   [
    JSON.stringify({ type: "custom", customType: "dev.reflex.cc.project", data: { cwd: root, root } }),
    JSON.stringify({ type: "custom", customType: "dev.reflex.cc.start", data: { writer: "s-legacy:ag2" } }),
    JSON.stringify(flowSnapshot),
   ].join("\n") + "\n",
   "utf8",
  );
  const legacyStatus = await captureStatus();
  expect(legacyStatus.code).toBe(0);
  expect(legacyStatus.stdout.match(/flow pack\/subagent-verify-rail at check/g)).toHaveLength(2);

  // Completing ag1 clears its active flow from status while s-legacy:ag2 remains visible
  await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "bun test" }, tool_use_id: "b1", agent_id: "ag1" }, "s-status");
  await hook("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "b1", agent_id: "ag1", tool_response: { stdout: "ok", stderr: "" } }, "s-status");
  await hook("PostToolBatch", { tool_calls: [], agent_id: "ag1" }, "s-status");
  const afterDone = await captureStatus();
  expect(afterDone.code).toBe(0);
  expect(afterDone.stdout.match(/flow pack\/subagent-verify-rail at check/g)).toHaveLength(1);
 });
});
