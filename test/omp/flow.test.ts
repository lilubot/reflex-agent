// Flow runtime through the real adapter + fake host (SPEC §13): activation, fact intake,
// act guards, stop blocks, brakes, shadow, branch rebuild. Replays the #2499 incident.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import reflex, { createReflexExtension } from "../../src/omp/index.ts";
import { matcherHits, parseFlow } from "../../src/core/index.ts";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { LogRow } from "../../src/types.ts";
import { makePi } from "./fake-host.ts";

const GATE = readFileSync(join(import.meta.dir, "..", "..", "conformance", "flows", "pr-gate.md"), "utf8");
const BIN = "/Users/alice/.reflex/gatekeeper/bin/gate";
const CENSUS = `${BIN} census example-org/example-repo 2499`;
const JOURNAL = `${BIN} journal`;
const VERDICT = (w: string) => `python3 ~/.reflex/gatekeeper/scripts/post_verdict.py --repo example-org/example-repo --pr 2499 --verdict ${w}`;
const FACTS = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `FACT ${k}=${v}`).join("\n");
/** #2499 at 21:21: Linux green, provenance discharged, HOLD still the latest verdict. */
const CLEARED = { pr: "open", ci: "green", findings: "current", blocker: "none", verdict: "HOLD", doorbell: "none", journal: "current" };
const WAKE = "github-pr-gate example-org/example-repo#2499 2b63997d";

let home = "";
let repo = "";
let oldEnv: string | undefined;
let n = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "reflex-flow-home-"));
  repo = mkdtempSync(join(tmpdir(), "reflex-flow-repo-"));
  oldEnv = process.env.REFLEX_HOME;
  process.env.REFLEX_HOME = home;
});

afterEach(() => {
  if (oldEnv === undefined) delete process.env.REFLEX_HOME;
  else process.env.REFLEX_HOME = oldEnv;
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

async function setup(flow = GATE, opts: NonNullable<Parameters<typeof makePi>[1]> & { sub?: boolean } = {}, ext: (pi: ExtensionAPI) => void = reflex) {
  mkdirSync(join(home, "packs", "gatekeeper"), { recursive: true });
  writeFileSync(join(home, "packs", "gatekeeper", "pr-gate.md"), flow);
  const h = makePi(repo, opts);
  if (opts.sub) h.ctx.agent = { kind: "sub", id: "Worker", name: "task", depth: 1, parentId: "Main" };
  ext(h.pi);
  await h.emit("session_start", {});
  const tool = async (command: string) => {
    const id = `c${++n}`;
    h.append({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] } });
    return { id, r: await h.emit("tool_call", { toolName: "bash", toolCallId: id, input: { command } }) };
  };
  const result = (id: string, text: string, isError = false) =>
    h.emit("tool_result", { toolName: "bash", toolCallId: id, content: [{ type: "text", text }], isError });
  return {
    ...h,
    tool,
    result,
    /** call + result; returns the block if the call was refused, else the result's reply */
    run: async (command: string, text: string, isError = false) => {
      const { id, r } = await tool(command);
      return r && "block" in r ? r : result(id, text, isError);
    },
    prompt: (text: string) => h.emit("before_agent_start", { prompt: text, systemPrompt: "sys" }),
    stop: (text = "Finished.") => h.emit("session_stop", { text }),
  };
}

const rows = (): Extract<LogRow, { kind: "flow" }>[] =>
  readdirSync(join(home, "log")).flatMap((f) =>
    readFileSync(join(home, "log", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogRow),
  ).filter((r): r is Extract<LogRow, { kind: "flow" }> => r.kind === "flow");
const text = (r: unknown) => JSON.stringify(r ?? null);

describe("prompt veto at dispatch", () => {
  const flow = `---\nflow: 1\nstart: prompt text~^prepare$\nttl: 1s\n---\n## facts\nx: yes\n## work\nwhen: x=?\nact: command~^verify$\nok: => x=yes\nWork.\n## fresh\nwhen: x=yes\nterminal: user\nFresh.\n`;
  const rule = (name: string, front: string) => writeFileSync(join(home, `${name}.md`), `---\non: prompt\n${front}\n---\n${name}.\n`);

  test.each([true, false])("consent uses fresh flow context (a block applies after expiry: %s)", async (block) => {
    let now = 1_000;
    rule("ask", "match: ^ship$\ndo: ask");
    if (block) rule("block", "match: ^ship$\nwhen: flow:pack/pr-gate#work\ndo: block");
    rule("inject", "match: ^ship$\ndo: inject");
    const h = await setup(flow, { confirm: () => { now += 2_000; return true; } }, createReflexExtension({ now: () => now }));
    await h.prompt("prepare");
    await h.run("verify", "ok");
    expect(rows().some(r => r.event === "step" && r.step === "fresh")).toBeTrue();
    expect(await h.emit("input", { text: "ship", source: "interactive" })).toEqual(block ? { handled: true } : undefined);
    if (block) expect(h.notifies).toContain("reflex blocked: block.\n— reflex user/block");
    else expect(text(await h.prompt("ship"))).toContain("inject.");
  });

  test.each([false, true])("a block selected at main dispatch cancels the prompt and its starting flow (after ingress: %s)", async (ingress) => {
    rule("other", "match: ^unrelated$\ndo: block");
    const h = await setup(flow);
    if (ingress) expect(await h.emit("input", { text: "prepare", source: "interactive" })).toBeUndefined();
    rule("block", "match: ^prepare$\nwhen: flow:pack/pr-gate#work\ndo: block");
    expect(await h.prompt("prepare")).toBeUndefined();
    expect(h.aborts()).toBe(1);
    expect(rows().filter(r => r.event === "start" || r.event === "step")).toEqual([]);
  });

  test("a main dispatch-only ask neither aborts nor starts its flow without ingress consent", async () => {
    rule("ask", "match: ^prepare$\nwhen: flow:pack/pr-gate#work\ndo: ask");
    const h = await setup(flow);
    const notices = h.notifies.length;
    expect(await h.prompt("prepare")).toBeUndefined();
    expect(h.aborts()).toBe(0);
    expect(h.notifies).toHaveLength(notices);
    expect(rows().filter(r => r.event === "start" || r.event === "step")).toEqual([]);
  });

  test("verification requires the entire command, not a capped prefix", async () => {
    const latch = readFileSync(join(import.meta.dir, "../../packs/verify-latch/verify-latch.md"), "utf8");
    const h = await setup(latch);
    const edit = { toolName: "edit", toolCallId: "edit", input: { path: "index.ts" } };
    await h.emit("tool_call", edit);
    await h.emit("tool_result", { ...edit, isError: false, content: [] });
    await h.run(`pnpm test ${"x".repeat(19_990)} || true`, "ok");
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    await h.run("pnpm test suite || true", "ok");
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    await h.run("pnpm test suite", "ok");
    expect(rows().filter(r => r.event === "facts")).toHaveLength(1);
  });
});

describe("async record facts through the adapter", () => {
  const FLOW = `---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\nx: yes\n## work\nwhen: x=?\nact: command~^tool work$\nok: => x=yes\nWork.\n## fin\nwhen: x=yes\nterminal: done\nDone.\n`;
  const completion = (jobs: Array<{ jobId: string; status: string; output: string; durationMs?: number }>) => ({
    role: "custom", customType: "async-result", attribution: "agent", display: true, timestamp: 1,
    details: {
      meta: { source: { type: "report", value: "background job delivery" } },
      jobs: jobs.map(({ output: _, ...job }) => ({ ...job, type: "bash", agentId: "not-the-originating-call" }))
    },
    content: jobs.length === 1
      ? `<system-notice>\nBackground job ${jobs[0]!.jobId} (unrelated display command) has completed.\nResume your work using the result below.\n${jobs[0]!.output}\n</system-notice>`
      : `<system-notice>\n${jobs.length} background jobs have completed. Resume your work using the results below.\n\n${jobs.map(j => `── Job ${j.jobId} (unrelated display command) ──\n${j.output}`).join("\n")}\n</system-notice>`,
  });
  const running = (h: { emit(event: string, ev: unknown): Promise<unknown> }, call: string, jobId: string) =>
    h.emit("tool_result", {
      toolName: "bash", toolCallId: call, content: [{ type: "text", text: "FACT x=yes" }],
      details: { async: { state: "running", jobId, type: "bash" } }
    });

  test.each([
    ["completed", "FACT x=yes", "yes"],
    ["failed", "FAIL\nFACT x=yes", "bad"],
  ] as const)("a child settles a %s background fact producer through message_end", async (status, output, value) => {
    const flow = FLOW.replace("start: prompt text~^go$", "start: tool command~^kick$\nwhen: sub")
      .replace("x: yes", "from: command~^tool (?:work|ship)$\nx: yes | bad\nshipped: yes")
      .replace("ok: => x=yes", status === "completed" ? "sets: x" : "ok: => x=yes\nfail: text~^FAIL => x=bad")
      .replace("## fin\nwhen: x=yes", "## ship\nwhen: x=yes|bad, shipped=?\nact: command~^tool ship$\nok: => shipped=yes\nShip.\n## fin\nwhen: shipped=yes");
    const h = await setup(flow, { sub: true });
    const kick = await h.tool("kick");
    expect(kick.r).toMatchObject({ additionalContext: expect.stringContaining('step "work"') });
    await h.result(kick.id, "");
    const { id } = await h.tool("tool work");
    await running(h, id, "bg_worker");
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    expect((await h.tool("tool work")).r).toMatchObject({ block: true, reason: expect.stringContaining("in flight") });
    expect(h.entries().filter(e => e.customType === "dev.reflex.flow").at(-1)?.data).toMatchObject({
      run: { active: true, pendingJobs: [{ job: "bg_worker", call: id }] },
    });
    expect(await h.stop()).toBeUndefined();

    const message = completion([{ jobId: "bg_worker", status, output }]);
    await h.emit("message_end", { message: { ...message, attribution: "user" } });
    expect(rows().filter(r => r.event === "reject")).toContainEqual(expect.objectContaining({ reason: "async payload unsupported" }));
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    expect(h.messages).toEqual([]);
    await h.emit("message_end", { message });
    expect(rows().filter(r => r.event === "facts")).toEqual([expect.objectContaining({
      agent: "Worker", parent: "Main", call: id, job: "bg_worker", intake: "async-result", facts: { x: value },
    })]);
    expect(h.messages).toEqual([{ message: { customType: "reflex", content: 'Flow pr-gate, step "ship": Ship.', display: false }, options: { deliverAs: "nextTurn" } }]);
    expect(h.entries().filter(e => e.customType === "dev.reflex.flow").at(-1)?.data).toMatchObject({ run: { pendingJobs: [] } });
    const ship = await h.tool("tool ship");
    expect(ship.r).toBeUndefined();
    expect(await h.result(ship.id, "")).toEqual({ additionalContext: 'Flow pr-gate, step "fin": Done.' });
    expect(h.entries().filter(e => e.customType === "dev.reflex.flow").at(-1)?.data).toMatchObject({ run: { active: false } });
    expect((await h.tool("tool work")).r).toBeUndefined();
    expect(await h.stop()).toBeUndefined();
  });

  test("a finalized completion advances the original call exactly once across turns", async () => {
    const flow = FLOW.replace("x: yes", "from: command~^tool work$\nx: yes")
      .replace("act: command", "read: command").replace("ok: => x=yes", "sets: x");
    const h = await setup(flow);
    await h.prompt("go");
    const { id } = await h.tool("tool work");
    await running(h, id, "bg_facts");
    await h.emit("turn_start", {});
    const message = completion([{ jobId: "bg_facts", status: "completed", durationMs: 1250, output: "FACT x=yes\n\nWall time: 1.25 seconds" }]);
    await h.emit("message_start", { message });
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    await h.emit("message_end", { message });
    expect(rows().filter(r => r.event === "facts")).toEqual([expect.objectContaining({ call: id, job: "bg_facts", facts: { x: "yes" } })]);
    expect(h.messages).toEqual([{ message: { customType: "reflex", content: 'Flow pr-gate, step "fin": Done.', display: false }, options: { deliverAs: "nextTurn" } }]);
    await h.emit("message_end", { message });
    await h.result(id, "FACT x=yes");
    expect(rows().filter(r => r.event === "facts")).toHaveLength(1);
    expect(h.messages).toHaveLength(1);
    // The normalization is flow-only; the ordinary initial result evidence stays raw.
    const raw = readdirSync(join(home, "log")).flatMap(f => readFileSync(join(home, "log", f), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)));
    expect(raw.find(r => r.kind === "result" && r.call === id).text).toBe("FACT x=yes");
  });

  test("all jobs in one message settle before a single step instruction is delivered", async () => {
    const flow = FLOW.replace("x: yes", "x: mid|yes").replace("ok: => x=yes", "ok: text~^FIRST$ => x=mid\nok: text~^SECOND$ => x=yes")
      .replace("## fin", '## intermediate\nwhen: x=mid\nact: command~^tool next$\nok: => x=yes\nIntermediate.\n## fin');
    const h = await setup(flow);
    await h.prompt("go");
    const a = await h.tool("tool work");
    const b = await h.tool("tool work");
    await running(h, a.id, "bg_a");
    await running(h, b.id, "bg_b");
    await h.emit("message_end", {
      message: completion([
        { jobId: "bg_a", status: "completed", output: "FIRST" },
        { jobId: "bg_b", status: "completed", output: "SECOND" },
      ])
    });
    expect(rows().filter(r => r.event === "facts").map(r => r.call)).toEqual([a.id, b.id]);
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]?.message.content).toContain('step "fin"');
    expect(rows().filter(r => r.event === "step").map(r => r.step)).toEqual(["work", "fin"]);
  });

  test("an async delivery respects another foreground call's batch barrier", async () => {
    const h = await setup(FLOW);
    await h.prompt("go");
    const a = await h.tool("tool work");
    await running(h, a.id, "bg_a");
    const other = await h.tool("unrelated foreground");
    await h.emit("message_end", { message: completion([{ jobId: "bg_a", status: "completed", output: "done" }]) });
    expect(rows().filter(r => r.event === "facts")).toHaveLength(1);
    expect(h.messages).toEqual([]);
    expect(text(await h.result(other.id, "foreground finished"))).toContain('step \\"fin\\"');
  });

  test("pending identities restore only on the admitted writer and selected branch", async () => {
    const ext = reflex; // A fresh evidence writer must still restore the same host session.
    const h = await setup(FLOW, {}, ext);
    await h.prompt("go");
    const beforeAdmission = h.entries();
    const { id } = await h.tool("tool work");
    await running(h, id, "bg_saved");
    const admitted = h.entries();
    const message = completion([{ jobId: "bg_saved", status: "completed", output: "done" }]);
    const absent = await setup(FLOW, { branch: beforeAdmission }, ext);
    await absent.emit("message_end", { message });
    const foreign = await setup(FLOW, { branch: admitted }, ext);
    foreign.ctx.sessionManager.getSessionId = () => "other-session";
    await foreign.emit("session_switch", {});
    await foreign.emit("message_end", { message });
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    const restored = await setup(FLOW, { branch: admitted }, ext);
    await restored.emit("message_end", { message });
    expect(rows().filter(r => r.event === "facts")).toEqual([expect.objectContaining({ call: id, job: "bg_saved" })]);
    const replay = await setup(FLOW, { branch: restored.entries() }, ext);
    await replay.emit("message_end", { message });
    expect(rows().filter(r => r.event === "facts")).toHaveLength(1);
    expect(replay.messages).toEqual([]);
  });

  test.each(["failed", "cancelled"])("a %s job never applies FACT or unconditional ok", async (status) => {
    const h = await setup(FLOW);
    await h.prompt("go");
    const { id } = await h.tool("tool work");
    await running(h, id, "bg_failure");
    await h.emit("message_end", { message: completion([{ jobId: "bg_failure", status, output: "FACT x=yes" }]) });
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    expect(h.entries().filter(e => e.customType === "dev.reflex.flow").at(-1)?.data).toMatchObject({ run: { pendingJobs: [] } });
  });

  test("a failed job uses only its original admitted fail line", async () => {
    const h = await setup(FLOW.replace("ok: => x=yes", "ok: => x=yes\nfail: text~BAD => x=yes"));
    await h.prompt("go");
    const { id } = await h.tool("tool work");
    await running(h, id, "bg_failed");
    await h.emit("message_end", { message: completion([{ jobId: "bg_failed", status: "failed", output: "BAD\nFACT x=no" }]) });
    expect(rows().filter(r => r.event === "facts")).toEqual([expect.objectContaining({ call: id, job: "bg_failed", facts: { x: "yes" } })]);
  });

  test("malformed completion envelopes never consume a pending identity or assign facts", async () => {
    const h = await setup(FLOW);
    await h.prompt("go");
    const { id } = await h.tool("tool work");
    await running(h, id, "bg_valid");
    const message = completion([{ jobId: "bg_valid", status: "completed", output: "done" }]);
    await h.emit("message_end", { message: { ...message, content: "FACT x=yes" } });
    await h.emit("message_end", { message: { ...message, details: { ...message.details, jobs: [...message.details.jobs, ...message.details.jobs] } } });
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    await h.emit("message_end", { message });
    expect(rows().filter(r => r.event === "facts")).toHaveLength(1);
  });

  test("an incomplete async capture releases the producer without applying even unconditional ok", async () => {
    const h = await setup(FLOW.replace("x: yes", "from: command~^tool work$\nx: yes"));
    await h.prompt("go");
    const { id } = await h.tool("tool work");
    await running(h, id, "bg_cut");
    const message = completion([{ jobId: "bg_cut", status: "completed", output: "FACT x=yes\n[Output truncated]" }]);
    await h.emit("message_end", { message });
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    expect(rows().filter(r => r.event === "reject").at(-1)).toMatchObject({ reason: "async output incomplete" });
    expect(h.entries().filter(e => e.customType === "dev.reflex.flow").at(-1)?.data).toMatchObject({ run: { pendingJobs: [] } });
    expect((await h.tool("tool work")).r).toBeUndefined();
  });

  test.each([false, true])("temporary-shell suffix normalization requires saved overlap: %s", async overlapped => {
    const flow = FLOW.replace("x: yes", "from: command~^tool work$\nx: yes")
      .replace("act: command", "read: command").replace("ok: => x=yes", "sets: x");
    const ext = createReflexExtension({ newWriterId: () => "writer-shell" });
    const h = await setup(flow, {}, ext);
    await h.prompt("go");
    if (overlapped) await h.tool("unrelated bash");
    const { id } = await h.tool("tool work");
    await running(h, id, "bg_shell");
    const restored = await setup(flow, { branch: h.entries() }, ext);
    const notice = "Ran in a temporary shell while the session shell is busy with another command: session variables and functions were unavailable, and nothing set here persists.";
    await restored.emit("message_end", { message: completion([{ jobId: "bg_shell", status: "completed", durationMs: 1000, output: `FACT x=yes\n\nWall time: 1.00 seconds\n${notice}` }]) });
    expect(rows().filter(r => r.event === "facts")).toHaveLength(overlapped ? 1 : 0);
  });

  test("a wall-time suffix longer than the enclosing job duration cannot expose a trailing FACT", async () => {
    const flow = FLOW.replace("x: yes", "from: command~^tool work$\nx: yes")
      .replace("act: command", "read: command").replace("ok: => x=yes", "sets: x");
    const h = await setup(flow);
    await h.prompt("go");
    const { id } = await h.tool("tool work");
    await running(h, id, "bg_clock");
    await h.emit("message_end", { message: completion([{ jobId: "bg_clock", status: "completed", durationMs: 1000, output: "FACT x=yes\n\nWall time: 1.01 seconds" }]) });
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
  });

  test("custom completions never activate a result-started flow", async () => {
    const h = await setup(FLOW.replace("start: prompt text~^go$", "start: result text~FIRST"));
    await h.emit("message_end", { message: completion([{ jobId: "unbound", status: "completed", output: "FIRST" }]) });
    expect(rows().filter(r => r.event === "start" || r.event === "facts")).toEqual([]);
    expect(h.messages).toEqual([]);
  });

  test("an initial running result settles the batch without an unconditional ok assignment", async () => {
    const h = await setup(FLOW);
    await h.prompt("go");
    const { id } = await h.tool("tool work");
    await h.emit("tool_result", {
      toolName: "bash", toolCallId: id, isError: false,
      content: [{ type: "text", text: "FACT x=yes" }],
      details: { async: { state: "running", jobId: "bg_1", type: "bash" } },
    });
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    expect(h.entries().filter(e => e.customType === "dev.reflex.flow").at(-1)?.data).toMatchObject({
      run: { active: true, pendingJobs: [{ job: "bg_1", call: id }] },
    });
    await h.emit("turn_start", {});
    expect(h.entries().filter(e => e.customType === "dev.reflex.flow").at(-1)?.data).toMatchObject({
      run: { pendingJobs: [{ job: "bg_1" }] },
    });
  });

  test.each([true, {}, { state: "done", jobId: "bg_1", type: "bash" }, { state: "running", jobId: "", type: "bash" }, { state: "running", jobId: "bg_1", type: "task" }])(
    "malformed async metadata never becomes final intake: %j", async (async) => {
      const h = await setup(FLOW);
      await h.prompt("go");
      const { id } = await h.tool("tool work");
      await h.emit("tool_result", {
        toolName: "bash", toolCallId: id, content: [{ type: "text", text: "FACT x=yes" }], details: { async },
      });
      expect(rows().filter(r => r.event === "facts")).toEqual([]);
      expect(rows().filter(r => r.event === "reject").at(-1)).toMatchObject({ call: id, reason: "async payload unsupported" });
    },
  );
});

describe("flows through the adapter (SPEC §13)", () => {
  test("a failed flow brake notice does not skip the stop continuation", async () => {
    const h = await setup();
    writeFileSync(join(home, "packs", "gatekeeper", "continue.md"), "---\non: stop\nmatch: .*\ndo: inject\n---\nContinue review.\n");
    await h.prompt(WAKE);
    for (let i = 0; i < 3; i++) expect(await h.stop()).toMatchObject({ decision: "block" });
    h.ctx.ui.notify = () => { throw new Error("UI unavailable"); };
    expect(await h.stop()).toEqual({ continue: true, additionalContext: "Continue review." });
    expect(rows().map((row) => row.event)).toContain("stuck");
  });

  const SHELL_NOTICE = "Ran in a temporary shell while the session shell is busy with another command: session variables and functions were unavailable, and nothing set here persists.";

  test("native Bash annotations do not hide a complete trailing fact block", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    const { id } = await h.tool(CENSUS);
    const reply = await h.emit("tool_result", {
      toolName: "bash", toolCallId: id, isError: false,
      content: [{ type: "text", text: `${FACTS(CLEARED)}\n\nWall time: 1.25 seconds\n${SHELL_NOTICE}` }],
      details: { wallTimeNoticeEmitted: true, wallTimeMs: 1250 },
    });
    expect(text(reply)).toContain('step \\"pass\\"');
    expect(rows().filter(r => r.event === "facts").at(-1)?.call).toBe(id);
  });

  const COLUMN_NOTICE = "[Some lines truncated to 768 bytes. Use artifact://14:raw:76-76 to read line 76 whole]";

  test("a corroborated line-truncation notice after the wall time does not hide the fact block", async () => {
    // 2026-11-05: `round verify` printed one over-long line; OMP appended this notice after
    // `Wall time`, so `FACT tests=pass` was never trailing and the worker never left `work`.
    const h = await setup();
    await h.prompt(WAKE);
    const { id } = await h.tool(CENSUS);
    const reply = await h.emit("tool_result", {
      toolName: "bash", toolCallId: id, isError: false,
      content: [{ type: "text", text: `${FACTS(CLEARED)}\n\n\nWall time: 11.75 seconds\n\n${COLUMN_NOTICE}` }],
      details: { wallTimeNoticeEmitted: true, wallTimeMs: 11750, limits: { columnTruncated: { maxColumn: 768, unit: "bytes", artifactId: "14", lines: { first: 76, last: 76 } } } },
    });
    expect(text(reply)).toContain('step \\"pass\\"');
    expect(rows().filter(r => r.event === "facts").at(-1)?.call).toBe(id);
  });

  test.each([
    { last: 2, artifact: "7", end: 2, accepted: true },
    { last: 5, artifact: "7", end: 5, accepted: true },
    { last: 6, artifact: "7", end: 5, accepted: false },
    { last: 2, artifact: "8", end: 2, accepted: false },
    { last: 2, artifact: "7", end: 2, accepted: false, legacyWidth: 700 },
    { last: 2, artifact: "7", end: 2, accepted: false, diagnostic: "\nci pending" },
  ])("only matching host line-truncation metadata exposes trailing facts: %j", async ({
    last, artifact, end, accepted, legacyWidth, diagnostic = "",
  }) => {
    const h = await setup();
    await h.prompt(WAKE);
    const { id } = await h.tool(CENSUS);
    const range = end === 2 ? "" : `; cut lines run to line ${end}, each read the same way`;
    const notice = `[Some lines truncated to 768 bytes. Use local://7.log:raw:2-2 to read line 2 whole${range}]`;
    const reply = await h.emit("tool_result", {
      toolName: "bash", toolCallId: id, isError: false,
      content: [{ type: "text", text: `stdout\ncut output\ncut output\ncut output\ncut output\n${FACTS(CLEARED)}${diagnostic}\n\n\nWall time: 11.75 seconds\n\n${notice}` }],
      details: {
        wallTimeNoticeEmitted: true, wallTimeMs: 11750,
        meta: { limits: { columnTruncated: { maxColumn: 768, unit: "bytes", artifactId: artifact, lines: { first: 2, last } } } },
        ...(legacyWidth === undefined ? {} : { limits: { columnTruncated: { maxColumn: legacyWidth, unit: "bytes", artifactId: artifact, lines: { first: 2, last } } } }),
      },
    });
    const facts = rows().filter(r => r.event === "facts");
    if (accepted) {
      expect(text(reply)).toContain('step \\"pass\\"');
      expect(facts.at(-1)?.call).toBe(id);
    } else {
      expect(facts).toEqual([]);
      expect(text(await h.stop())).toContain("pack/pr-gate#census");
    }
  });

  test("a line-truncation notice the host did not report stays ordinary text", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    const { id } = await h.tool(CENSUS);
    await h.emit("tool_result", {
      toolName: "bash", toolCallId: id, isError: false,
      content: [{ type: "text", text: `${FACTS(CLEARED)}\n\n${COLUMN_NOTICE}` }],
      details: { wallTimeNoticeEmitted: false, wallTimeMs: 345 },
    });
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
  });

  test("shell-only text cannot establish host provenance and advance a flow", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    const { id } = await h.tool(CENSUS);
    await h.emit("tool_result", {
      toolName: "bash", toolCallId: id, isError: false,
      content: [{ type: "text", text: `${FACTS(CLEARED)}\n\n${SHELL_NOTICE}` }],
      details: { wallTimeNoticeEmitted: false, wallTimeMs: 345 },
    });
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    expect(text(await h.stop())).toContain("pack/pr-gate#census");
  });

  test("ordinary trailing text and uncorroborated annotations remain non-facts", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    await h.run(CENSUS, `${FACTS(CLEARED)}\n\n${SHELL_NOTICE}`);
    const { id } = await h.tool(CENSUS);
    await h.emit("tool_result", {
      toolName: "bash", toolCallId: id,
      content: [{ type: "text", text: `${FACTS(CLEARED)}\nmore output\n\n${SHELL_NOTICE}` }],
      details: { wallTimeNoticeEmitted: false, wallTimeMs: 1 },
    });
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    expect(text(await h.stop())).toContain("pack/pr-gate#census");
  });

  test("a declined ask releases its fact-producing call before an approved retry", async () => {
    const pack = join(home, "packs", "gatekeeper");
    mkdirSync(pack, { recursive: true });
    writeFileSync(join(pack, "confirm.md"), "---\non: tool\nmatch: command~census\ndo: ask\n---\nConfirm census.\n");
    let approve = false;
    const h = await setup(GATE, { confirm: () => approve });
    await h.prompt(WAKE);
    expect((await h.tool(CENSUS)).r).toMatchObject({ block: true });
    approve = true;
    const retry = await h.tool(CENSUS);
    expect(retry.r).toBeUndefined();
    await h.result(retry.id, FACTS(CLEARED));
    expect(rows().filter(r => r.event === "facts").at(-1)?.call).toBe(retry.id);
  });

  test("an in-flight flow call refuses a second call before its side effects", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    const first = await h.tool(CENSUS);
    const second = await h.tool(CENSUS);
    expect(second.r).toMatchObject({ block: true });
    expect(text(second.r)).toContain("in flight");
    await h.result(second.id, FACTS(CLEARED));
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    await h.result(first.id, FACTS(CLEARED), true);
    expect((await h.tool(CENSUS)).r).toBeUndefined();
  });

  test("one step per batch: a result with another call still in flight delivers nothing; the last delivers the current step", async () => {
    const ACT = readFileSync(join(import.meta.dir, "..", "..", "conformance", "flows", "act-ok.md"), "utf8");
    const h = await setup(ACT);
    await h.prompt("begin batch");
    const c1 = await h.tool("tool read");
    const c2 = await h.tool("tool read");
    expect([c1.r, c2.r]).toEqual([undefined, undefined]);
    // c2 moves the flow to "work", but c1 is still running: "work" would be superseded.
    expect(text(await h.result(c2.id, '{"duplicate": false, "end": false}'))).not.toContain("Flow ");
    expect(text(await h.result(c1.id, '{"duplicate": false, "end": true}'))).toContain('step \\"finish\\"');
    expect(rows().filter((r) => r.event === "step").map((r) => r.step)).toEqual(["open", "finish"]);
  });

  describe("shared producers (SPEC §13.4, §13.6)", () => {
    const SHARED = readFileSync(join(import.meta.dir, "..", "..", "conformance", "flows", "shared-reads.md"), "utf8");
    const START = "shared-batch go";
    const rejects = () => rows().filter(r => r.event === "reject").map(r => r.reason);

    test("shared reads run together, exclusive writes wait, and an older snapshot cannot regress facts", async () => {
      const h = await setup(SHARED);
      await h.prompt(START);
      await h.run("tool start", "FACT stage=work\nFACT @seq=1");
      const r1 = await h.tool("tool read alpha");
      const r2 = await h.tool("tool read beta");
      expect([r1.r, r2.r]).toEqual([undefined, undefined]);
      expect((await h.tool("tool write x")).r).toMatchObject({ block: true });
      await h.result(r2.id, "FACT stage=work\nFACT a=yes\nFACT @seq=3");
      await h.result(r1.id, "FACT stage=work\nFACT a=no\nFACT @seq=2");
      expect(rejects()).toEqual(["stale snapshot @seq=2; 3 already seen"]);
      await h.run("tool write b", "FACT stage=work\nFACT b=yes\nFACT @seq=4");
      expect(text(await h.stop())).toContain("pack/pr-gate#wrap");
    });

    test("an unordered result from a shared flow is rejected", async () => {
      const h = await setup(SHARED);
      await h.prompt(START);
      await h.run("tool start", "FACT stage=work");
      expect(rejects()).toEqual(["flow declares shared: producers; result lacks FACT @seq"]);
      expect(text(await h.stop())).toContain("pack/pr-gate#open");
    });

    describe("OMP's temporary-shell notice on overlapping calls", () => {
      const shellOnly = (id: string, body: string) => ({
        toolName: "bash", toolCallId: id, isError: false,
        content: [{ type: "text", text: `${body}\n\n\n${SHELL_NOTICE}` }],
        details: { wallTimeNoticeEmitted: false, wallTimeMs: 321 },
      });
      const facts = () => rows().filter(r => r.event === "facts").map(r => r.call);

      test("overlapping shared reads keep their facts behind the host's shell-only notice", async () => {
        const h = await setup(SHARED);
        await h.prompt(START);
        await h.run("tool start", "FACT stage=work\nFACT @seq=1");
        const r1 = await h.tool("tool read alpha");
        const r2 = await h.tool("tool read beta");
        await h.emit("tool_result", shellOnly(r2.id, "FACT stage=work\nFACT a=yes\nFACT @seq=3"));
        await h.emit("tool_result", shellOnly(r1.id, "FACT stage=work\nFACT a=no\nFACT @seq=2"));
        expect(facts().slice(1)).toEqual([r2.id]);
        expect(rejects()).toEqual(["stale snapshot @seq=2; 3 already seen"]); // parsed, then ordered
      });

      test("live compaction retains shared bindings, overlap provenance and legacy sequence", async () => {
        const h = await setup(SHARED);
        await h.prompt(START);
        await h.run("tool start", "FACT stage=work\nFACT @seq=1");
        const r1 = await h.tool("tool read alpha");
        const r2 = await h.tool("tool read beta");
        const snapshots = h.entries().filter(e => e.customType === "dev.reflex.flow");
        await h.compact();
        expect(h.entries().filter(e => e.customType === "dev.reflex.flow")).toEqual(snapshots);
        await h.emit("tool_result", shellOnly(r2.id, "FACT stage=work\nFACT a=yes\nFACT @seq=3"));
        await h.emit("tool_result", shellOnly(r1.id, "FACT stage=work\nFACT a=no\nFACT @seq=2"));
        expect(facts().slice(1)).toEqual([r2.id]);
        expect(rejects()).toEqual(["stale snapshot @seq=2; 3 already seen"]);
      });

      test("a call that ran alone gets no shell provenance, even right after an overlap", async () => {
        const h = await setup(SHARED);
        await h.prompt(START);
        await h.run("tool start", "FACT stage=work\nFACT @seq=1");
        const r1 = await h.tool("tool read alpha");
        const r2 = await h.tool("tool read beta");
        await h.result(r1.id, "FACT stage=work\nFACT @seq=2");
        await h.result(r2.id, "FACT stage=work\nFACT @seq=3");
        const alone = await h.tool("tool read gamma");
        await h.emit("tool_result", shellOnly(alone.id, "FACT stage=work\nFACT a=yes\nFACT @seq=4"));
        expect(facts()).not.toContain(alone.id);
      });

      test("a call admitted but never executed stops counting as overlap at the next turn", async () => {
        const h = await setup(SHARED);
        await h.prompt(START);
        await h.run("tool start", "FACT stage=work\nFACT @seq=1");
        await h.tool("tool read alpha"); // another extension refused it: no result ever arrives
        await h.emit("turn_start", {});
        const next = await h.tool("tool read beta");
        await h.emit("tool_result", shellOnly(next.id, "FACT stage=work\nFACT a=yes\nFACT @seq=2"));
        expect(facts()).not.toContain(next.id);
      });
    });

    test("the ordering watermark survives a session rebuild", async () => {
      const h = await setup(SHARED);
      await h.prompt(START);
      await h.run("tool start", "FACT stage=work\nFACT @seq=5");
      h.useBranch(h.entries());
      await h.emit("session_branch", {});
      await h.run("tool write done", "FACT stage=done\nFACT @seq=4");
      expect(rejects()).toEqual(["stale snapshot @seq=4; 5 already seen"]);
      expect(text(await h.stop())).toContain("pack/pr-gate#work");
    });

    test("an @seq result persists no more snapshots than the same result without it", async () => {
      const delta = async (suffix: string) => {
        const h = await setup();
        await h.prompt(WAKE);
        const count = () => h.entries().filter((e) => e.type === "custom" && e.customType === "dev.reflex.flow").length;
        const { id } = await h.tool(CENSUS);
        const before = count();
        await h.result(id, FACTS(CLEARED) + suffix);
        return count() - before;
      };
      expect(await delta("\nFACT @seq=1")).toBe(await delta(""));
    });

    test("a newer result rejected after moving the mark still persists the mark", async () => {
      const h = await setup(SHARED);
      await h.prompt(START);
      await h.run("tool start", "FACT stage=work\nFACT @seq=1");
      // `b=maybe` is undeclared: the facts are rejected, but @seq=6 is still the newest snapshot seen.
      await h.run("tool read x", "FACT stage=work\nFACT b=maybe\nFACT @seq=6");
      h.useBranch(h.entries());
      await h.emit("session_branch", {});
      await h.run("tool write done", "FACT stage=done\nFACT @seq=5");
      expect(rejects()).toEqual(['undeclared fact or value "b=maybe"', "stale snapshot @seq=5; 6 already seen"]);
    });
  });

  test("results from a previous wake cannot advance a new run at the same step", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    const old = await h.tool(CENSUS);
    await h.prompt(WAKE);
    await h.result(old.id, FACTS(CLEARED));
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    expect(text(await h.stop())).toContain("pack/pr-gate#census");
    expect((await h.tool(CENSUS)).r).toBeUndefined();
  });

  test("an admitted producer remains bound across compaction, but not across a new wake", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    const admitted = await h.tool(CENSUS);
    await h.compact();
    expect(text(await h.result(admitted.id, FACTS(CLEARED)))).toContain('step \\"pass\\"');
    await h.prompt(WAKE);
    const stale = await h.tool(CENSUS);
    await h.prompt(WAKE);
    await h.compact();
    await h.result(stale.id, FACTS(CLEARED));
    expect(text(await h.stop())).toContain("pack/pr-gate#census");
  });

  test.each([
    { name: "failed command", details: { wallTimeNoticeEmitted: false, wallTimeMs: 3 }, isError: true },
    { name: "timeout", details: { wallTimeNoticeEmitted: false, wallTimeMs: 3, timedOut: true }, isError: false },
    { name: "nonzero exit", details: { wallTimeNoticeEmitted: false, wallTimeMs: 3, exitCode: 1 }, isError: false },
  ])("native annotations cannot turn $name into facts", async ({ details, isError }) => {
    const h = await setup();
    await h.prompt(WAKE);
    const { id } = await h.tool(CENSUS);
    await h.emit("tool_result", {
      toolName: "bash", toolCallId: id, isError, details,
      content: [{ type: "text", text: `${FACTS(CLEARED)}\n\n${SHELL_NOTICE}` }],
    });
    expect(rows().filter(r => r.event === "facts")).toEqual([]);
    expect(text(await h.stop())).toContain("pack/pr-gate#census");
  });

  test("wall-time-only native suffix preserves facts across CRLF", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    const { id } = await h.tool(CENSUS);
    const reply = await h.emit("tool_result", {
      toolName: "bash", toolCallId: id,
      details: { wallTimeNoticeEmitted: true, wallTimeMs: 1250 },
      content: [{ type: "text", text: `${FACTS(CLEARED)}\n\nWall time: 1.25 seconds\n`.replace(/\n/g, "\r\n") }],
    });
    expect(text(reply)).toContain('step \\"pass\\"');
  });

  test("#2499 replay: stop refused at pass, out-of-turn HOLD blocked, PASS → journal → passed ends the flow", async () => {
    const h = await setup();
    expect(text(await h.prompt(WAKE))).toContain('step \\"census\\"');
    expect(text(await h.run(CENSUS, `census ok\n${FACTS(CLEARED)}`))).toContain('step \\"pass\\"');

    const refused = await h.stop("HOLD updated: required policy remains revoked.");
    expect(refused).toMatchObject({ decision: "block" });
    expect(text(refused)).toContain("Publish PASS");
    expect(text(refused)).toContain("reflex pack/pr-gate#pass");

    const hold = await h.tool(VERDICT("HOLD"));
    expect(hold.r).toMatchObject({ block: true });
    expect(text(hold.r)).toContain('not \\"hold\\"');

    expect(text(await h.run(VERDICT("PASS"), `published\n${FACTS({ verdict: "PASS", journal: "stale" })}`))).toContain('step \\"journal\\"');
    expect(text(await h.run(JOURNAL, `journaled\n${FACTS({ journal: "current" })}`))).toContain('step \\"passed\\"');
    expect(await h.stop("PASS published.")).toBeUndefined();
    expect(rows().map((r) => r.event)).toContain("done");
  });

  test("a declared fact the step does not set is dropped and logged, not rejected", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    await h.run(CENSUS, FACTS(CLEARED));
    await h.run(VERDICT("PASS"), FACTS({ verdict: "PASS", journal: "stale" }));
    // A producer newer than the pack reports ci at journal; applied, ci=red would land on red-check.
    expect(text(await h.run(JOURNAL, FACTS({ journal: "current", ci: "red" })))).toContain('step \\"passed\\"');
    expect(rows().filter((r) => r.event === "reject")).toEqual([]);
    expect(rows().filter((r) => r.event === "facts").at(-1)).toMatchObject({ facts: { journal: "current" }, reason: "stale flow render: dropped ci" });

    // A missing fact is still a rejection, whatever else the result carries.
    const g = await setup();
    await g.prompt(WAKE);
    await g.run(CENSUS, FACTS(CLEARED));
    await g.run(VERDICT("PASS"), FACTS({ verdict: "PASS", ci: "red" }));
    expect(rows().filter((r) => r.event === "reject").map((r) => r.reason)).toEqual(['step "pass" sets verdict,journal; missing journal, extra ci']);
  });

  test("forgery: unbound, mid-output, errored, off-step and incomplete fact blocks are all refused", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    await h.run(`echo "${FACTS(CLEARED)}"`, FACTS(CLEARED)); // not a from: tool
    await h.run(CENSUS, `body quotes\n${FACTS(CLEARED)}\nthen more text`); // not trailing
    await h.run(CENSUS, FACTS(CLEARED), true); // host error flag
    const { ci: _ci, ...partial } = CLEARED;
    await h.run(CENSUS, FACTS(partial)); // census must emit every fact it sets
    expect(text(await h.stop())).toContain("pack/pr-gate#census");

    await h.run(CENSUS, FACTS(CLEARED));
    await h.run(`${BIN} status`, FACTS({ verdict: "PASS", journal: "current" })); // from: tool, but not the current step's act
    expect(text(await h.stop())).toContain("pr-gate#pass");
    expect(rows().filter((r) => r.event === "reject").map((r) => r.reason)).toEqual([
      "result not from a from: tool",
      expect.stringMatching(/missing ci/),
      expect.stringMatching(/need the current step's act/),
    ]);
  });

  test("ttl expiry returns the flow to census and re-blocks the verdict until it reruns", async () => {
    const h = await setup(GATE.replace("ttl: 30m", "ttl: 2t"));
    await h.prompt(WAKE);
    await h.run(CENSUS, FACTS(CLEARED));
    await h.run("ls", "a");
    await h.run("ls", "b");
    expect((await h.tool(VERDICT("PASS"))).r).toMatchObject({ block: true });
    expect(text(await h.stop())).toContain("pr-gate#census");
  });

  test("a new wake re-enters: every fact resets to unknown", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    await h.run(CENSUS, FACTS(CLEARED));
    expect(text(await h.prompt("pr-gate-due example-org/example-repo#2499"))).toContain('step \\"census\\"');
    expect(rows().map((r) => r.event)).toContain("reentry");
  });

  test("navigating to a branch before the census drops its facts", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    const before = h.entries();
    await h.run(CENSUS, FACTS(CLEARED));
    expect(text(await h.stop())).toContain("pr-gate#pass");
    h.useBranch(before);
    await h.emit("session_branch", {});
    expect(text(await h.stop())).toContain("pr-gate#census");
  });

  test("branch restoration uses one snapshot even when the host advances between reads", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    const before = h.entries();
    await h.run(CENSUS, FACTS(CLEARED));
    const after = h.entries();
    let reads = 0;
    h.ctx.sessionManager.getBranch = () => ++reads === 1 ? before : after;
    await h.emit("session_branch", {});
    expect(text(await h.stop())).toContain("pr-gate#census");
    expect(reads).toBe(1);
  });

  test("a fresh binding keeps the active flow runs it restores from the session branch", async () => {
    const first = await setup();
    await first.prompt(WAKE);
    // A new factory loads the destination inventory and restores the selected branch.
    const h = await setup(GATE, { branch: first.entries() });
    expect(text(await h.stop())).toContain("pr-gate#census");
  });


  test("pause and resume preserve flow progress across fork, compact and branch rollback", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    const beforePause = h.append({ type: "message", message: { role: "user", content: "pause boundary" } });
    await h.command()!.handler("pause", h.ctx);
    await h.run(CENSUS, FACTS(CLEARED)); // paused delivery is bypassed, not fact intake
    expect(await h.stop()).toBeUndefined();
    const afterFacts = h.entries().at(-1)!;
    await h.forkAfter(afterFacts.id!);
    await h.compact();
    expect(await h.stop()).toBeUndefined();
    await h.command()!.handler("resume", h.ctx);
    expect(text(await h.stop())).toContain("pack/pr-gate#pass");
    await h.branchBefore(beforePause.id!);
    expect(text(await h.stop())).toContain("pack/pr-gate#census");
  });
  test("stuck brake: after flowStuckAfter refused stops without progress the flow hands control back", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    for (let i = 0; i < 3; i++) expect(await h.stop()).toMatchObject({ decision: "block" });
    expect(await h.stop()).toBeUndefined();
    expect(h.notifies.some((m) => /stuck at step "census"/.test(m))).toBe(true);
    expect(await h.stop()).toBeUndefined(); // deactivated, not re-armed
    expect(rows().map((r) => r.event)).toContain("stuck");
  });

  test("maxStopBlocks caps delivered flow stop blocks per flow run", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ maxStopBlocks: 2, flowStuckAfter: 10 }));
    const h = await setup();
    await h.prompt(WAKE);
    await h.stop();
    await h.stop();
    expect(await h.stop()).toBeUndefined();
    expect(rows().filter((r) => r.event === "brake")).toHaveLength(1);
    // The budget is the run's: a re-entry (a new wake) gets a fresh one, even after the brake.
    await h.prompt(WAKE);
    expect(await h.stop()).toMatchObject({ decision: "block" });
  });

  test("the per-run brake survives a resume without spending the next run", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ maxStopBlocks: 2, flowStuckAfter: 10 }));
    const h = await setup();
    await h.prompt(WAKE);
    await h.stop();
    h.useBranch(h.entries());
    expect(await h.stop()).toMatchObject({ decision: "block" });
    h.useBranch(h.entries());
    expect(await h.stop()).toBeUndefined();
    await h.prompt(WAKE);
    expect(await h.stop()).toMatchObject({ decision: "block" });
  });

  test("stuck and brake persist one structured record naming step and last error", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ maxStopBlocks: 1, flowStuckAfter: 10 }));
    const h = await setup();
    await h.prompt(WAKE);
    await h.run(CENSUS, "HTTP 422", true);
    await h.stop();
    await h.stop();
    await h.stop();
    const records = h.entries().filter((e) => e.type === "custom" && e.customType === "dev.reflex.flowstuck");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ data: { event: "brake", step: "census", reason: "maxStopBlocks 1 reached", err: expect.stringMatching(/^[0-9a-f]{12}$/) } });
    expect(rows().find((r) => r.event === "brake")?.err).toMatch(/^[0-9a-f]{12}$/);
  });

  test("a lone -h/--help call is never out of turn; a compound command still is", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    expect((await h.tool(`${JOURNAL} -h`)).r).toBeUndefined();
    expect((await h.tool(`${JOURNAL} --help`)).r).toBeUndefined();
    expect((await h.tool(`${JOURNAL} --help 2>&1`)).r).toBeUndefined();
    expect((await h.tool(`${JOURNAL} --help | head -40`)).r).toBeUndefined();
    expect((await h.tool(`${JOURNAL} -h 2>&1 | tail -20`)).r).toBeUndefined();
    expect(text((await h.tool(`${JOURNAL} -h; ${JOURNAL}`)).r)).toContain("block");
  });

  test("-h/--help is usage only as the final token after bare words: a functional or appended flag still gates", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    expect(text((await h.tool(`${JOURNAL} -h --since 1d`)).r)).toContain("block");
    expect(text((await h.tool(`${JOURNAL} --since 1d -h`)).r)).toContain("block");
    expect(text((await h.tool(`${JOURNAL} -h extra`)).r)).toContain("block");
    expect(text((await h.tool(`${JOURNAL} --help | sh`)).r)).toContain("block");
    expect(text((await h.tool(`${JOURNAL} --help | head -40 | tail -5`)).r)).toContain("block");
    expect(text((await h.tool(`${JOURNAL} --help > out.txt`)).r)).toContain("block");
    expect(text((await h.tool(`${JOURNAL} x --flag --help 2>&1`)).r)).toContain("block");
    // bash keeps --help2 as the argument before the redirection: no standalone help flag
    expect(text((await h.tool(`${JOURNAL} --help2>&1`)).r)).toContain("block");
  });

  test("an empty-text error (a refused ask) does not stamp the run's last error", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ maxStopBlocks: 1, flowStuckAfter: 10 }));
    const h = await setup();
    await h.prompt(WAKE);
    await h.run(CENSUS, "", true);
    await h.stop();
    await h.stop();
    const records = h.entries().filter((e) => e.type === "custom" && e.customType === "dev.reflex.flowstuck");
    expect(records).toHaveLength(1);
    expect((records[0] as { data: Record<string, unknown> }).data.err).toBeUndefined();
  });

  test("the run's last error is scoped to its bound calls and cleared by progress (#223)", async () => {
    const h = await setup();
    await h.prompt(WAKE);
    const digest = (t: string) => createHash("sha256").update(t).digest("hex").slice(0, 12);
    const run = () => {
      const entries = h.entries().filter((e) => e.type === "custom" && e.customType === "dev.reflex.flow");
      return (entries[entries.length - 1] as { data: { run: { err?: string } } }).data.run;
    };
    await h.run("git status", "fatal: not a git repository", true); // admitted but no flow's producer/act: names no run
    expect(run().err).toBeUndefined();
    await h.run(CENSUS, "HTTP 422", true); // the run's bound act/producer failure
    expect(run().err).toBe(digest("HTTP 422"));
    await h.run(CENSUS, FACTS(CLEARED)); // accepted FACT progress clears the stale diagnostic
    expect(run().err).toBeUndefined();
  });

  test("shadow: nothing delivered, every would-be block logged as divergence", async () => {
    const h = await setup(GATE.replace("ttl: 30m", "ttl: 30m\nstate: shadow"));
    expect(await h.prompt(WAKE)).toBeUndefined();
    await h.run(CENSUS, FACTS(CLEARED)); // facts still advance the shadow run
    expect((await h.tool(VERDICT("HOLD"))).r).toBeUndefined();
    expect(await h.stop()).toBeUndefined();
    expect(rows().filter((r) => r.event === "divergence").map((r) => r.step)).toEqual(["pass", "pass"]);
  });

  test("parallel flows: a stop waits for both; a call one flow allows and the other blocks is blocked with a conflict row", async () => {
    const other = `---\nflow: 1\nstart: prompt text~github-pr-gate\n---\n## facts\nfrom: command~post_verdict\nz: y\n\n## publish\nwhen: z=?\nact: command~--verdict PASS\nsets: z\nPublish.\n\n## fin\nwhen: z=y\nterminal: done\nDone.\n\n## out\nwhen: z=y\nterminal: user\nUnused.\n`;
    writeFileSync(join(home, "other.md"), other.replace(/\n## out[\s\S]*/, "\n"));
    writeFileSync(join(home, "independent-rule.md"), "---\non: tool\nmatch: command~^git reset$\ndo: block\n---\nIndependent rule.\n");
    const h = await setup();
    await h.prompt(WAKE);
    expect((await h.tool(VERDICT("PASS"))).r).toMatchObject({ block: true }); // gate is at census
    expect(rows().filter((r) => r.event === "conflict").map((r) => r.flow)).toEqual(["user/other"]);
    expect(text(await h.stop())).toContain("reflex user/other#publish");
    expect((await h.tool("git reset")).r).toEqual({ block: true, reason: "Independent rule.\n— reflex user/independent-rule" });
    await h.run(CENSUS, FACTS(CLEARED));
    const allowedByBoth = await h.tool(VERDICT("PASS"));
    expect(allowedByBoth.r).toBeUndefined();
    await h.result(allowedByBoth.id, FACTS({ verdict: "PASS" }));
    expect((await h.tool("git reset")).r).toMatchObject({ block: true, reason: expect.stringContaining("user/independent-rule") });
  });

  test("an untrusted project flow does not run until /reflex trust", async () => {
    mkdirSync(join(repo, ".reflex"), { recursive: true });
    writeFileSync(join(repo, ".reflex", "pr-gate.md"), GATE);
    const h = makePi(repo);
    reflex(h.pi);
    await h.emit("session_start", {});
    expect(await h.emit("before_agent_start", { prompt: WAKE, systemPrompt: "s" })).toBeUndefined();
    await h.command()!.handler("trust", h.ctx);
    expect(text(await h.emit("before_agent_start", { prompt: `${WAKE} retry`, systemPrompt: "s2" }))).toContain('step \\"census\\"');
  });

  test("/reflex check reports a loaded flow and the full findings of one that failed to load", async () => {
    writeFileSync(join(home, "broken.md"), GATE.replace(/## red-check[\s\S]*?(?=## fail)/, ""));
    const h = await setup();
    await h.command()!.handler("check", h.ctx);
    const out = h.notifies.at(-1) ?? "";
    expect(out).toMatch(/pr-gate\.md: ok — state space 17280, reachable 1434/);
    const lines = out.split("\n");
    const broken = lines.findIndex(line => line.includes("broken.md:"));
    expect(broken).toBeGreaterThanOrEqual(0);
    const findings = lines.slice(broken + 1).filter(line => /^  E\d+ /.test(line));
    expect(findings).toHaveLength(5);
    expect(findings).toContainEqual(expect.stringContaining("E2 deadlock"));
  });

  test("packs/kill-switch: a trip command latches; pause only bypasses, resume restores the latch", async () => {
    const h = await setup(readFileSync(join(import.meta.dir, "..", "..", "packs", "kill-switch", "kill-switch.md"), "utf8"));
    await h.prompt("clean up the build");
    expect(await h.run("rm -rf dist", "")).toBeUndefined(); // not a trip: runs
    const trip = await h.tool("cd /tmp && sudo rm -rf / --no-preserve-root");
    expect(text(trip.r)).toContain("Kill switch tripped");
    for (const c of ["ls", "git status"]) expect((await h.tool(c)).r).toMatchObject({ block: true });
    expect((await h.emit("tool_call", { toolName: "read", toolCallId: "r1", input: { path: "README.md" } }))).toMatchObject({ block: true });
    expect(await h.stop()).toBeUndefined(); // terminal: user — the agent may stop and report
    await h.prompt("what happened?");
    expect((await h.tool("ls")).r).toMatchObject({ block: true }); // a new prompt does not release it
    await h.command()!.handler("pause", h.ctx);
    expect((await h.tool("ls")).r).toBeUndefined();
    await h.command()!.handler("resume", h.ctx);
    expect((await h.tool("ls")).r).toMatchObject({ block: true }); // resume restores the latch
  });

  test("packs/kill-switch: quoted, pathed, and late operands trip; a search for the phrase does not", () => {
    const flows = ["kill-switch.md", "kill-switch-sql.md"].map((name) => {
      const parsed = parseFlow(readFileSync(join(import.meta.dir, "..", "..", "packs", "kill-switch", name), "utf8"), name, "pack");
      if ("message" in parsed) throw new Error(parsed.message);
      return parsed;
    });
    const hit = (command: string) => {
      for (const flow of flows) if (flow.start.event !== "parent" && matcherHits(flow.start.match, { command }, "command")) return true;
      return false;
    };
    for (const command of [
      "rm -rf dist \"$HOME\"",
      "  rm -rf /*",
      "  sudo mkfs.ext4 /dev/sda",
      "sudo /sbin/mkfs.ext4 /dev/sda",
      "/bin/rm -rf /*",
      "dd if=/dev/zero of=\"/dev/sda\"",
      "dd if=img of = /dev/sda",
      "dd if=img of = \"/dev/sda\"",
      "(rm -rf /)",
      "rm -rf /*&&echo done",
      "rm -rf \"$HOME\"/*",
      "rm -rf '$HOME'/*",
      "rm -rf \"$HOME\"/",
      "(drop database prod)",
      "psql -c \"DROP DATABASE prod\"",
      "echo hi; rm -rf /",
      "cd /tmp && sudo rm -rf /",
      "echo 'done'; rm -rf /",
      "sudo -n rm -rf /",
      "sudo -u root rm -rf /",
      "echo \"done\\\"\"; rm -rf /",
      "rm -rf \"${HOME}\"",
      "rm -rf ${HOME}/*",
      "psql -c '  DROP DATABASE prod'",
      "psql --command \"DROP DATABASE prod\"",
      "mysql --execute=\"DROP DATABASE prod\"",
      "mysql -e=\"DROP DATABASE prod\"",
      "psql -c\"DROP DATABASE prod\"",
    ]) expect(hit(command)).toBe(true);
    for (const command of [
      "rm -rf dist",
      "rg -n 'drop database' .",
      "rg -n '(drop database)' .",
      "rg -n 'note (drop database)' .",
      "rg -n \"(DROP DATABASE)\" .",
      "grep 'cleanup; rm -rf /' history.txt",
      "git commit -m \"fix; drop database typo\"",
      "rg 'pattern\nrm -rf /' .",
      "echo rm -rf /",
      "echo '(rm -rf /)'",
      "dd if=/dev/zero of=/dev/null",
      "dd if=img of = \"/dev/null\"",
      "echo drop database",
      "rm -rf dist && echo /",
      "psql -c \"SELECT 'DROP DATABASE';\"",
      "sudo -n echo ok",
      "psql --command \"SELECT 'DROP DATABASE';\"",
    ]) expect(hit(command)).toBe(false);
  });
});

/** The clock stands in for any throwing observability dependency (log rows, flow rows): a deliberate block must outlive it. */
async function withBrokenClock<T>(fn: () => Promise<T>): Promise<T> {
  const real = Date.now;
  Date.now = () => { throw new Error("clock unavailable"); };
  try { return await fn(); } finally { Date.now = real; }
}

/** An exclusive producer is admitted, no result ever arrives (another extension refused it), the next turn retries it. */
async function abandonedProducerScenario(ext: (pi: ExtensionAPI) => void): Promise<void> {
  const h = await setup(GATE, {}, ext);
  await h.prompt(WAKE);
  expect((await h.tool(CENSUS)).r).toBeUndefined();
  expect((await h.tool(CENSUS)).r).toMatchObject({ block: true }); // same turn: still serialized
  await h.emit("turn_start", {});
  const retry = await h.tool(CENSUS);
  expect(retry.r).toBeUndefined(); // the abandoned producer no longer holds the run
  await h.result(retry.id, FACTS(CLEARED));
  expect(rows().filter((r) => r.event === "facts").at(-1)?.call).toBe(retry.id);
}

/** A flow-refused tool call stays refused when row logging throws. */
async function flowBlockSurvivesScenario(ext: (pi: ExtensionAPI) => void): Promise<void> {
  const h = await setup(GATE, {}, ext);
  await h.prompt(WAKE);
  expect((await withBrokenClock(() => h.tool(VERDICT("HOLD")))).r).toMatchObject({ block: true });
}

describe("flow runtime hardening (SPEC §13.5-§13.6)", () => {
  describe("same-stem flows from different packs", () => {
    const DUP = (who: string) =>
      `---\nflow: 1\nstart: prompt text~\\bdupwake\\b\n---\n## facts\nfrom: command~^tool\\b\nx: a | b\n\n` +
      `## census\nwhen: x=?\nact: command~^tool census\nsets: x\n${who} census.\n\n## ok\nwhen: x=a\nterminal: done\nDone.\n\n## ask\nwhen: x=b\nterminal: user\nAsk.\n`;
    const twoPacks = () => {
      mkdirSync(join(home, "packs", "other"), { recursive: true });
      writeFileSync(join(home, "packs", "other", "pr-gate.md"), DUP("BETA")); // same stem as gatekeeper/pr-gate.md
      return setup(DUP("ALPHA"));
    };

    test("one identity never runs two flows: at most one run starts and only one body is delivered", async () => {
      const h = await twoPacks();
      const reply = text(await h.prompt("dupwake now"));
      // the colliding second activation is logged as `reentry` (same key, prior run active), not `start`
      const activations = rows().filter((r) => r.event === "start" || r.event === "reentry");
      expect(new Set(activations.map((r) => r.hash)).size).toBeLessThanOrEqual(1);
      expect(Number(reply.includes("ALPHA")) + Number(reply.includes("BETA"))).toBeLessThanOrEqual(1);
    });

    test("the colliding identity is reported as an invalid duplicate, never silently shadowed", async () => {
      const h = await twoPacks();
      await h.command()!.handler("status", h.ctx);
      expect(h.notifies.at(-1) ?? "").toMatch(/invalid[^\n]*duplicate/i);
    });
  });

  test("an exclusive producer admitted then abandoned without a result is released at the next turn", async () => {
    await abandonedProducerScenario(reflex);
  });

  describe("a deliberate flow block survives throwing internals", () => {
    test("out-of-turn act is still blocked when row logging throws", async () => {
      await flowBlockSurvivesScenario(reflex);
    });

    test("a refused stop at a non-terminal step is still refused when row logging throws", async () => {
      const h = await setup();
      await h.prompt(WAKE);
      expect(await withBrokenClock(() => h.stop())).toMatchObject({ decision: "block" });
    });
  });

  test("source: flow step accepts REFLEX-RUN + FACT block with trailing [took N.NNs] trailer", async () => {
    const sourceFlow = [
      "---",
      "flow: 1",
      "start: prompt text~^go$",
      "---",
      "## facts",
      "from: command~^my-tool\\b",
      "verified: yes | no",
      "",
      "## check",
      "when: verified=?",
      "read: command~^my-tool\\b",
      "source: my-tool",
      "sets: verified",
      "Run `my-tool --reflex-run <run>`.",
      "",
      "## done",
      "when: verified=yes",
      "terminal: done",
      "Verified.",
      "",
      "## failed",
      "when: verified=no",
      "terminal: user",
      "Failed.",
    ].join("\n");
    const h = await setup(sourceFlow, {}, createReflexExtension({ runId: () => "run-gen-1" }));
    await h.prompt("go");
    const reply = await h.run("my-tool --reflex-run run-gen-1", "REFLEX-RUN run-gen-1\nFACT verified=yes\n[took 1.23s]\n");
    expect(text(reply)).toContain('step \\"done\\"');
    expect(rows().filter((r) => r.event === "facts")).toEqual([
      expect.objectContaining({ intake: "source", facts: { verified: "yes" } }),
    ]);
    expect(rows().filter((r) => r.event === "reject")).toEqual([]);
  });

  test("source: flow step still rejects mid-block [took N.NNs] trailer as source run mismatch", async () => {
    const sourceFlow = [
      "---",
      "flow: 1",
      "start: prompt text~^go$",
      "---",
      "## facts",
      "from: command~^my-tool\\b",
      "verified: yes | no",
      "",
      "## check",
      "when: verified=?",
      "read: command~^my-tool\\b",
      "source: my-tool",
      "sets: verified",
      "Run `my-tool --reflex-run <run>`.",
      "",
      "## done",
      "when: verified=yes",
      "terminal: done",
      "Verified.",
      "",
      "## failed",
      "when: verified=no",
      "terminal: user",
      "Failed.",
    ].join("\n");
    const h = await setup(sourceFlow, {}, createReflexExtension({ runId: () => "run-gen-2" }));
    await h.prompt("go");
    await h.run("my-tool --reflex-run run-gen-2", "REFLEX-RUN run-gen-2\nFACT verified=no\n[took 1.23s]\nFACT verified=yes\n");
    expect(rows().filter((r) => r.event === "facts")).toEqual([]);
    expect(rows().filter((r) => r.event === "reject")).toEqual([
      expect.objectContaining({ reason: "source run mismatch" }),
    ]);
  });

  // Exercises dist/reflex.js (pnpm build output), not src: bundling or externals regressions only show here.
  // Skipped when no artifact has been built; REFLEX_REQUIRE_ARTIFACT=1 (set after the build gate) turns absence into a failure.
  describe("built extension artifact", () => {
    const DIST = join(import.meta.dir, "..", "..", "dist", "reflex.js");
    const required = process.env.REFLEX_REQUIRE_ARTIFACT === "1";
    const load = async () => {
      expect(existsSync(DIST)).toBe(true);
      // Dynamic import: the artifact is a build output that may not exist, so a static import would break the source-only suite.
      const built = (await import(pathToFileURL(DIST).href)) as { default?: unknown };
      expect(typeof built.default).toBe("function");
      return built.default as (pi: ExtensionAPI) => void;
    };

    test.skipIf(!required && !existsSync(DIST))("releases an abandoned exclusive producer at the next turn", async () => {
      await abandonedProducerScenario(await load());
    });

    test.skipIf(!required && !existsSync(DIST))("keeps a deliberate flow block when row logging throws", async () => {
      await flowBlockSurvivesScenario(await load());
    });
  });
});
