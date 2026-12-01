// Offline flow replay over recorded OMP session JSONL (zero src/omp imports).
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { joinTail, outsideOf, parseSubagentBinding } from "../core/index.ts";
import { createFlowRuntime, type FlowEvent } from "../runtime/index.ts";
import { DEFAULT_CONFIG, type ActiveFlowRef, type ReflexScope, type WriteBinding } from "../types.ts";
import { createReplayRuleEvaluator, loadPackArtifacts, shadowActiveFlows, shadowFlowText, type Divergence, type LoadedPack, type PackArtifact } from "./replay.ts";
import { dispatchText, toolTargets } from "./targets.ts";

export { shadowFlowText };

export interface RunReplay {
 deliveries: number;
 multi: number;
 superseded: number;
 divergences: string[];
 flowDivergences: Divergence[];
 ruleDivergences: Divergence[];
 done: boolean;
 finalStep?: string;
 finalFlow?: string;
 diagnostics?: string[];
 steps: string[];
 activeFlowsSeen: ActiveFlowRef[];
}

export interface OmpReplayOptions {
 isSub?: boolean;
 task?: string;
 inherited?: string[];
 cwd?: string;
 home?: string;
 scope?: ReflexScope;
 respectShadow?: boolean;
 now?: number;
 runId?: () => string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function toolLine(tool: string, input: Record<string, unknown> | undefined): string {
 const target = str(input?.command) ?? str(input?.path) ?? str(input?.file_path);
 return `${tool} ${target ?? ""}`.trim();
}

export function readOmpResultOrder(sessionPath: string): Map<string, number> {
 const base = dirname(sessionPath);
 const order = new Map<string, number>();
 for (const log of readdirSync(base).filter((f) => /^log-.*\.jsonl$/.test(f)).sort()) {
  for (const line of readFileSync(join(base, log), "utf8").replace(/^\uFEFF/, "").split("\n")) {
   try {
    const r: unknown = JSON.parse(line);
    const call = isObj(r) && r.kind === "result" ? str(r.call) : undefined;
    if (call && !order.has(call)) order.set(call, order.size);
   } catch { /* blank or partial line */ }
  }
 }
 return order;
}

function textOf(content: unknown): string {
 if (typeof content === "string") return content;
 return Array.isArray(content) ? content.map((x) => (isObj(x) ? str(x.text) ?? "" : "")).join("\n") : "";
}

export function replaySessionPack(
 packInput: string | readonly PackArtifact[],
 rows: unknown[],
 resultOrder: Map<string, number> = new Map(),
 options: OmpReplayOptions = {},
): RunReplay {
 const loaded = loadPackArtifacts(packInput, options.scope ?? "pack");
 if (loaded.errors.length > 0) throw new Error(`flow: ${loaded.errors.join("\n")}`);
 return replayLoadedSession(loaded, rows, resultOrder, options);
}

function replayLoadedSession(loaded: LoadedPack, rows: unknown[], resultOrder: Map<string, number>, options: OmpReplayOptions = {}): RunReplay {
 const evaluateRules = createReplayRuleEvaluator(loaded.reflexes, options.respectShadow);

 const initRow = rows.find((r): r is Record<string, unknown> => isObj(r) && r.type === "session_init");
 const taskText = options.task ?? (initRow && typeof initRow.task === "string" ? initRow.task : undefined);
 const isSub = options.isSub ?? (initRow !== undefined);
 const home = options.home ?? homedir();
 const cwd = options.cwd ?? process.cwd();
 const parsedBind = taskText ? parseSubagentBinding(taskText, home) : undefined;
 const writeBinding: WriteBinding | undefined = parsedBind?.invalid ? { roots: [] } : parsedBind?.write;
 const inheritedKeys = [
  ...new Set([
   ...(options.inherited ?? []),
   ...(parsedBind && !parsedBind.invalid ? parsedBind.flows.map((f) => `${f.scope}/${f.id}`) : []),
  ]),
 ];

 const events: FlowEvent[] = [];
 let calls = 0;
 let now = options.now ?? 0;
 const diagnostics: string[] = [];
 const advanceClock = (row: Record<string, unknown>) => {
  if (options.now !== undefined || row.timestamp === undefined) return;
  const ts = typeof row.timestamp === "number" ? row.timestamp
   : typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
  if (Number.isFinite(ts)) now = Math.max(now, ts);
  else diagnostics.push(`invalid replay timestamp on ${isObj(row.message) ? String(row.message.role) : "session"} row: expected a finite number or date`);
 };
 const rt = createFlowRuntime({
  log: (r) => events.push(r),
  persist: () => {},
  notify: () => {},
  config: () => DEFAULT_CONFIG,
  toolCalls: () => calls,
  paused: () => false,
  now: () => now,
  ...(options.runId ? { runId: options.runId } : {}),
  isSub: () => isSub,
  inherited: () => new Set(inheritedKeys),
 });
 rt.sync(loaded.flows);
 const bindingError = isSub ? rt.activateInherited(inheritedKeys) : undefined;

 const out: RunReplay = {
  deliveries: 0,
  multi: 0,
  superseded: 0,
  divergences: [],
  flowDivergences: [],
  ruleDivergences: [],
  done: false,
  steps: [],
  activeFlowsSeen: [],
 };
 if (bindingError) {
  out.diagnostics = [bindingError];
  return out;
 }
 const seenActive = new Set<string>();
 const recordActive = (): ActiveFlowRef[] => {
  const af = shadowActiveFlows(rt.snapshot(), loaded.flows, calls, now, options.respectShadow, loaded.rawFlowStates, isSub);
  for (const ref of af) {
   const k = `${ref.key}#${ref.step}`;
   if (!seenActive.has(k)) { seenActive.add(k); out.activeFlowsSeen.push(ref); }
  }
  return af;
 };

 const evalRules = (event: "prompt" | "tool" | "result" | "stop", fields: Record<string, string | undefined>, af: ActiveFlowRef[], targetLabel: string | undefined, idx: number) => {
  const v = evaluateRules({ event, fields }, af);
  const hit = v?.block ?? v?.ask;
  if (hit) {
   const ruleKey = `${hit.reflex.scope}/${hit.reflex.id}`;
   const step = af[0]?.step;
   const div: Divergence = {
    kind: "rule",
    rule: ruleKey,
    action: hit.reflex.do === "ask" ? "ask" : "block",
    event,
    step,
    reason: hit.reflex.body,
    command: targetLabel,
    index: idx,
    activeFlows: af,
   };
   out.ruleDivergences.push(div);
   out.divergences.push(`${step ?? ruleKey} :: rule ${div.action} ${ruleKey}${targetLabel ? ` :: ${targetLabel}` : ""}`);
  }
 };

 let round = 0;
 const finishedRoots = new Set<string>();
 const haltedRoots = new Set<string>();
 const drain = (command?: string, deliver = true, callIndex = 0) => {
  if (deliver) rt.stepText();
  for (const e of events.splice(0)) {
   const root = e.stackRoot ?? e.flow;
   if (e.event === "start" || e.event === "reentry") {
    finishedRoots.delete(root);
    haltedRoots.delete(root);
   }
   if (e.event === "step") {
    out.deliveries++;
    round++;
    if (e.step) {
     out.steps.push(e.step);
     out.finalStep = e.step;
     out.finalFlow = e.flow;
    }
   }
   if (e.event === "done" && root === e.flow && (e.depth ?? 1) <= 1) finishedRoots.add(root);
   if (e.event === "stuck" || e.event === "brake" || e.event === "reject") haltedRoots.add(root);
   if (e.event === "divergence") {
    const reasonText = `${e.step} :: ${e.reason}${command ? ` :: ${command}` : ""}`;
    out.divergences.push(reasonText);
    const rawReason = e.reason ?? "";
    const m = /^act of step "([^"]+)" out of turn/.exec(rawReason);
    const isStop = !m && /stop at a non-terminal step/.test(rawReason);
    out.flowDivergences.push({
     kind: m ? "act" : isStop ? "stop" : "other",
     event: isStop ? "stop" : "tool",
     flow: e.flow,
     step: e.step,
     other: m?.[1],
     reason: reasonText,
     command,
     index: isStop ? calls : callIndex,
    });
   }
  }
 };
 const closeRound = () => { if (round > 1) { out.multi++; out.superseded += round - 1; } round = 0; };

 let started = false, sawResults = false;
 let index = 0;
 let lastSay: string | undefined;
 const toolHistory: string[] = [];
 let batch: { msg: Record<string, unknown>; row: Record<string, unknown> }[] = [];

 const applyResults = () => {
  const at = (m: Record<string, unknown>) => resultOrder.get(str(m.toolCallId) ?? "") ?? Number.MAX_SAFE_INTEGER;
  for (const { msg, row } of batch.sort((a, b) => at(a.msg) - at(b.msg))) {
   advanceClock(row);
   const resTool = str(msg.toolName);
   const text = textOf(msg.content);
   const isError = msg.isError === true;
   rt.start("result", { tool: resTool, text });
   rt.result(str(msg.toolCallId), text, isError);
   evalRules("result", { tool: resTool, text, error: isError ? "1" : undefined, ...(isSub ? { sub: "1" } : {}) }, recordActive(), undefined, index);
   drain(undefined, !rt.inFlight());
  }
  batch = [];
 };

 for (const row of rows) {
  if (!isObj(row) || row.type !== "message" || !isObj(row.message)) continue;
  const msg = row.message;
  if (msg.role === "user" && !started) {
   advanceClock(row);
   started = true;
   const promptText = textOf(msg.content);
   rt.start("prompt", { text: promptText });
   evalRules("prompt", { text: promptText, ...(isSub ? { sub: "1" } : {}) }, recordActive(), undefined, 0);
   drain();
  } else if (msg.role === "assistant") {
   applyResults();
   advanceClock(row);
   closeRound();
   if (sawResults) { rt.turn(); sawResults = false; }
   const contentList = Array.isArray(msg.content) ? msg.content : [];
   const sayParts = contentList.filter((x): x is Record<string, unknown> => isObj(x) && x.type === "text" && typeof x.text === "string").map((x) => x.text as string);
   if (sayParts.length > 0) lastSay = sayParts.join("\n");
   else if (typeof msg.content === "string") lastSay = msg.content;
   for (const c of contentList) {
    if (!isObj(c) || c.type !== "toolCall") continue;
    calls++;
    index++;
    const tool = str(c.name);
    const args = isObj(c.arguments) ? c.arguments : undefined;
    const command = str(args?.command);
    const targets = toolTargets(args);
    const path = targets[0];
    const content = str(args?.content) ?? (tool === "task" ? dispatchText(args) : undefined);
    const outside = writeBinding ? outsideOf(writeBinding, cwd, home, { tool: tool ?? "", targets, command }) : undefined;
    const fields: Record<string, string | undefined> = { tool, command, path, content, outside };
    const targetLabel = command ?? (path ? `${tool ?? "tool"} ${path}` : tool);
    const line = toolLine(tool ?? "", args);
    if (line) toolHistory.push(line);

    rt.start("tool", fields);
    const af = recordActive();
    evalRules("tool", { ...fields, ...(isSub ? { sub: "1" } : {}) }, af, targetLabel, index);
    rt.guardTool(fields, str(c.id));
    drain(targetLabel, true, index);
   }
  } else if (msg.role === "toolResult") {
   batch.push({ msg, row });
   sawResults = true;
  }
 }
 applyResults();
 closeRound();
 if (!isSub) {
  evalRules("stop", { text: lastSay ?? "", tools: toolHistory.join("\n"), session_tools: joinTail(toolHistory), tool_calls: String(calls) }, recordActive(), undefined, index);
  rt.stop();
  drain();
 }
 const snapshots = rt.snapshot();
 const pending = shadowActiveFlows(snapshots, loaded.flows, calls, now).at(-1);
 if (pending) {
  out.finalFlow = pending.key;
  out.finalStep = pending.step;
 }
 if (diagnostics.length > 0) out.diagnostics = diagnostics;
 out.done = diagnostics.length === 0 && haltedRoots.size === 0 && finishedRoots.size > 0 && snapshots.every((s) => !s.run.active);
 return out;
}

export function replaySession(flowText: string, rows: unknown[], resultOrder: Map<string, number> = new Map()): RunReplay {
 return replaySessionPack([{ path: "replay.md", content: flowText }], rows, resultOrder);
}
