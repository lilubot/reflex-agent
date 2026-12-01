import { expect } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { projectKey } from "../src/core/index.ts";
import { createReflexExtension } from "../src/omp/index.ts";
import { createSessionState, type SessionState } from "../src/omp/state.ts";
import { createFlowRuntime, type FlowRuntime } from "../src/runtime/index.ts";
import { SessionRuntime } from "../src/omp/session.ts";
import type { FlowClaim, HostProvider, LogRow } from "../src/types.ts";
import { makePi } from "./omp/fake-host.ts";
import type { BranchEntry } from "./omp/fake-host.ts";
import { assertStep, readable } from "./replay-conformance.ts";
import type { ReplayActor, ReplayRow } from "./replay-conformance.ts";

/** Test-only claim provider for `conformance/flows.jsonl` keyed-flow rows (SPEC §13.5). */
function createKeyedClaimProvider(): HostProvider {
 let claim: FlowClaim | undefined;
 const THREAD_ID = /^thr_[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;
 const TASK_KEY = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
 return {
  id: "test-keyed-claim",
  getClaim: () => claim,
  onSignal(signal, rawEvent, ctx) {
   if (signal.event !== "result" || !ctx.errorKnown || !rawEvent || typeof rawEvent !== "object") return;
   const ev = rawEvent as { toolName?: string; isError?: boolean; details?: { timedOut?: boolean; exitCode?: number; async?: unknown } };
   if (ev.toolName !== "bash" || ev.isError || ev.details?.timedOut || (ev.details && Object.hasOwn(ev.details, "async"))) return;
   if (ev.details?.exitCode !== undefined && ev.details.exitCode !== 0) return;
   const text = signal.fields.text ?? "";
   for (const candidate of text.matchAll(/^\{(?:[^\r\n]*\}|\r?\n[\s\S]*?^\})[ \t]*\r?$/gm)) {
    let parsed: unknown;
    try { parsed = JSON.parse(candidate[0]); } catch { continue; }
    if (!parsed || typeof parsed !== "object" || ("applied" in parsed && parsed.applied === false)) continue;
    const c = (parsed as { session_claim?: unknown }).session_claim;
    if (!c || typeof c !== "object") continue;
    const rec = c as { status?: unknown; kind?: unknown; ref?: unknown };
    if (rec.status !== "ok" || typeof rec.ref !== "string") continue;
    if (rec.kind === "orch_thread" && THREAD_ID.test(rec.ref)) { claim = { thread: rec.ref }; return; }
    const slash = rec.ref.indexOf("/");
    const thread = rec.ref.slice(0, slash);
    const task = rec.ref.slice(slash + 1);
    if (rec.kind === "orch_task" && slash > 0 && THREAD_ID.test(thread) && TASK_KEY.test(task)) { claim = { thread, task }; return; }
   }
  },
  onReset() {
   claim = undefined;
  },
 };
}

export async function replayOmp(row: ReplayRow, home: string, root: string) {
 const previous = process.env.REFLEX_HOME;
 process.env.REFLEX_HOME = home;
 let generation = 0;
 let selected = "root";
 /** Tool inputs by call: OMP's tool_result carries the call's input, as receipts parse it (SPEC §13.5). */
 const inputs = new Map<string, unknown>();
 const now = () => 1_800_000_000_000;
 type ActorCtx = {
  spec: ReplayActor;
  host: ReturnType<typeof makePi>;
  state: SessionState;
  flows: FlowRuntime;
  identity: number;
  prefixes: Map<string, { before: BranchEntry[]; after: BranchEntry[] }>;
 };
 const build = async (entries: BranchEntry[], actorName: string, spec: ReplayActor, identity: number) => {
  let state!: SessionState;
  let flows!: FlowRuntime;
  const host = makePi(root, { branch: structuredClone(entries) });
  if (spec.sub) host.ctx.agent = { kind: "sub", id: spec.id ?? actorName, name: "task", depth: 1, ...(spec.parentId ? { parentId: spec.parentId } : {}) };
  host.ctx.sessionManager.getSessionId = () => `replay-${actorName}-${identity}`;
  const providers = row.id.startsWith("keyed-ledger-") ? [createKeyedClaimProvider()] : undefined;
  createReflexExtension({ now, runId: () => `generation-${++generation}`, newWriterId: () => `replay-writer-${actorName}`, ...(providers ? { providers } : {}), observe: (s, f) => {
   state = s; flows = f;
  } })(host.pi);
  await host.emit("session_start", {});
  return { host, state, flows };
 };
 const projection = (s: SessionState, f: FlowRuntime) => ({ spent: [...s.spent].sort(), toolCalls: s.sessionToolCalls, sessionTools: [...s.sessionTools], paused: s.paused, snapshots: f.snapshot() });
 const logPath = join(home, "log", `${projectKey(root)}.jsonl`);
 const readLog = (): LogRow[] => (existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogRow) : []);
 try {
  const actorEntries = Object.entries(row.actors ?? { main: {} });
  const actors = new Map<string, ActorCtx>();
  for (const [actorName, spec] of actorEntries) {
   const initial: BranchEntry[] = spec.task !== undefined ? [{ type: "session_init", task: spec.task }] : [];
   const built = await build(initial, actorName, spec, 0);
   actors.set(actorName, { spec, ...built, identity: 0, prefixes: new Map([["root", { before: initial, after: initial }]]) });
  }
  const first = actors.values().next().value!;
  expect(first.state.errors.map((e) => basename(e.path)).sort()).toEqual(row.loadErrors ?? []);
  for (const [index, step] of row.steps.entries()) {
   const actorName = step.signal.actor ?? actorEntries[0]![0];
   const actor = actors.get(actorName)!;
   let { host, state, flows } = actor;
   const { spec, prefixes } = actor;
   const before = structuredClone(host.entries());
   const logBefore = readLog().length;
   const { event, fields = {}, call, isError } = step.signal;
   const got: Record<string, unknown> = {};
   const attribution = (reason?: string) => reason === undefined ? null : /— reflex (\S+)$/.exec(reason)?.[1] ?? reason;
   let reply: unknown;
   if (event === "branch" || event === "fork") {
    const target = event === "branch" ? step.signal.before! : step.signal.after!;
    const prefix = prefixes.get(target)!;
    selected = `${event}:${target}`;
    const entries = event === "branch" ? prefix.before : prefix.after;
    if (event === "fork") {
     actor.identity++;
     const rebuilt = await build(entries, actorName, spec, actor.identity);
     actor.host = host = rebuilt.host;
     actor.state = state = rebuilt.state;
     actor.flows = flows = rebuilt.flows;
     await host.emit("session_branch", { reason: "fork" });
    } else { host.useBranch(structuredClone(entries)); await host.emit("session_branch", { reason: "branch" }); }
   } else if (event === "compact") {
    await host.compact();
   } else if (event === "restore") {
    await host.emit("session_branch", { reason: "restore" });
   } else if (event === "pause" || event === "resume") {
    const count = host.entries().filter((e) => e.customType === "dev.reflex.pause").length;
    const changed = state.paused !== (event === "pause");
    await host.command()!.handler(event, host.ctx);
    const pause = host.entries().filter((e) => e.customType === "dev.reflex.pause");
    expect(pause.length).toBe(count + Number(changed));
    if (changed) expect(pause.at(-1)!.data).toEqual({ version: 1, paused: event === "pause" });
   } else if (event === "prompt") {
    const notifyBefore = host.notifies.length;
    const ingress = await host.emit("input", { text: fields.text ?? "" }) as { handled?: boolean } | undefined;
    if (ingress?.handled) {
     const note = host.notifies.slice(notifyBefore).find((m) => m.startsWith("reflex blocked:") || m.startsWith("reflex held:"));
     const raw = note?.replace(/^reflex (?:blocked|held): /, "");
     got.block = attribution(raw);
     got.reason = raw?.split("\n— reflex")[0] ?? null;
    } else {
     await host.emit("turn_start", {});
     reply = await host.emit("before_agent_start", { prompt: fields.text ?? "", systemPrompt: "system" });
     got.block = null;
     got.reason = null;
    }
   } else if (event === "tool") {
    const toolInput = { command: fields.command, path: fields.path, ...(fields.content !== undefined ? { content: fields.content } : {}) };
    if (call !== undefined) inputs.set(call, toolInput);
    host.append({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: call, name: fields.tool ?? "bash", arguments: toolInput }] } });
    reply = await host.emit("tool_call", { toolName: fields.tool ?? "bash", toolCallId: call, input: toolInput });
   } else if (event === "result") reply = await host.emit("tool_result", { toolName: fields.tool ?? "bash", toolCallId: call, input: call === undefined ? undefined : inputs.get(call), content: [{ type: "text", text: fields.text ?? "" }], isError: isError === true });
   else if (event === "stop") reply = await host.emit("session_stop", { text: fields.text ?? "" });
   else await host.emit("turn_start", {});
   const out = reply as { block?: boolean; reason?: string; decision?: string; message?: { content: string }; additionalContext?: string } | undefined;
   if (event === "tool") { got.block = attribution(out?.reason); got.reason = out?.reason?.split("\n— reflex")[0] ?? null; }
   if (event === "stop") got.stop = out?.decision === "block" ? attribution(out.reason) : null;
   const text = out?.message?.content ?? out?.additionalContext ?? "";
   got.context = text || null;
   got.text = [...text.matchAll(/Flow \S+, step "([^"]+)"/g)].map((m) => m[1]!).sort();
   got.bodies = Object.fromEntries([...text.matchAll(/Flow \S+, step "([^"]+)": ([^\n]*)/g)].map((m) => [m[1]!, m[2]!]));
   const emitted = readLog().slice(logBefore).filter((x): x is Extract<LogRow, { kind: "flow" }> => x.kind === "flow");
   got.divergence = emitted.filter((x) => x.event === "divergence").map((x) => `${x.step ?? "-"}|${x.reason ?? "-"}|${x.call ?? "-"}`);
   got.facts = emitted.filter((x) => x.event === "facts").map((x) => x.facts ?? {});
   got.reject = emitted.filter((x) => x.event === "reject").map((x) => x.reason ?? "");
   const live = projection(state, flows);
   got.state = readable(home, live, state.flows);
   const fresh = createSessionState();
   fresh.isSub = state.isSub;
   fresh.agent = structuredClone(state.agent);
   fresh.config = state.config;
   fresh.flows = state.flows;
   fresh.controlSessionId = state.controlSessionId; // pending-job restore is bound to the host session identity
   const restored = createFlowRuntime({ log: () => {}, persist: () => {}, notify: () => {}, config: () => fresh.config, toolCalls: () => fresh.sessionToolCalls, paused: () => fresh.paused, writer: () => fresh.controlSessionId, now, runId: () => `generation-${++generation}`, isSub: () => fresh.isSub, inherited: () => new Set(fresh.flowBinding ?? []) });
   const probe = makePi(root, { branch: structuredClone(host.entries()) });
   probe.ctx.agent = structuredClone(host.ctx.agent);
   await new SessionRuntime(probe.pi, fresh, restored).restoreSpent(probe.ctx as unknown as ExtensionContext);
   const rebuilt = projection(fresh, restored);
   expect({ row: row.id, step: index, actor: actorName, prefix: selected, state: live }).toEqual({ row: row.id, step: index, actor: actorName, prefix: selected, state: rebuilt });
   assertStep(row, index, got);
   if (step.label) prefixes.set(step.label, { before, after: structuredClone(host.entries()) });
  }
 } finally { if (previous === undefined) delete process.env.REFLEX_HOME; else process.env.REFLEX_HOME = previous; }
}
