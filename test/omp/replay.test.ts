import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReflexExtension } from "../../src/omp/index.ts";
import type { FlowRuntime } from "../../src/runtime/index.ts";
import type { SessionState } from "../../src/omp/state.ts";
import type { FlowSnapshot, LogRow } from "../../src/types.ts";
import { makePi, type BranchEntry } from "./fake-host.ts";

const FLOW = `---
flow: 1
start: prompt text~START
---
## facts
from: command~^(probe|publish)$
ready: yes
done: yes

## probe
when: ready=?
act: command~^probe$
sets: ready
recap: Probe again.
Probe in full.

## publish
when: ready=yes, done=?
act: command~^publish$
sets: done
Publish in full.

## finished
when: ready=yes, done=yes
terminal: done
Done.
`;
let home = "";
let repo = "";
let oldHome: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "reflex-replay-home-"));
  repo = mkdtempSync(join(tmpdir(), "reflex-replay-repo-"));
  oldHome = process.env.REFLEX_HOME;
  process.env.REFLEX_HOME = home;
});
afterEach(() => {
  if (oldHome === undefined) delete process.env.REFLEX_HOME;
  else process.env.REFLEX_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

function rule(name: string, frontmatter: string, body: string): void {
  writeFileSync(join(home, `${name}.md`), `---\n${frontmatter}\n---\n${body}\n`);
}
async function binding(branch: BranchEntry[] = []) {
  const h = makePi(repo, { branch });
  let state!: SessionState;
  let flows!: FlowRuntime;
  let clock = 1_800_000_000_000;
  let generation = 0;
  createReflexExtension({
    now: () => clock,
    runId: () => `generation-${++generation}`,
    observe: (s, f) => { state = s; flows = f; },
  })(h.pi);
  await h.emit("session_start", {});
  let serial = 0;
  return {
    ...h, state, flows,
    tick: (ms: number) => { clock += ms; },
    prompt: (text = "START") => h.emit("before_agent_start", { prompt: text, systemPrompt: "" }),
    stop: () => h.emit("session_stop", { text: "Finished." }),
    command: (arg: string) => h.command()!.handler(arg, h.ctx),
    call: async (command: string) => {
      const id = `call-${++serial}`;
      h.append({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] } });
      return { id, reply: await h.emit("tool_call", { toolName: "bash", toolCallId: id, input: { command } }) };
    },
    result: (id: string, text: string, isError = false) => h.emit("tool_result", { toolName: "bash", toolCallId: id, isError, content: [{ type: "text", text }] }),
    durable: () => ({ flows: flows.snapshot(), spent: [...state.spent].sort(), toolCalls: state.sessionToolCalls, sessionTools: [...state.sessionTools], paused: state.paused }),
  };
}
const logged = (): LogRow[] => readdirSync(join(home, "log")).flatMap(file => readFileSync(join(home, "log", file), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as LogRow));

// Journal ancestry and model context are deliberately different host surfaces.
describe("OMP durable replay (R7)", () => {
  test("fake journal forks retain ancestors and compaction shrinks only model context", async () => {
    const h = makePi(repo);
    const first = h.append({ type: "message", message: { role: "user", content: "one" } });
    const second = h.append({ type: "custom", customType: "example", data: { value: 2 } });
    expect(second.parentId).toBe(first.id);
    const parent = h.entries();
    await h.forkAfter(second.id!, "fork-session");
    expect(h.ctx.sessionManager.getSessionId()).toBe("fork-session");
    await h.compact();
    expect(h.entries().slice(0, 2)).toEqual(parent);
    expect(h.entries()).toHaveLength(3);
    expect(h.modelEntries()).toHaveLength(1);
    await h.branchBefore(second.id!);
    expect(h.entries()).toEqual([first]);
    h.useBranch(parent);
    expect(h.entries()).toEqual(parent);
  });

  test("pause is idempotent custom journal state inherited by forks and fresh factories", async () => {
    const h = await binding();
    const boundary = h.append({ type: "message", message: { role: "user", content: "pause" } });
    await h.command("pause");
    await h.command("pause");
    const paused = h.entries();
    expect(paused.filter(e => e.customType === "dev.reflex.pause")).toMatchObject([{ type: "custom", data: { version: 1, paused: true } }]);
    expect(h.messages).toEqual([]);
    await h.forkAfter(paused.at(-1)!.id!);
    expect(h.state.paused).toBe(true);
    await h.compact();
    const fresh = await binding(h.entries());
    expect(fresh.state.paused).toBe(true);
    await fresh.command("resume");
    await fresh.command("resume");
    expect(fresh.entries().filter(e => e.customType === "dev.reflex.pause")).toHaveLength(2);
    expect(fresh.state.paused).toBe(false);
    await h.branchBefore(boundary.id!);
    expect(h.state.paused).toBe(false);
    h.useBranch(paused);
    await h.emit("session_tree", {});
    expect(h.state.paused).toBe(true);
    h.useBranch([]);
    await h.emit("session_switch", {});
    expect(h.state.paused).toBe(false);
  });

  test("malformed pause rows never override the last valid pause", async () => {
    const h = await binding();
    await h.command("pause");
    for (const data of [null, {}, { version: 2, paused: false }, { version: 1, paused: "false" }, { paused: false }]) {
      h.append({ type: "custom", customType: "dev.reflex.pause", data });
    }
    await h.emit("session_tree", {});
    expect(h.state.paused).toBe(true);
    h.append({ type: "custom", customType: "dev.reflex.pause", data: { version: 1, paused: false } });
    await h.emit("session_branch", { reason: "fork" });
    expect(h.state.paused).toBe(false);
  });

  test("pause append failures stay live-safe and cannot acknowledge a durable resume", async () => {
    rule("guard", "on: tool\nmatch: command~danger\ndo: block", "NO");
    const h = await binding();
    h.pi.appendEntry = () => { throw new Error("disk unavailable"); };
    await h.command("pause");
    expect(h.state.paused).toBe(true);
    expect((await h.call("danger")).reply).toBeUndefined();
    expect(h.entries().filter(e => e.customType === "dev.reflex.pause")).toEqual([]);
    expect(h.notifies.at(-1)).toMatch(/persist|save|fail/i);
    await h.command("resume");
    expect(h.state.paused).toBe(true);
    expect(h.notifies.at(-1)).toMatch(/persist|save|fail/i);
    expect((await h.call("danger")).reply).toBeUndefined();
  });

  test("branch-before drops spends and blocked attempts; fork-after keeps both without unioning limbs", async () => {
    rule("once", "on: tool\nmatch: command~alpha\ndo: inject\nonce: session", "ALPHA");
    rule("guard", "on: tool\nmatch: command~beta\ndo: block", "NO");
    const h = await binding();
    const boundary = h.append({ type: "message", message: { role: "user", content: "deliver" } });
    expect((await h.call("alpha")).reply).toMatchObject({ additionalContext: expect.stringContaining("ALPHA") });
    expect((await h.call("beta")).reply).toMatchObject({ block: true });
    const parent = h.entries();
    const durable = h.durable();
    expect(durable.toolCalls).toBe(2);
    expect(durable.sessionTools).toEqual(["bash alpha", "bash beta"]);
    expect(durable.spent).toEqual([join(home, "once.md").replace(/\\/g, "/")]); // spend keys are "/"-normalized
    await h.forkAfter(parent.at(-1)!.id!);
    expect(h.durable()).toEqual(durable);
    await h.compact();
    expect(h.durable()).toEqual(durable);
    await h.branchBefore(boundary.id!);
    expect(h.durable()).toMatchObject({ spent: [], toolCalls: 0, sessionTools: [] });
    await h.call("other limb");
    expect(h.state.spent.size).toBe(0);
    h.useBranch(parent);
    await h.emit("session_tree", {});
    expect(h.durable()).toEqual(durable);
  });

  test("legacy hash spends and ordered assistant tool blocks survive compacted model context", async () => {
    const h = await binding([
      { type: "custom", customType: "dev.reflex.spent", data: { hash: "legacy-hash" } },
      { type: "message", message: { role: "assistant", content: [
        { type: "toolCall", name: "read", arguments: { path: "a.ts" } },
        { type: "text", text: "not a call" },
        { type: "toolCall", name: "bash", arguments: { command: "build" } },
      ] } },
    ]);
    const durable = h.durable();
    expect(durable).toMatchObject({ spent: ["legacy-hash"], toolCalls: 2, sessionTools: ["read a.ts", "bash build"] });
    await h.compact();
    await h.compact();
    expect(h.modelEntries()).toHaveLength(1);
    expect(h.durable()).toEqual(durable);
    expect((await binding(h.entries())).durable()).toEqual(durable);
  });

  test("compaction does not rearm once-turn delivery or stop continuation allowance", async () => {
    rule("turn", "on: tool\nmatch: command~alpha\ndo: inject", "TURN");
    rule("stop", "on: stop\nmatch: text~Finished\ndo: inject", "CONTINUE");
    const h = await binding();
    expect((await h.call("alpha")).reply).toMatchObject({ additionalContext: expect.stringContaining("TURN") });
    expect(await h.stop()).toMatchObject({ continue: true });
    const spends = [...h.state.spentTurn];
    await h.compact();
    await h.compact();
    expect([...h.state.spentTurn]).toEqual(spends);
    expect(h.state.stopInjectedThisTurn).toBe(true);
    expect((await h.call("alpha")).reply).toBeUndefined();
    expect(await h.stop()).toBeUndefined();
    const restarted = await binding(h.entries());
    expect((await restarted.call("alpha")).reply).toMatchObject({ additionalContext: expect.stringContaining("TURN") });
    expect(await restarted.stop()).toMatchObject({ continue: true });
  });

  test("before-compaction alone is a paused no-op and completed compaction uses the new branch", async () => {
    rule("turn", "on: tool\nmatch: command~alpha\ndo: inject", "TURN");
    const h = await binding();
    await h.call("alpha");
    await h.command("pause");
    const durable = h.durable();
    const turn = [...h.state.spentTurn];
    const history = h.entries();
    const messages = [...h.messages];
    let reads = 0;
    h.ctx.sessionManager.getBranch = () => { reads++; return history; };
    expect(await h.emit("session_before_compact", {})).toBeUndefined();
    expect(reads).toBe(1);
    expect(h.durable()).toEqual(durable);
    expect([...h.state.spentTurn]).toEqual(turn);
    expect(h.entries()).toEqual(history);
    expect(h.messages).toEqual(messages);
    h.ctx.sessionManager.getBranch = () => [];
    expect(await h.emit("session_compact", {})).toBeUndefined();
    expect(h.durable()).toMatchObject({ spent: [], toolCalls: 0, sessionTools: [], paused: false });
    expect([...h.state.spentTurn]).toEqual(turn);
  });

  test.each(["session_branch", "session_tree", "session_compact", "session_switch"])("throwing reads at %s preserve current durable safety state", async event => {
    writeFileSync(join(home, "f.md"), FLOW);
    rule("once", "on: tool\nmatch: command~alpha\ndo: inject\nonce: session", "ONCE");
    const h = await binding();
    await h.prompt();
    await h.call("alpha");
    await h.stop();
    await h.command("pause");
    const durable = h.durable();
    h.ctx.sessionManager.getBranch = () => { throw new Error("journal unavailable"); };
    expect(await h.emit(event, {})).toBeUndefined();
    expect(h.durable()).toEqual(durable);
  });

  test("one changing branch read feeds pause, flow, spend and call reducers together", async () => {
    writeFileSync(join(home, "f.md"), FLOW);
    const h = await binding();
    await h.prompt();
    await h.command("pause");
    await h.call("probe");
    const selected = h.entries();
    const expected = h.durable();
    let reads = 0;
    h.ctx.sessionManager.getBranch = () => ++reads === 1 ? selected : [];
    await h.emit("session_compact", {});
    expect(reads).toBe(1);
    expect(h.durable()).toEqual(expected);
  });

  test("compaction retains exact run fields, two stop blocks, error digest and exhausted brake", async () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "f.md"), FLOW);
    writeFileSync(join(home, "config.json"), JSON.stringify({ maxStopBlocks: 2, flowStuckAfter: 10 }));
    const h = await binding();
    await h.prompt();
    const call = await h.call("probe");
    await h.result(call.id, "HTTP 422", true);
    expect(await h.stop()).toMatchObject({ decision: "block" });
    expect(await h.stop()).toMatchObject({ decision: "block" });
    const twoBlocks = h.flows.snapshot();
    expect(twoBlocks[0]!.run).toMatchObject({ blocks: 2, err: expect.stringMatching(/^[0-9a-f]{12}$/), seen: ["probe"] });
    const legacy: FlowSnapshot = h.flows.snapshot()[0]!;
    legacy.run.seq = 7;
    h.append({ type: "custom", customType: "dev.reflex.flow", data: { ...legacy, run: { ...legacy.run, future: { additive: true } } } });
    await h.emit("session_tree", {});
    const persisted = h.flows.snapshot();
    expect(persisted[0]!.run).toMatchObject({ future: { additive: true } });
    await h.compact();
    expect(h.flows.snapshot()[0]!.run).toMatchObject({ future: { additive: true } });
    expect(h.flows.snapshot()).toEqual(persisted);
    expect(h.flows.snapshot()[0]!.run.seq).toBe(7);
    expect(await h.stop()).toBeUndefined();
    expect(h.flows.snapshot()[0]!.run.braked).toBe(true);
    const braked = h.durable();
    await h.compact();
    expect(h.durable()).toEqual(braked);
    expect(await h.stop()).toBeUndefined();
    expect(h.entries().filter(entry => entry.customType === "dev.reflex.flowstuck")).toHaveLength(1);
  });

  test.each(["2t", "1s"])("compaction preserves fact %s TTL baselines and recap history", async ttl => {
    writeFileSync(join(home, "f.md"), FLOW.replace("flow: 1", `flow: 1\nttl: ${ttl}`));
    const h = await binding();
    await h.prompt();
    const probe = await h.call("probe");
    await h.result(probe.id, "FACT ready=yes");
    const facts = structuredClone(h.flows.snapshot()[0]!.run.facts);
    if (ttl === "2t") {
      await h.call("ls");
      const expired = await h.call("pwd");
      expect(expired.reply).toMatchObject({ additionalContext: expect.stringContaining("Probe again.") });
    }
    else h.tick(1_001);
    const before = h.durable();
    await h.compact();
    expect(h.durable()).toEqual(before);
    expect(h.flows.snapshot()[0]!.run.facts).toEqual(facts);
    const recap = h.flows.stepText();
    if (ttl === "2t") expect(recap).toBe(""); // the expiring call already delivered the recap; compact must not rearm it
    else expect(recap).toContain("Probe again.");
    expect(recap).not.toContain("Probe in full.");
  });

  test("completed flows remain complete and summary FACT text never advances a waiting flow", async () => {
    writeFileSync(join(home, "f.md"), FLOW);
    const h = await binding();
    await h.prompt();
    await h.compact();
    expect(h.flows.snapshot()[0]!.run.facts.ready).toBeUndefined();
    const probe = await h.call("probe");
    await h.result(probe.id, "FACT ready=yes");
    const publish = await h.call("publish");
    await h.result(publish.id, "FACT done=yes");
    const done = h.durable();
    expect(done.flows[0]!.run.active).toBe(false);
    await h.compact();
    expect(h.durable()).toEqual(done);
    expect(await h.stop()).toBeUndefined();
    expect((await binding(h.entries())).durable()).toEqual(done);
  });

  test("a compacted generation change drops the original producer binding", async () => {
    writeFileSync(join(home, "f.md"), FLOW);
    const h = await binding();
    await h.prompt();
    const admitted = await h.call("probe");
    expect(h.flows.inFlight()).toBe(true);
    const replacement = h.flows.snapshot()[0]!;
    replacement.run.gen = "replacement-generation";
    h.append({ type: "custom", customType: "dev.reflex.flow", data: replacement });
    await h.compact();
    expect(h.flows.inFlight()).toBe(false);
    await h.result(admitted.id, "FACT ready=yes");
    expect(h.flows.snapshot()[0]!.run.facts.ready).toBeUndefined();
  });

  test("invalid latest snapshots cannot erase the last valid run during compaction", async () => {
    writeFileSync(join(home, "f.md"), FLOW);
    const h = await binding();
    await h.prompt();
    const valid = h.flows.snapshot()[0]!;
    for (const run of [null, {}, { ...valid.run, active: "yes" }, { ...valid.run, facts: { ready: { v: "yes", ts: "now", calls: 0 } } }]) {
      h.append({ type: "custom", customType: "dev.reflex.flow", data: { key: valid.key, run } });
    }
    await h.compact();
    expect(h.flows.snapshot()).toEqual([valid]);
  });

  test("compaction reconciles changed and vanished loaded flows without repeated discard records", async () => {
    writeFileSync(join(home, "f.md"), FLOW);
    const h = await binding();
    await h.prompt();
    writeFileSync(join(home, "f.md"), FLOW.replace("Probe in full.", "Changed probe."));
    await h.prompt("Refresh changed inventory.");
    await h.compact();
    expect(h.flows.snapshot()).toEqual([]);
    await h.compact();
    expect(logged().filter(row => row.kind === "flow" && row.event === "discard")).toHaveLength(1);
    await h.prompt();
    rmSync(join(home, "f.md"));
    await h.prompt("Reload vanished inventory.");
    await h.compact();
    expect(h.flows.snapshot()).toEqual([]);
    await h.compact();
    expect(logged().filter(row => row.kind === "flow" && row.event === "discard")).toHaveLength(2);
  });

  test("R1: prompt-started flow preserves work correlation on flow rows, respects pause, and enforces ttl: Nt parity", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ workPattern: "thread:(?<thread>[a-z0-9-]+)" }));
    writeFileSync(join(home, "gate.md"), `---
flow: 1
ttl: 2t
start: prompt text~^START
---
## facts
verified: yes

## verify
when: verified=?
act: command~^check$
ok: => verified=yes
Run check.

## ready
when: verified=yes
terminal: wait
owner: alice
Ready.
`);
    rule("warn-verify", "on: tool\nmatch: command~^ship$\nwhen: flow:user/gate#verify\ndo: block", "Verify first.");
    rule("ask-ready", "on: tool\nmatch: command~^ship$\nwhen: flow:user/gate#ready\ndo: ask", "Approve ship?");
    const h = await binding();
    const promptRes = await h.prompt("START thread:thr-42");
    expect(promptRes).toMatchObject({ message: { content: expect.stringContaining('step "verify"') } });
    // work correlation must stamp thread onto flow rows even when prompt previewed activeFlows
    const startFlowRow = logged().find(r => r.kind === "flow" && r.event === "start");
    expect(startFlowRow).toMatchObject({ flow: "user/gate", thread: "thr-42" });

    // Pause suppresses when: flow: block & inject delivery
    await h.command("pause");
    expect((await h.call("ship")).reply).toBeUndefined();
    await h.command("resume");

    // Verify step blocks `ship`
    expect((await h.call("ship")).reply).toMatchObject({ block: true, reason: expect.stringContaining("Verify first.") });
    const c1 = await h.call("check");
    expect(c1.reply).toBeUndefined();
    await h.result(c1.id, "ok");

    // Now at `ready`: `ask-ready` triggers (confirm returns false in fake-host -> blocks with ask reason)
    expect((await h.call("ship")).reply).toMatchObject({ block: true, reason: expect.stringContaining("Approve ship?") });
    // After 2 tool calls since `check` (verified=yes set at toolCalls=3 -> expires at toolCalls=5),
    // the 5th tool call is `ship` itself: ttl: 2t expires BEFORE resolve, so `warn-verify` fires again!
    expect((await h.call("ship")).reply).toMatchObject({ block: true, reason: expect.stringContaining("Verify first.") });
  });
});
