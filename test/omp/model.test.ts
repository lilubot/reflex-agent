// Model test: seeded (mulberry32, REFLEX_PROP_SEED) random event sequences over the real
// adapter + fake host, with a fixed reflex set covering every accepted action × once combo.
// After each step the log delta is checked against invariants:
//   I1 once:session delivered ≤ 1 per branch across factory rebuilds (restored from session entries)
//   I2 once:turn inject delivered ≤ 1 per turn; guards act on every match
//   I3 paused ⇒ no block/ask/inject returned, but rows are still logged
//   I4 handlers never throw and tool_call never blocks due to an internal error
//   I5 every fired row with delivered:true maps to an effect returned/submitted that step
//   I6 one logical prompt (input + before_agent_start pair) ⇒ one prompt row
//   I7 actual injection receipts exactly match the model's expected injection ids
//   I8 durable state equals a side-effect-free fresh reduction of the selected journal
// On failure the error carries seed, run index, and the full event sequence.

import { describe, expect, test } from "bun:test";
import { closeSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectKey } from "../../src/core/index.ts";
import reflex, { createReflexExtension } from "../../src/omp/index.ts";
import type { LogRow } from "../../src/types.ts";
import { makePi } from "./fake-host.ts";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createFlowRuntime, type FlowRuntime } from "../../src/runtime/index.ts";
import { createSessionState, type SessionState } from "../../src/omp/state.ts";
import { SessionRuntime } from "../../src/omp/session.ts";

const SEED = Number(process.env.REFLEX_PROP_SEED ?? 20261015) >>> 0;
const RUNS = 200;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fixed reflex set — bodies are pairwise non-substring so delivery text maps back to ids. */
interface Rx {
  id: string;
  file: string;
  body: string;
  once: "turn" | "session";
  action: "inject" | "block" | "ask";
}
const REFLEXES: Rx[] = [
  { id: "t-ask-sess", file: "on: tool\nmatch: command~gamma\ndo: ask\nonce: session", body: "X04", once: "session", action: "ask" },
  { id: "t-blk", file: "on: tool\nmatch: command~beta\ndo: block", body: "X03", once: "turn", action: "block" },
  { id: "t-inj-sess", file: "on: tool\nmatch: command~alpha\ndo: inject\nonce: session", body: "X02", once: "session", action: "inject" },
  { id: "t-inj-turn", file: "on: tool\nmatch: command~alpha\ndo: inject", body: "X01", once: "turn", action: "inject" },
  { id: "p-blk-sess", file: "on: prompt\nmatch: epsilon\ndo: block\nonce: session", body: "X06", once: "session", action: "block" },
  { id: "p-inj-turn", file: "on: prompt\nmatch: delta\ndo: inject", body: "X05", once: "turn", action: "inject" },
  { id: "r-inj-sess", file: "on: result\nmatch: zeta\ndo: inject\nonce: session", body: "X08", once: "session", action: "inject" },
  { id: "r-inj-turn", file: "on: result\nmatch: zeta\ndo: inject", body: "X07", once: "turn", action: "inject" },
  { id: "s-ask-turn", file: "on: stop\nmatch: iota\ndo: ask", body: "X11", once: "turn", action: "ask" },
  { id: "s-blk-sess", file: "on: stop\nmatch: theta\ndo: block\nonce: session", body: "X10", once: "session", action: "block" },
  { id: "s-inj-turn", file: "on: stop\nmatch: eta\ndo: inject", body: "X09", once: "turn", action: "inject" },
];
const BY_ID: Record<string, Rx> = Object.fromEntries(REFLEXES.map((r) => [r.id, r]));
// D8 provenance: host-visible block reasons are `<body>\n— reflex project/<id>`
const ATTR: Record<string, string> = Object.fromEntries(REFLEXES.map((r) => [r.id, `${r.body}\n— reflex project/${r.id}`]));

const PROMPTS = ["what is next", "delta advise me", "epsilon try this"];
const COMMANDS = ["ls -la", "alpha build", "beta deploy", "gamma clean"];
const RESULTS = ["exit 0\nFACT ready=yes", "zeta crash trace"];
const STOPS = ["wrapping up", "eta final", "theta final", "iota final"];

/** Reads only newly appended bytes from the shared JSONL so per-step deltas stay cheap. */
class LogTail {
  private offset = 0;
  constructor(private readonly file: string) { }
  next(): LogRow[] {
    let size: number;
    try {
      size = statSync(this.file).size;
    } catch {
      return []; // log not created yet
    }
    if (size <= this.offset) return [];
    const fd = openSync(this.file, "r");
    const buf = Buffer.alloc(size - this.offset);
    try {
      readSync(fd, buf, 0, buf.length, this.offset);
    } finally {
      closeSync(fd);
    }
    this.offset = size;
    return buf.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogRow);
  }
}

type FiredRow = Extract<LogRow, { kind: "fired" }>;

/** What the current step is about — lets check() assert step-specific expectations. */
type Cur = {
  kind: string;
  text?: string;
  blocked?: boolean;
  paired?: boolean;
  injects?: string[]; // ids expected to be delivered as injects this step
  guardBlock?: string; // id expected to block this step
  askIds?: string[]; // ids expected to present an (approved) ask this step
};

async function runOnce(rng: () => number, runIdx: number, base: string): Promise<void> {
  const home = join(base, `home-${runIdx}`);
  const repo = join(base, `repo-${runIdx}`);
  const oldEnv = process.env.REFLEX_HOME;
  process.env.REFLEX_HOME = home;
  const trace: string[] = [];
  const fail = (inv: string, detail: string): never => {
    throw new Error(`seed=${SEED} run=${runIdx} ${inv}: ${detail}\nsequence (${trace.length} steps):\n  ${trace.join("\n  ")}`);
  };
  try {
    mkdirSync(join(repo, ".reflex"), { recursive: true });
    for (const rx of REFLEXES) writeFileSync(join(repo, ".reflex", `${rx.id}.md`), `---\n${rx.file}\n---\n${rx.body}\n`);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "model-flow.md"), "---\nflow: 1\nstate: shadow\nstart: prompt text~delta\n---\n## facts\nfrom: command~^alpha\nready: yes\n\n## probe\nwhen: ready=?\nact: command~^alpha\nsets: ready\nProbe.\n\n## done\nwhen: ready=yes\nterminal: done\nDone.\n");

    const tail = new LogTail(join(home, "log", `${projectKey(repo)}.jsonl`));
    let live!: SessionState;
    let flows!: FlowRuntime;
    let generation = 0;
    const extension = createReflexExtension({
      now: () => 1_800_000_000_000,
      runId: () => `model-generation-${++generation}`,
      observe: (state, runtime) => { live = state; flows = runtime; },
    });
    let fake = makePi(repo, { confirm: () => true });
    extension(fake.pi);
    await fake.emit("session_start", {});
    await fake.command()!.handler("trust", fake.ctx);
    let paused = false;
    const spentSession = new Set<string>();
    const turnInjects = new Set<string>(); // once:turn inject ids delivered in the current turn
    let pendingDispatch: string | undefined;
    let pairText: string | undefined;
    let pairRows = 0;
    let receipts = new Set<string>();
    let stepInjects: string[] = []; // inject message contents returned this step
    let cur: Cur = { kind: "" };

    const addInjectReceipts = (text: string): void => {
      for (const rx of REFLEXES) if (rx.action === "inject" && text.includes(rx.body)) receipts.add(rx.id);
    };

    let lastCall: string | undefined;
    let callSerial = 0;

    const projection = (state: SessionState, runtime: FlowRuntime) => ({
      flows: runtime.snapshot(),
      spent: [...state.spent].sort(),
      toolCalls: state.sessionToolCalls,
      sessionTools: [...state.sessionTools],
      paused: state.paused,
    });
    function checkReplay(): void {
      const state = createSessionState();
      state.controlSessionId = live.controlSessionId; // pending-job restore is bound to the host session identity
      const runtime = createFlowRuntime({
        config: () => live.config, paused: () => state.paused,
        toolCalls: () => state.sessionToolCalls,
        log: () => { }, notify: () => { },
        persist: () => fail("I8", "fresh reduction attempted a journal write"),
        now: () => 1_800_000_000_000, runId: () => "model-generation", writer: () => state.controlSessionId,
      });
      runtime.sync(live.flows);
      new SessionRuntime(fake.pi, state, runtime).restoreSpent(fake.ctx as unknown as ExtensionContext);
      try { expect(projection(live, flows)).toEqual(projection(state, runtime)); }
      catch (error) { fail("I8", `prefix=${fake.entries().at(-1)?.id ?? "root"} ${String(error)}`); }
    }

    function restoreModel(): void {
      paused = live.paused;
      spentSession.clear();
      for (const rx of REFLEXES) if ([...live.spent].some((key) => key === join(repo, ".reflex", `${rx.id}.md`).replace(/\\/g, "/"))) spentSession.add(rx.id);
      turnInjects.clear();
      pendingDispatch = undefined;
      pairText = undefined;
      pairRows = 0;
      lastCall = undefined;
    }
    function check(delta: LogRow[], injectTexts: string[]): void {
      const fired = delta.filter((r): r is FiredRow => r.kind === "fired");
      const delivered = fired.filter((r) => r.delivered).map((r) => r.reflex);
      // override rows and returned inject message bodies are effects too (I5 receipts)
      for (const r of delta) if (r.kind === "override") receipts.add(r.reflex);
      for (const t of injectTexts) addInjectReceipts(t);

      // Check expected injections independently: missing effects AND missing log rows
      // must not satisfy I5's receipt/log consistency check vacuously.
      const actualInjects = [...receipts].filter((id) => BY_ID[id]?.action === "inject").sort();
      const expectedInjects = [...(cur.injects ?? [])].sort();
      if (actualInjects.length !== expectedInjects.length || actualInjects.some((id, i) => id !== expectedInjects[i])) {
        fail("I7", `expected injects ${JSON.stringify(expectedInjects)}, got ${JSON.stringify(actualInjects)}`);
      }

      for (const id of delivered) {
        const rx = BY_ID[id] ?? fail("I5", `delivered row for unknown reflex ${id}`);
        if (rx.once === "session") {
          if (spentSession.has(id)) fail("I1", `${id} delivered again on the same branch`);
          spentSession.add(id);
        }
        if (rx.once === "turn" && rx.action === "inject") {
          if (turnInjects.has(id)) fail("I2", `${id} injected twice in one turn`);
          turnInjects.add(id);
        }
        if (!receipts.has(id)) fail("I5", `delivered row for ${id} without a returned/submitted effect`);
      }
      for (const id of receipts) if (!delivered.includes(id)) fail("I5", `effect for ${id} without a delivered row`);
      for (const r of fired) {
        const rx = BY_ID[r.reflex] ?? fail("I5", `fired row for unknown reflex ${r.reflex}`);
        // a prompt guard can only be enforced at `input`; a dispatch fire (queued batch
        // that bypassed ingress, or an ingress that was paused) degrades to a no-op.
        // Ingress enforcement itself is asserted step-wise in doInput.
        const atDispatch = cur.kind === "dispatch";
        if (!r.shadow && rx.action !== "inject" && !r.delivered && !paused && !atDispatch) {
          fail("I2", `guard ${r.reflex} matched but did not act`);
        }
      }

      if (paused) {
        for (const r of fired) if (r.delivered) fail("I3", `${r.reflex} delivered while paused`);
        if (injectTexts.length > 0) fail("I3", "message injected while paused");
        if (delta.some((r) => r.kind === "override")) fail("I3", "override written while paused");
        if (cur.kind === "tool_call" && !delta.some((r) => r.kind === "tool")) fail("I3", "tool row not logged while paused");
        if (cur.kind === "tool_result" && !delta.some((r) => r.kind === "result")) fail("I3", "result row not logged while paused");
        if (cur.kind === "dispatch" && !delta.some((r) => r.kind === "prompt")) fail("I3", "prompt row not logged while paused");
      }

      const expectedOverrides = (cur.askIds ?? []).length;
      const gotOverrides = delta.filter((r) => r.kind === "override").length;
      if (gotOverrides !== expectedOverrides) {
        fail("I2", `expected ${expectedOverrides} override row(s), got ${gotOverrides}`);
      }

      // I6 — one logical prompt yields exactly one prompt row
      const promptRows = delta.filter((r) => r.kind === "prompt");
      if (cur.kind === "input") {
        pairText = cur.text;
        pairRows = promptRows.filter((r) => r.text === pairText).length;
        if (cur.blocked) {
          if (pairRows !== 1) fail("I6", `blocked ingress logged ${pairRows} prompt rows for "${pairText}"`);
          pairText = undefined;
        }
      } else if (cur.kind === "dispatch") {
        if (cur.paired) {
          pairRows += promptRows.filter((r) => r.text === pairText).length;
          if (pairRows !== 1) fail("I6", `logical prompt "${pairText}" logged ${pairRows} rows across ingress+dispatch`);
          pairText = undefined;
        } else if (promptRows.length !== 1 || promptRows[0]!.text !== cur.text) {
          fail("I6", `dispatch-only prompt logged ${JSON.stringify(promptRows)}`);
        }
      }
    }

    async function step(kind: string, label: string, fn: () => Promise<void>): Promise<void> {
      receipts = new Set<string>();
      cur = { kind };
      stepInjects = [];
      await fn();
      trace.push(label);
      check(tail.next(), stepInjects);
      checkReplay();
    }

    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;

    // ---- step implementations ----------------------------------------------------------------

    async function doInput(): Promise<void> {
      const text = pick(PROMPTS);
      await step("input", `input "${text}"`, async () => {
        const shouldBlock = !paused && text.includes("epsilon") && !spentSession.has("p-blk-sess");
        const res = await fake.emit("input", { text, source: "interactive" });
        const blocked = !!res && "handled" in res && res.handled === true;
        if (blocked !== shouldBlock) fail("I2", `p-blk-sess block=${blocked}, expected ${shouldBlock}`);
        if (blocked) receipts.add("p-blk-sess"); // {handled:true} is the effect the host received
        cur = { kind: "input", text, blocked };
        pendingDispatch = blocked ? undefined : text; // a blocked submission never dispatches
      });
    }

    async function doDispatch(): Promise<void> {
      const paired = pendingDispatch !== undefined;
      const text = paired ? pendingDispatch! : pick(PROMPTS);
      pendingDispatch = undefined;
      await step("dispatch", `before_agent_start "${text}"${paired ? " (paired)" : ""}`, async () => {
        fake.append({ type: "message", message: { role: "user", content: text } });
        const res = await fake.emit("before_agent_start", { prompt: text, systemPrompt: "" });
        const armed = !paused && text.includes("delta") && !turnInjects.has("p-inj-turn");
        const msg = res !== undefined && "message" in res ? res.message : undefined;
        if (msg) {
          if (!armed) fail("I2", `injected while not armed: ${JSON.stringify(res)}`);
          if (msg.customType !== "reflex" || msg.display !== false || !msg.content.includes("X05")) {
            fail("I4", `malformed dispatch message ${JSON.stringify(msg)}`);
          }
          stepInjects.push(msg.content);
        } else if (res !== undefined) {
          fail("I4", `before_agent_start returned ${JSON.stringify(res)}`);
        }
        cur = { kind: "dispatch", text, paired, injects: armed ? ["p-inj-turn"] : [] };
      });
    }

    async function doToolCall(): Promise<void> {
      const command = pick(COMMANDS);
      await step("tool_call", `tool_call ${command}`, async () => {
        const shouldBlock = !paused && command.startsWith("beta"); // t-blk: guards act on every match
        const shouldAsk = !paused && command.startsWith("gamma") && !spentSession.has("t-ask-sess");
        const injects: string[] = [];
        if (!paused && command.startsWith("alpha")) {
          if (!spentSession.has("t-inj-sess")) injects.push("t-inj-sess");
          if (!turnInjects.has("t-inj-turn")) injects.push("t-inj-turn");
        }
        lastCall = `model-call-${++callSerial}`;
        fake.append({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: lastCall, name: "bash", arguments: { command } }] } });
        const res = await fake.emit("tool_call", { toolName: "bash", toolCallId: lastCall, input: { command } });
        if (shouldBlock) {
          if (!res || !("block" in res) || res.block !== true || res.reason !== ATTR["t-blk"]) {
            fail("I4", `beta guard did not block cleanly: ${JSON.stringify(res)}`);
          }
          receipts.add("t-blk");
        } else if (res && "block" in res && res.block) {
          fail("I4", `tool_call blocked with unexpected reason ${JSON.stringify(res.reason)}`);
        } else if (res !== undefined && "additionalContext" in res) {
          addInjectReceipts(res.additionalContext);
        } else if (res !== undefined) {
          fail("I4", `tool_call returned unexpected ${JSON.stringify(res)}`);
        }
        cur = { kind: "tool_call", injects, guardBlock: shouldBlock ? "t-blk" : undefined, askIds: shouldAsk ? ["t-ask-sess"] : [] };
      });
    }

    async function doToolResult(): Promise<void> {
      const text = pick(RESULTS);
      await step("tool_result", `tool_result "${text}"`, async () => {
        const injects: string[] = [];
        if (!paused && text.includes("zeta")) {
          if (!spentSession.has("r-inj-sess")) injects.push("r-inj-sess");
          if (!turnInjects.has("r-inj-turn")) injects.push("r-inj-turn");
        }
        const res = await fake.emit("tool_result", {
          toolName: "bash",
          toolCallId: lastCall,
          input: {},
          isError: text.includes("zeta"),
          content: [{ type: "text", text }],
        });
        if (paused && res !== undefined) fail("I3", `tool_result acted while paused: ${JSON.stringify(res)}`);
        if (res !== undefined && "additionalContext" in res) addInjectReceipts(res.additionalContext);
        else if (res !== undefined) fail("I4", `tool_result returned unexpected ${JSON.stringify(res)}`);
        cur = { kind: "tool_result", injects };
      });
    }

    async function doSessionStop(): Promise<void> {
      const text = pick(STOPS);
      await step("session_stop", `session_stop "${text}"`, async () => {
        const shouldBlock = !paused && text.includes("theta") && !spentSession.has("s-blk-sess");
        const shouldAsk = !paused && text.includes("iota"); // s-ask-turn: guards act on every match
        const shouldInject = !paused && !shouldBlock && !shouldAsk && text.includes("eta") && !turnInjects.has("s-inj-turn"); // guard precedence, then one continuation per turn
        const res = await fake.emit("session_stop", { text });
        if (shouldBlock) {
          if (!res || !("decision" in res) || res.decision !== "block" || res.reason !== ATTR["s-blk-sess"]) {
            fail("I2", `s-blk-sess did not block the stop: ${JSON.stringify(res)}`);
          }
          receipts.add("s-blk-sess");
        } else if (res && "decision" in res && res.decision === "block") {
          fail("I4", `stop blocked with unexpected reason ${JSON.stringify(res)}`);
        } else if (res !== undefined && "continue" in res) {
          addInjectReceipts(res.additionalContext);
        } else if (res !== undefined) {
          fail("I4", `session_stop returned unexpected ${JSON.stringify(res)}`);
        }
        if (paused && res !== undefined) fail("I3", `session_stop acted while paused: ${JSON.stringify(res)}`);
        cur = {
          kind: "session_stop",
          injects: shouldInject ? ["s-inj-turn"] : [],
          guardBlock: shouldBlock ? "s-blk-sess" : undefined,
          askIds: shouldAsk ? ["s-ask-turn"] : [],
        };
      });
    }

    async function doTurnStart(): Promise<void> {
      await step("turn_start", "turn_start", async () => {
        await fake.emit("turn_start", {});
        turnInjects.clear(); // a new host turn rearms once:turn injects
      });
    }

    async function doTurnEnd(): Promise<void> {
      await step("turn_end", "turn_end", async () => {
        await fake.emit("turn_end", {}); // throttled learning: applies nothing under inject-only
      });
    }

    async function doRebuild(): Promise<void> {
      await step("rebuild", "rebuild-factory (new factory, same branch) + session_start", async () => {
        const entries = fake.entries();
        const next = makePi(repo, { confirm: () => true, branch: entries });
        extension(next.pi);
        fake = next;
        turnInjects.clear(); // restart is a fresh turn, but pause belongs to the journal
        pendingDispatch = undefined;
        pairText = undefined;
        pairRows = 0;
        lastCall = undefined;
        await fake.emit("session_start", {});
      });
    }

    async function doSwitch(): Promise<void> {
      await step("switch", "session_switch (new empty branch)", async () => {
        fake.useBranch([]); // the branch no longer contains any spend → allowances re-arm
        await fake.emit("session_switch", {});
        spentSession.clear();
        turnInjects.clear();
        paused = false;
        pendingDispatch = undefined;
        pairText = undefined;
        pairRows = 0;
        lastCall = undefined;
      });
    }

    async function doPause(): Promise<void> {
      await step("pause", "pause", async () => {
        await fake.command()!.handler("pause", fake.ctx);
        paused = true;
      });
    }

    async function doResume(): Promise<void> {
      await step("resume", "resume", async () => {
        await fake.command()!.handler("resume", fake.ctx);
        paused = false;
      });
    }

    async function doBranch(): Promise<void> {
      const target = pick(fake.entries());
      await step("branch", `branch before ${target.id}`, async () => {
        await fake.branchBefore(target.id!);
        restoreModel();
      });
    }

    async function doFork(): Promise<void> {
      const target = pick(fake.entries());
      await step("fork", `fork after ${target.id}`, async () => {
        await fake.forkAfter(target.id!);
        restoreModel();
      });
    }

    async function doCompact(): Promise<void> {
      await step("compact", "compact (same turn)", async () => {
        if (await fake.compact() !== undefined) fail("I4", "compaction returned an effect");
      });
    }

    const STEPS: [number, () => Promise<void>, () => boolean][] = [
      [16, doInput, () => true],
      [16, doDispatch, () => true],
      [18, doToolCall, () => true],
      [9, doToolResult, () => true],
      [6, doTurnStart, () => true],
      [4, doTurnEnd, () => true],
      [9, doSessionStop, () => true],
      [4, doRebuild, () => true],
      [4, doSwitch, () => true],
      [2, doPause, () => !paused],
      [2, doResume, () => paused],
      [4, doBranch, () => fake.entries().length > 0],
      [4, doFork, () => fake.entries().length > 0],
      [6, doCompact, () => true],
    ];

    const length = 10 + Math.floor(rng() * 31); // 10–40 steps
    for (let i = 0; i < length; i++) {
      const avail = STEPS.filter(([, , ok]) => ok());
      const total = avail.reduce((n, [w]) => n + w, 0);
      let roll = rng() * total;
      let chosen = avail[0]![1];
      let acc = 0;
      for (const [w, fn] of avail) {
        acc += w;
        if (roll < acc) {
          chosen = fn;
          break;
        }
      }
      await chosen();
    }
  } finally {
    if (oldEnv === undefined) delete process.env.REFLEX_HOME;
    else process.env.REFLEX_HOME = oldEnv;
  }
}

describe("reflex model", () => {
  test(`seeded random model: ${RUNS} runs of 10–40 events (seed ${SEED})`, async () => {
    const rng = mulberry32(SEED);
    const base = mkdtempSync(join(tmpdir(), "reflex-mdl-")); // one tree, removed once at the end
    try {
      for (let run = 0; run < RUNS; run++) await runOnce(rng, run, base);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 600_000);

  // Regression (was a real product bug): a once:session (or once:turn) prompt inject
  // delivered at a dispatch BRIDGED from an approved ask at ingress must still spend
  // its allowance — the ingress `logged` set passed as `skip` to record() suppresses
  // duplicate fired rows only, never the delivery accounting.
  test("once:session inject bridged past an approved ingress ask acts once per session", async () => {
    const home = mkdtempSync(join(tmpdir(), "reflex-bug-home-"));
    const repo = mkdtempSync(join(tmpdir(), "reflex-bug-repo-"));
    const oldEnv = process.env.REFLEX_HOME;
    process.env.REFLEX_HOME = home;
    try {
      mkdirSync(join(repo, ".reflex"), { recursive: true });
      writeFileSync(join(repo, ".reflex", "ask.md"), "---\non: prompt\nmatch: zork\ndo: ask\n---\nconfirm?\n");
      writeFileSync(join(repo, ".reflex", "inj.md"), "---\non: prompt\nmatch: zork\ndo: inject\nonce: session\n---\nCHECKLIST\n");
      const fake = makePi(repo, { confirm: () => true });
      reflex(fake.pi);
      await fake.emit("session_start", {});
      await fake.command()!.handler("trust", fake.ctx);
      const delivered: string[] = [];
      for (const text of ["zork please", "zork please"]) {
        await fake.emit("input", { text, source: "interactive" }); // ask approved at ingress
        const res = await fake.emit("before_agent_start", { prompt: text, systemPrompt: "" }); // bridge + dispatch
        if (res && "message" in res) delivered.push(res.message.content);
      }
      expect(delivered.filter((c) => c.includes("CHECKLIST"))).toHaveLength(1);
    } finally {
      if (oldEnv === undefined) delete process.env.REFLEX_HOME;
      else process.env.REFLEX_HOME = oldEnv;
      rmSync(home, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
