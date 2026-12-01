// Offline flow replay over recorded Claude Code transcripts (zero src/claude-code imports).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { currentStep, evaluate, inspectFlow, isFlowFile, joinTail, outsideOf, parseReflex, parseSubagentBinding } from "../core/index.ts";
import { FLOW_DEPTH_CAP, FLOW_STABILIZE_CAP } from "../core/director.ts";
import { extractToolFields } from "../hooks/tools.ts";
import { createFlowRuntime, type FlowEvent } from "../runtime/index.ts";
import { DEFAULT_CONFIG, type ActiveFlowRef, type Fired, type Flow, type FlowRunSnapshot, type FlowSnapshot, type Reflex, type ReflexScope, type ReflexState, type Signal, type WriteBinding } from "../types.ts";

const toolFields = (name: string, input: unknown) => extractToolFields("claude-code", name, input);
const TTL_MS = { s: 1_000, m: 60_000, h: 3_600_000 } as const;

export interface PackArtifact { path: string; content: string }
export interface LoadedPack {
 flows: Flow[];
 reflexes: Reflex[];
 errors: string[];
 rawFlowStates: Map<string, ReflexState>;
}

export interface Divergence {
 kind: "act" | "stop" | "rule" | "other";
 event?: "prompt" | "tool" | "result" | "stop";
 flow?: string;
 step?: string;
 other?: string;
 rule?: string;
 action?: "block" | "ask";
 reason: string;
 command?: string;
 index: number;
 live?: boolean;
 activeFlows?: ActiveFlowRef[];
}

export function newReplayRefusal(before: readonly Divergence[], after: readonly Divergence[]): Divergence | undefined {
 const identity = (d: Divergence) => JSON.stringify([d.index, d.event, d.kind, d.flow, d.step, d.rule, d.action]);
 const existing = new Set(before.map(identity));
 return after.find((d) => !existing.has(identity(d)));
}

export interface Replay {
 divergences: Divergence[];
 ruleDivergences: Divergence[];
 done: boolean;
 finalStep?: string;
 finalFlow?: string;
 diagnostics?: string[];
 started: boolean;
 steps: string[];
 rescues: number;
 activeFlowsSeen: ActiveFlowRef[];
}

export interface ReplayOptions {
 isSub?: boolean;
 inherited?: string[];
 bindText?: string;
 cwd?: string;
 home?: string;
 scope?: ReflexScope;
 respectShadow?: boolean;
 now?: number;
 checkStopOnEnd?: boolean;
 runId?: () => string;
}

export function shadowFlowText(text: string): string {
 const norm = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
 const m = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(norm);
 if (!m) throw new Error("flow has no frontmatter");
 return `---\n${m[1]!.split("\n").filter((l) => !/^state:/.test(l)).concat("state: shadow").join("\n")}\n---\n${norm.slice(m[0].length)}`;
}

export function readPackArtifacts(input: string): PackArtifact[] {
 if (!statSync(input).isDirectory()) {
  return input.endsWith(".md") ? [{ path: input, content: readFileSync(input, "utf8") }] : [];
 }
 const out: PackArtifact[] = [];
 for (const entry of readdirSync(input, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
  const full = join(input, entry.name);
  if (entry.isDirectory()) out.push(...readPackArtifacts(full));
  else if (entry.isFile() && entry.name.endsWith(".md")) {
   out.push({ path: full, content: readFileSync(full, "utf8") });
  }
 }
 return out;
}

export function loadPackArtifacts(input: string | readonly PackArtifact[], scope: ReflexScope = "pack"): LoadedPack {
 const artifacts = (typeof input === "string" ? readPackArtifacts(input) : input)
  .filter((a) => {
   const name = basename(a.path);
   return name.endsWith(".md") && name !== "SKILL.md"
    && !(name === "recursive-tune-report.md" && a.content.startsWith("# Reflex Recursive Tune & Benchmark Report\n"));
  });

 const flows: Flow[] = [];
 const reflexes: Reflex[] = [];
 const errors: string[] = [];
 const rawFlowStates = new Map<string, ReflexState>();

 for (const item of artifacts) {
  if (isFlowFile(item.content)) {
   const parsed = inspectFlow(item.content, item.path, scope, true);
   if ("message" in parsed) errors.push(`${item.path}: ${parsed.message}`);
   else {
    rawFlowStates.set(`${parsed.flow.scope}/${parsed.flow.id}`, parsed.flow.state);
    parsed.flow.state = "shadow";
    flows.push(parsed.flow);
   }
  } else {
   const parsed = parseReflex(item.content, item.path, scope);
   if ("message" in parsed) errors.push(`${item.path}: ${parsed.message}`);
   else reflexes.push(parsed);
  }
 }
 return { flows, reflexes, errors, rawFlowStates };
}

export function shadowActiveFlows(
 snapshots: readonly FlowSnapshot[],
 flows: readonly Flow[],
 toolCalls: number,
 now: number = Date.now(),
 respectShadow = false,
 rawFlowStates?: ReadonlyMap<string, ReflexState>,
 isSub = false,
): ActiveFlowRef[] {
 const flowByKey = new Map<string, Flow>(flows.map((f) => [`${f.scope}/${f.id}`, f]));
 const out: ActiveFlowRef[] = [];
 const readerFor = (f: Flow, run: FlowRunSnapshot) => (name: string): string => {
  const fact = Object.hasOwn(run.facts, name) ? run.facts[name] : undefined;
  if (!fact) return "?";
  if (f.ttl && !f.returns?.some((r) => r.fact === name)) {
   const age = f.ttl.unit === "t" ? toolCalls - fact.calls : now - fact.ts;
   if (age >= f.ttl.n * (f.ttl.unit === "t" ? 1 : TTL_MS[f.ttl.unit])) return "?";
  }
  return fact.v;
 };
 const emitFrames = (initial: Array<{ key: string; flow: Flow; run: FlowRunSnapshot; parentStep?: string }>) => {
  let transitions = 0;
  const working = initial.map((fr) => ({ ...fr, run: { ...fr.run, facts: { ...fr.run.facts } } }));
  for (;;) {
   const top = working.at(-1);
   if (!top) return;
   const step = currentStep(top.flow, readerFor(top.flow, top.run));
   if (step?.run) {
    if (isSub) return;
    if (++transitions > FLOW_STABILIZE_CAP || working.length >= FLOW_DEPTH_CAP) return;
    const child = flows.find((x) => `${x.scope}/${x.id}` === step.run && x.start.event === "parent");
    if (!child) return;
    working.push({ key: `${child.scope}/${child.id}`, flow: child, run: { hash: child.hash, active: true, facts: {}, stuck: 0, blocks: 0 }, parentStep: step.name });
    continue;
   }
   if (step?.terminal && working.length > 1) {
    if (++transitions > FLOW_STABILIZE_CAP) return;
    const parent = working[working.length - 2]!;
    const target = parent.flow.returns?.find((r) => r.child === top.key);
    if (!target) return;
    working.pop();
    parent.run.facts[target.fact] = { v: step.terminal, ts: now, calls: toolCalls };
    continue;
   }
   break;
  }
  if (respectShadow && rawFlowStates && working.some((fr) => rawFlowStates.get(fr.key) === "shadow")) return;
  const leaf = working.at(-1)!;
  const leafStep = currentStep(leaf.flow, readerFor(leaf.flow, leaf.run));
  if (!leafStep || leafStep.terminal === "done") return;
  for (let i = 0; i < working.length; i++) {
   const frame = working[i]!;
   const frameStep = i + 1 < working.length ? working[i + 1]!.parentStep : leafStep.name;
   if (frameStep) out.push({ key: frame.key, step: frameStep });
  }
 };
 for (const snap of snapshots) {
  if (!snap.run.active) continue;
  if (snap.stack && snap.stack.frames.length > 0) {
   const frames: Array<{ key: string; flow: Flow; run: FlowRunSnapshot; parentStep?: string }> = [];
   let valid = true;
   for (const fr of snap.stack.frames) {
    const fl = flowByKey.get(fr.key);
    if (!fl) { valid = false; break; }
    frames.push({ key: fr.key, flow: fl, run: fr.run, ...(fr.parentStep !== undefined ? { parentStep: fr.parentStep } : {}) });
   }
   if (valid) emitFrames(frames);
  } else {
   if (respectShadow && rawFlowStates?.get(snap.key) === "shadow") continue;
   const flow = flowByKey.get(snap.key);
   if (!flow) continue;
   const step = currentStep(flow, readerFor(flow, snap.run));
   if (step && step.terminal !== "done") out.push({ key: snap.key, step: step.name });
  }
 }
 return out;
}

export function createReplayRuleEvaluator(reflexes: readonly Reflex[], respectShadow?: boolean) {
 const rules = reflexes.map((r): Reflex => !respectShadow && r.state === "shadow" ? { ...r, state: "active" } : r);
 const once = new Map<Reflex, number>();
 rules.forEach((r, index) => { if (r.once === "session" && r.state === "active") once.set(r, index); });
 const spend = ({ reflex }: Fired) => {
  const index = once.get(reflex);
  if (index === undefined) return;
  rules[index] = { ...reflex, state: "shadow" };
  once.delete(reflex);
 };
 return (signal: Signal, activeFlows: readonly ActiveFlowRef[]) => {
  if (rules.length === 0) return;
  const verdict = evaluate(rules, signal, DEFAULT_CONFIG, { activeFlows });
  const guard = verdict.block ?? verdict.ask;
  if (guard) spend(guard);
  else for (const inject of verdict.inject) spend(inject);
  return verdict;
 };
}

export function replayPack(
 packInput: string | readonly PackArtifact[],
 prompt: string,
 events: Record<string, any>[],
 options: ReplayOptions = {},
): Replay {
 const loaded = loadPackArtifacts(packInput, options.scope ?? "pack");
 if (loaded.errors.length > 0) throw new Error(`flow: ${loaded.errors.join("\n")}`);
 return replayLoadedPack(loaded, prompt, events, options);
}

function replayLoadedPack(loaded: LoadedPack, prompt: string, events: Record<string, any>[], options: ReplayOptions = {}): Replay {
 const evaluateRules = createReplayRuleEvaluator(loaded.reflexes, options.respectShadow);

 const isSub = options.isSub ?? events.some((e) => typeof e?.agent_id === "string" && e.agent_id.length > 0);
 const home = options.home ?? homedir();
 const cwd = options.cwd ?? process.cwd();
 const parsedBind = options.bindText ? parseSubagentBinding(options.bindText, home) : undefined;
 const writeBinding: WriteBinding | undefined = parsedBind?.invalid ? { roots: [] } : parsedBind?.write;
 const inheritedKeys = [
  ...new Set([
   ...(options.inherited ?? []),
   ...(parsedBind && !parsedBind.invalid ? parsedBind.flows.map((f) => `${f.scope}/${f.id}`) : []),
  ]),
 ];

 const rows: FlowEvent[] = [];
 let calls = 0;
 const now = options.now ?? Date.now();
 const rt = createFlowRuntime({
  log: (r) => rows.push(r),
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

 const out: Replay = { divergences: [], ruleDivergences: [], done: false, started: false, steps: [], rescues: 0, activeFlowsSeen: [] };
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

 const evalRules = (event: "prompt" | "tool" | "result" | "stop", fields: Record<string, string | undefined>, af: ActiveFlowRef[], command: string | undefined, idx: number) => {
  const v = evaluateRules({ event, fields }, af);
  const hit = v?.block ?? v?.ask;
  if (hit) {
   const ruleKey = `${hit.reflex.scope}/${hit.reflex.id}`;
   const ruleStep = af.find((ref) => hit.reflex.when.some((clause) => clause.kind === "flow" && !clause.negated
    && ref.key === `${clause.scope}/${clause.id}` && (clause.step === undefined || ref.step === clause.step)));
   const div: Divergence = {
    kind: "rule",
    rule: ruleKey,
    action: hit.reflex.do === "ask" ? "ask" : "block",
    event,
    step: (ruleStep ?? af[0])?.step,
    reason: hit.reflex.body,
    command,
    index: idx,
    activeFlows: af,
   };
   out.ruleDivergences.push(div);
   out.divergences.push(div);
  }
 };

 const called = new Map<string, { tool: string; label: string; index: number }>();
 const toolHistory: string[] = [];
 let index = 0;
 let sawStopHook = false;
 const finishedRoots = new Set<string>();
 const haltedRoots = new Set<string>();
 let lastSay: string | undefined;
 let lastMessage: string | undefined, sawResults = false;

 const drain = (command?: string, deliver = true) => {
  if (deliver) rt.stepText();
  for (const r of rows.splice(0)) {
   const root = r.stackRoot ?? r.flow;
   if (r.event === "start" || r.event === "reentry") {
    out.started = true;
    finishedRoots.delete(root);
    haltedRoots.delete(root);
   }
   if (r.event === "step" && r.step) {
    out.steps.push(r.step);
    out.finalStep = r.step;
    out.finalFlow = r.flow;
   }
   if (r.event === "done" && root === r.flow && (r.depth ?? 1) <= 1) finishedRoots.add(root);
   if (r.event === "stuck" || r.event === "brake" || r.event === "reject") haltedRoots.add(root);
   if (r.event === "divergence") {
    const reason = r.reason ?? "";
    const m = /^act of step "([^"]+)" out of turn/.exec(reason);
    const kind = m ? "act" : /^stop/.test(reason) ? "stop" : "other";
    const call = r.call ? called.get(r.call) : undefined;
    out.divergences.push({ kind, event: kind === "stop" ? "stop" : "tool", flow: r.flow, step: r.step, other: m?.[1], reason, command: call?.label ?? command, index: call?.index ?? index });
   }
  }
 };

 rt.start("prompt", { text: prompt });
 evalRules("prompt", { text: prompt, ...(isSub ? { sub: "1" } : {}) }, recordActive(), undefined, 0);
 drain();

 for (const e of events) {
  if (e.type === "assistant") {
   const id = e.message?.id;
   if (id !== lastMessage && sawResults) { rt.turn(); sawResults = false; drain(); }
   lastMessage = id;
   const content: any[] = Array.isArray(e.message?.content) ? e.message.content : [];
   const sayParts = content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text as string);
   if (sayParts.length > 0) lastSay = sayParts.join("\n");
   else if (typeof e.message?.content === "string") lastSay = e.message.content;
   const uses = content.filter((c) => c?.type === "tool_use");
   for (const u of uses) {
    calls++;
    index++;
    const { tool, command, path, content: contentText } = toolFields(typeof u.name === "string" ? u.name : "", u.input);
    const outside = writeBinding ? outsideOf(writeBinding, cwd, home, { tool, targets: path ? [path] : [], command }) : undefined;
    const fields: Record<string, string | undefined> = { tool, command, path, content: contentText, outside };
    const targetLabel = command ?? (path ? `${tool} ${path}` : tool);
    if (typeof u.id === "string") called.set(u.id, { tool, label: targetLabel, index });
    const line = `${tool} ${command ?? path ?? ""}`.trim();
    if (line) toolHistory.push(line);

    rt.start("tool", fields);
    const af = recordActive();
    evalRules("tool", { ...fields, ...(isSub ? { sub: "1" } : {}) }, af, targetLabel, index);
    rt.guardTool(fields, u.id);
    drain(command ?? `${tool} ${path ?? ""}`);
   }
  } else if (e.type === "system" && e.subtype === "hook_response" && e.hook_event === "Stop") {
   sawStopHook = true;
   if (!isSub) {
    evalRules("stop", { text: lastSay ?? "", tools: toolHistory.join("\n"), session_tools: joinTail(toolHistory), tool_calls: String(calls) }, recordActive(), undefined, index);
    rt.stop();
    const before = out.divergences.length;
    drain();
    if (/"decision"\s*:\s*"block"/.test(String(e.output ?? e.stdout ?? ""))) {
     for (const d of out.divergences.slice(before)) if (d.kind === "stop") d.live = true;
    }
   }
  } else if (e.type === "user" && Array.isArray(e.message?.content)) {
   let any = false;
   for (const c of e.message.content) {
    if (c?.type !== "tool_result") continue;
    any = true;
    const call = typeof c.tool_use_id === "string" ? called.get(c.tool_use_id) : undefined;
    const resTool = call?.tool;
    const text = typeof c.content === "string" ? c.content : Array.isArray(c.content) ? c.content.map((x: any) => x?.text ?? "").join("\n") : "";
    const isError = c.is_error === true;
    rt.start("result", { tool: resTool, text });
    rt.result(c.tool_use_id, text, isError);
    evalRules("result", { tool: resTool, text, error: isError ? "1" : undefined, ...(isSub ? { sub: "1" } : {}) }, recordActive(), call?.label, call?.index ?? index);
    drain(call?.label, false);
   }
   if (any) sawResults = true;
  }
 }
 if (sawResults) { rt.turn(); drain(); }
 if (!sawStopHook && options.checkStopOnEnd && !isSub) {
  evalRules("stop", { text: lastSay ?? "", tools: toolHistory.join("\n"), session_tools: joinTail(toolHistory), tool_calls: String(calls) }, recordActive(), undefined, index);
  rt.stop();
  drain();
 }
 drain();
 out.done = finishedRoots.size > 0 && haltedRoots.size === 0 && rt.snapshot().every((s) => !s.run.active);
 if (out.done) {
  out.rescues = out.divergences.filter((d) => d.live && d.kind === "stop").length;
  out.divergences = out.divergences.filter((d) => !(d.live && d.kind === "stop"));
 }
 return out;
}

export function replay(flowText: string, prompt: string, events: Record<string, any>[]): Replay {
 return replayPack([{ path: "replay.md", content: flowText }], prompt, events);
}

function parseLines(path: string, timingFields: readonly string[]): Record<string, unknown>[] {
 return readFileSync(path, "utf8").replace(/^\uFEFF/, "").split("\n").flatMap((line, index) => {
  if (!line.trim()) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { return []; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const row = parsed as Record<string, unknown>;
  for (const field of timingFields) {
   if (Object.hasOwn(row, field) && !Number.isFinite(row[field])) {
    throw new Error(`${path}:${index + 1}: ${field} must be a finite number`);
   }
  }
  return [row];
 });
}

export interface RunRow { id: string; task: string; arm: string; rep: number; pass: boolean; prompt?: string; error?: string }

export function replayResults(
 packOrFlow: string | readonly PackArtifact[],
 prompt: string | (() => string),
 dir: string,
 pick: (r: RunRow) => boolean,
 options?: ReplayOptions,
): { run: RunRow; replay: Replay }[] {
 const rows = parseLines(join(dir, "results.jsonl"), ["seconds"]) as unknown as RunRow[];
 const isPackPath = typeof packOrFlow === "string" && !packOrFlow.includes("\n") && existsSync(packOrFlow);
 const input: string | readonly PackArtifact[] = isPackPath || Array.isArray(packOrFlow)
  ? packOrFlow
  : [{ path: "replay.md", content: packOrFlow as string }];
 const loaded = loadPackArtifacts(input, options?.scope ?? "pack");
 if (loaded.errors.length > 0) throw new Error(`flow: ${loaded.errors.join("\n")}`);
 return rows.filter((r) => !r.error && pick(r)).map((run) => ({
  run,
  replay: replayLoadedPack(loaded, run.prompt ?? (typeof prompt === "string" ? prompt : prompt()), parseLines(join(dir, "runs", `${run.id}.jsonl`), ["duration_ms", "duration_api_ms"]), options),
 }));
}

export function summarize(rs: { run: RunRow; replay: Replay }[]): { passing: number; falseBlocked: number; falseBlocks: number; failing: number; caught: number; doneOnPass: number; rescues: number } {
 const pass = rs.filter((r) => r.run.pass);
 const fail = rs.filter((r) => !r.run.pass);
 return {
  passing: pass.length,
  falseBlocked: pass.filter((r) => r.replay.divergences.length > 0).length,
  falseBlocks: pass.reduce((a, r) => a + r.replay.divergences.length, 0),
  failing: fail.length,
  caught: fail.filter((r) => r.replay.divergences.length > 0).length,
  doneOnPass: pass.filter((r) => r.replay.done).length,
  rescues: rs.reduce((a, r) => a + r.replay.rescues, 0),
 };
}
