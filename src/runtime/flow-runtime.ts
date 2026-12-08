// Flow runtime (SPEC §13.6) — adapter-side state machine over the pure core in core/flow.ts.
// Adapter event and command boundaries catch failures. The runtime holds no I/O of
// its own beyond the injected deps (log append, session-entry persist, notify).

import { asyncResultText } from "./async-result.ts";
import { literalArgv } from "../core/source.ts";
import { createHash, randomUUID } from "node:crypto";
import type { SessionEntry } from "./session-store.ts";
import { FLOW_STOP_TYPE, FLOW_STUCK_TYPE, FLOW_TYPE } from "./session-store.ts";
import { currentStep, factBlock, FLOW_DEFAULT_FIELD, instantiateFlow, matcherHits, stepActHits, stripFactTrailers, whenMetadataHolds } from "../core/index.ts";
import type { ActiveFlowRef, Config, ExternalFlowObservation, Flow, FlowClaim, FlowLogEvent, FlowMatcher, FlowStep, FlowCallBinding, FlowRunSnapshot, FlowSnapshot, FlowStackSnapshot, FlowResult, HostProvider, HostProviderContext } from "../types.ts";
import type { ForecastFrame } from "../core/forecast.ts";
import { FLOW_DEPTH_CAP, FLOW_ROOT_CAP, FLOW_STABILIZE_CAP, freshFlowRun, validFlowStack } from "../core/director.ts";
import { DEFAULT_PROVIDER_TIMEOUT_MS, collectClaim, hasProviderHook, runBounded, sanitizeClaim } from "./providers.ts";

export { FLOW_STOP_TYPE, FLOW_STUCK_TYPE, FLOW_TYPE, type SessionEntry };

type Run = FlowRunSnapshot;
/** What a tool call looked like to each active flow at call time; consumed by its result. */
interface Binding {
 source?: { argv: string[]; run: string };
 run: Run;
 from: boolean;
 /** matched both `from:` and the flow's `shared:`: may overlap other shared producers */
 shared: boolean;
 step?: string;
 act: boolean;
 /** admitted as a read (SPEC §13.6) at a step other than its own: the read step whose `sets:` its result applies */
 read?: string;
 /** call fields recorded at admission (`tool`, `command`, `path`) so `ok:` conditions can be evaluated at result time */
 fields: { tool?: string; command?: string; path?: string };
 paths?: readonly string[];
 args?: Record<string, unknown>;
 rootGen?: string;
 frame?: string;
}

export interface FlowEvent {
 flow: string;
 hash: string;
 event: FlowLogEvent;
 step?: string;
 facts?: Record<string, string>;
 delivered?: boolean;
 recap?: boolean;
 reason?: string;
 call?: string;
 job?: string;
 intake?: "tool-result" | "async-result" | "source";
 err?: string;
 disposition?: FlowStackSnapshot["disposition"];
 stackRoot?: string;
 depth?: number;
 child?: string;
 terminal?: "done" | "wait" | "user";
 yieldOwner?: FlowStackSnapshot["yieldOwner"];
 forceStage?: NonNullable<FlowStackSnapshot["force"]>["stage"];
}

export interface FlowDeps {
 log(row: FlowEvent): void;
 persist(customType: string, data: unknown): void;
 notify(message: string): void;
 config(): Config;
 toolCalls(): number;
 paused(): boolean;
 /** Deterministic clock for fact timestamps and TTL (replay/conformance seam; defaults to Date.now). */
 now?(): number;
 /** Unknown unless the host rulebook explicitly establishes free named tool choice. */
 nativeToolChoice?(): "named" | "none" | "unknown";
 /** True only when the host actually delivered the request. Never executes a tool. */
 requestTool?(tool: string): boolean;
 writer?(): string;
 /** Deterministic run generations (conformance/replay seam; defaults to randomUUID). */
 runId?(): string;
 /** Subagent session isolation predicate (SPEC §13.5). */
 isSub?(): boolean;
 /** Inherited flow keys (`<scope>/<id>`) bound via `reflex-bind: flow=...` (SPEC §12.1). */
 inherited?(): ReadonlySet<string>;
 /** Runtime metadata (`kind`, `model`, `env`) for flow `when:` evaluation (SPEC §3). */
 runtimeContext?(): { kind?: string; model?: string; env?: string };
 /** Host-confirmed session claim read by `key:` flows (SPEC §13.5); absent = no claim, so keyed flows never start. */
 claim?(): FlowClaim | undefined;
 /** Host providers for external flow observation and claim resolution (SPEC §12.2). */
 providers?: readonly HostProvider[];
 providerContext?(): HostProviderContext;
 providerTimeoutMs?: number;
}

export type FlowToolExtra = { paths?: readonly string[]; args?: Record<string, unknown> };

export interface FlowRuntime {
 sync(next: Flow[]): void;
 restore(entries: readonly SessionEntry[], preserveBindings?: boolean): void;
 /** Detached durable projection for lifecycle diagnostics and replay checks. */
 snapshot(): FlowSnapshot[];
 /** Resolve all inherited keys, activate parent/prompt flows atomically, or return a binding error. */
 activateInherited(keys: readonly string[]): string | undefined;
 /** Activate `start: parent` flows declared in an active role profile once per session (SPEC §8.2). */
 activateProfileFlows(keys: readonly string[]): void;
 start(event: Flow["start"]["event"], fields: Record<string, string | undefined>, extra?: FlowToolExtra): void;
 /** Turn boundary (SPEC §13.6): releases producer bindings admitted in earlier turns. */
 turn(): void;
 stepText(): string;
 /** SPEC §13.6: an admitted call of an active run has not resulted yet (its batch is still running). */
 inFlight(): boolean;
 wouldBlockTool(fields: Record<string, string | undefined>, extra?: FlowToolExtra): boolean;
 /** Project external host state from registered providers into matching flows (SPEC §12.2). */
 observeExternalFlows(ctx: HostProviderContext, current: () => boolean): Promise<void>;
 /** Predict a refusal from fresh tool starts without starting, reentering, or binding any live run. */
 previewToolStartBlock(fields: Record<string, string | undefined>, extra?: FlowToolExtra): string | undefined;
 guardTool(fields: Record<string, string | undefined>, call: string | undefined, extra?: FlowToolExtra): string | undefined;
 result(call: string | undefined, text: string, isError: boolean, phase?: FlowResult["phase"], job?: FlowResult["job"] & {overlapped?: boolean}): void;
 asyncResult(jobs: {job: string; text: string; state: "running" | "completed" | "failed" | "cancelled"; incomplete?: boolean; type?: "bash"; durationMs?: number}[], reason?: string): void;
 stop(): string | undefined;
 summary(): string[];
 forecastFrames(): ForecastFrame[];
 /** Active, unpaused, non-shadow flow frames (`{ key, step }[]`), optionally previewing a prompt or tool start without mutating state. */
 activeFlows(preview?: { event: "prompt" | "tool"; fields: Record<string, string | undefined>; paths?: readonly string[]; args?: Record<string, unknown> }): ActiveFlowRef[];
 /**
  * Process-per-event hosts (Claude Code hooks): the JSON-safe binding a `guardTool` admission
  * recorded for `call`, to be re-imported by the process that later receives its result.
  */
 exportBinding(call: string): ExportedBinding | undefined;
 /** Re-attach an exported binding. A binding from a run that has since been restarted keeps
  * the "previous flow run" semantics: it never matches the current run. */
 importBinding(call: string, data: unknown): void;
}

/** Serialized {@link Binding} (and `key:` start call bindings): the run is named by its generation, not held by reference. */
export type ExportedBinding = Record<
 string,
 Omit<FlowCallBinding, "fields"> & {
  fields: FlowCallBinding["fields"] & { outside?: string };
  keyedStart?: true;
  flowHash?: string;
 }
>;

const FORBIDDEN_EXT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_PROVIDER_IDS = new Set(["__proto__", "constructor", "prototype", "_reflex", "host"]);
const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const setOwnProperty = (obj: Record<string, unknown>, key: string, value: unknown): void => {
 Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
};
function cloneOwnRecord(src: Record<string, unknown>): Record<string, unknown> {
 const out: Record<string, unknown> = {};
 for (const key of Object.keys(src)) {
  if (FORBIDDEN_EXT_KEYS.has(key)) continue;
  setOwnProperty(out, key, src[key]);
 }
 return out;
}
const reflexExt = (run: Run): { released?: boolean; externalOwned?: boolean } | undefined => {
 if (!isPlainObject(run.ext) || !Object.hasOwn(run.ext, "_reflex")) return undefined;
 const raw = run.ext._reflex;
 return isPlainObject(raw) ? (raw as { released?: boolean; externalOwned?: boolean }) : undefined;
};
const isReleased = (run: Run): boolean => {
 const r = reflexExt(run);
 return r !== undefined && Object.hasOwn(r, "released") && r.released === true;
};
const isExternalOwned = (run: Run): boolean => {
 const r = reflexExt(run);
 return r !== undefined && Object.hasOwn(r, "externalOwned") && r.externalOwned === true;
};

/** Neutral snapshot key for host-owned ledger state (SPEC §13.8). */
const HOST_EXT_KEY = "host";

type LegacyRun = Run & { ledgerId?: unknown; ledgerMarker?: unknown; ledgerHistory?: unknown; ledgerReleased?: unknown };
function normalizeRunExt(run: Run): void {
 const r = run as LegacyRun;
 if (r.ext !== undefined && !isPlainObject(r.ext)) delete r.ext;
 const hasLegacy = Object.hasOwn(r, "ledgerId") || Object.hasOwn(r, "ledgerMarker") || Object.hasOwn(r, "ledgerHistory") || Object.hasOwn(r, "ledgerReleased");
 const legacyId = Object.hasOwn(r, "ledgerId") && typeof r.ledgerId === "string" ? r.ledgerId : undefined;
 const legacyMarker = Object.hasOwn(r, "ledgerMarker") && typeof r.ledgerMarker === "string" ? r.ledgerMarker : undefined;
 const legacyHistory = Object.hasOwn(r, "ledgerHistory") && Array.isArray(r.ledgerHistory) && r.ledgerHistory.every((x) => typeof x === "string")
  ? [...r.ledgerHistory]
  : undefined;
 const legacyReleased = Object.hasOwn(r, "ledgerReleased") && typeof r.ledgerReleased === "boolean" ? r.ledgerReleased : undefined;
 if (hasLegacy) {
  delete r.ledgerId;
  delete r.ledgerMarker;
  delete r.ledgerHistory;
  delete r.ledgerReleased;
 }
 const extracted: Record<string, unknown> = {};
 if (legacyId !== undefined) extracted.ledgerId = legacyId;
 if (legacyMarker !== undefined) extracted.ledgerMarker = legacyMarker;
 if (legacyHistory !== undefined) extracted.ledgerHistory = legacyHistory;
 if (legacyReleased !== undefined) extracted.ledgerReleased = legacyReleased;
 if (Object.keys(extracted).length > 0) {
  const ext: Record<string, unknown> = isPlainObject(r.ext) ? cloneOwnRecord(r.ext) : {};
  ext[HOST_EXT_KEY] = { ...(isPlainObject(ext[HOST_EXT_KEY]) ? cloneOwnRecord(ext[HOST_EXT_KEY]) : {}), ...extracted };
  const rawReflex = Object.hasOwn(ext, "_reflex") && isPlainObject(ext._reflex) ? ext._reflex : undefined;
  const existingReflex: Record<string, boolean> = {};
  if (rawReflex && Object.hasOwn(rawReflex, "released") && rawReflex.released === true) existingReflex.released = true;
  if (rawReflex && Object.hasOwn(rawReflex, "externalOwned") && rawReflex.externalOwned === true) existingReflex.externalOwned = true;
  if (legacyReleased === true) existingReflex.released = true;
  if (legacyId !== undefined || legacyMarker !== undefined) existingReflex.externalOwned = true;
  if (Object.keys(existingReflex).length > 0) ext._reflex = existingReflex;
  r.ext = ext;
 }
 if (isPlainObject(r.ext)) {
  if (Object.hasOwn(r.ext, "_reflex")) {
   const rawReflex = r.ext._reflex;
   if (!isPlainObject(rawReflex)) {
    delete r.ext._reflex;
   } else {
    const cleaned: Record<string, boolean> = {};
    if (Object.hasOwn(rawReflex, "released") && rawReflex.released === true) cleaned.released = true;
    if (Object.hasOwn(rawReflex, "externalOwned") && rawReflex.externalOwned === true) cleaned.externalOwned = true;
    if (Object.keys(cleaned).length > 0) r.ext._reflex = cleaned;
    else delete r.ext._reflex;
   }
  }
  for (const badKey of FORBIDDEN_EXT_KEYS) {
   if (Object.hasOwn(r.ext, badKey)) delete r.ext[badKey];
  }
  if (Object.keys(r.ext).length === 0) delete r.ext;
 }
}

const TTL_MS = { s: 1_000, m: 60_000, h: 3_600_000 } as const;
const keyOf = (f: Flow) => `${f.scope}/${f.id}`;
const SHELL_META = /[;&|<>`$\n()]/;
/** A lone `<bin> [subcommand…] -h|--help` call only prints usage: never an act, in turn or out of it. The help flag
 * must be the final token of the command proper and no other token may be a flag, so `sort -h file` or `journal --since 1d -h` still gate.
 * Seat evidence: of 3,053 blocked help calls, 481 failed only on a trailing `2>&1` and 1,500 only on a pipe, so an
 * optional `2>&1`, one read-only filter (`head`/`tail` with simple numeric args, `sed -n <range>`) and an optional
 * `less`/`more` pager stay usage. The redirect needs a preceding blank so it cannot split a token: bash
 * reads `--help2>&1` as the argument `--help2`, never a lone help flag. Suffixes peel right-to-left;
 * the command proper keeps the #223 no-operators rule. */
const PAGER = /\s*\|\s*(?:less|more)\s*$/;
const FILTER = /\s*\|\s*(?:(?:head|tail)(?:\s+(?:-n\s+\d+|-?\d+))?|sed\s+-n\s+'?\d+(?:,\d+)?[pd]'?)\s*$/;
const REDIRECT = /[ \t]+2>&1\s*$/; // horizontal whitespace only: `--help2>&1` is one token to bash
const isUsageCall = (command: string | undefined): boolean => {
 if (command === undefined) return false;
 let rest = command.trim();
 if (PAGER.test(rest)) rest = rest.replace(PAGER, "");
 if (FILTER.test(rest)) rest = rest.replace(FILTER, "");
 if (REDIRECT.test(rest)) rest = rest.replace(REDIRECT, "");
 if (SHELL_META.test(rest)) return false;
 const tokens = rest.split(/\s+/);
 const last = tokens.pop();
 return (last === "-h" || last === "--help") && tokens.length > 0 && tokens.every((t) => !t.startsWith("-"));
};
 class BoundFlowRuntime implements FlowRuntime {
 #flows: Flow[] = [];
 readonly #instantiated = new Map<string, Flow>();
 /** False until the first sync(): an empty #flows then means "no inventory loaded yet", not "nothing loads". */
 #synced = false;
 readonly #runs = new Map<string, Run>();
 readonly #stacks = new Map<string, FlowStackSnapshot>();
 #transaction = false;
 /** Stack roots mutated inside the current result transaction; only these are re-persisted. */
 readonly #dirty = new Set<string>();
 readonly #atomic = new Set<Run>();
 /** `key:` flows: runs of other claims, by flow key then claim key; inert until their claim resumes (SPEC §13.5). */
 readonly #parked = new Map<string, Map<string, Run>>();
 /** `key:` start calls awaiting their result, by call then flow key: the admission fields (SPEC §13.5). */
 readonly #keyed = new Map<string, Record<string, { flowHash: string; fields: Record<string, string | undefined>; extra?: FlowToolExtra }>>();
 readonly #bound = new Map<string, Record<string, Binding>>();
 /** Re-reading a retained stale snapshot must not repeat its discard evidence. */
 readonly #discarded = new Map<string, string>();
 #observeQueue: Promise<void> = Promise.resolve();
 #now(): number { return this.#deps.now?.() ?? Date.now(); }
 #newRunId(): string { return this.#deps.runId?.() ?? randomUUID(); }
 // Stop blocks count per Run (see Run.blocks), not per runtime.
 readonly #deps: FlowDeps;

 constructor(deps: FlowDeps) {
  this.#deps = deps;
  // Preserve the factory's detached-call contract without per-call binding.
  this.sync = this.sync.bind(this);
  this.restore = this.restore.bind(this);
  this.activateInherited = this.activateInherited.bind(this);
  this.activateProfileFlows = this.activateProfileFlows.bind(this);
  this.start = this.start.bind(this);
  this.turn = this.turn.bind(this);
  this.stepText = this.stepText.bind(this);
  this.inFlight = this.inFlight.bind(this);
  this.wouldBlockTool = this.wouldBlockTool.bind(this);
  this.previewToolStartBlock = this.previewToolStartBlock.bind(this);
  this.guardTool = this.guardTool.bind(this);
  this.result = this.result.bind(this);
  this.asyncResult = this.asyncResult.bind(this);
  this.stop = this.stop.bind(this);
  this.summary = this.summary.bind(this);
  this.forecastFrames = this.forecastFrames.bind(this);
  this.activeFlows = this.activeFlows.bind(this);
  this.exportBinding = this.exportBinding.bind(this);
  this.importBinding = this.importBinding.bind(this);
  this.observeExternalFlows = this.observeExternalFlows.bind(this);
 }


 #eligible(f: Flow): boolean {
  const subOk = this.#deps.isSub?.()
   ? f.when.some((c) => c.kind === "sub") || (this.#deps.inherited?.().has(keyOf(f)) ?? false)
   : !f.when.some((c) => c.kind === "sub");
  if (!subOk) return false;
  return whenMetadataHolds(f.when, this.#deps.runtimeContext?.());
 }

 #resolveChild(baseChild: Flow, parentFlow: Flow, parentStep: FlowStep): Flow | undefined {
  if (!baseChild.params?.length && !parentStep.runArgs) return baseChild;
  const cacheKey = `${baseChild.hash}\0${parentFlow.hash}\0${parentStep.name}`;
  const cached = this.#instantiated.get(cacheKey);
  if (cached) return cached;
  const inst = instantiateFlow(baseChild, parentStep.runArgs);
  if ("message" in inst) return undefined;
  this.#instantiated.set(cacheKey, inst);
  return inst;
 }

 #flowForFrame(stack: FlowStackSnapshot, frameIndex: number): Flow | undefined {
  const frame = stack.frames[frameIndex];
  if (!frame) return undefined;
  const base = this.#flows.find((x) => keyOf(x) === frame.key);
  if (!base) return undefined;
  if (frameIndex === 0) return base;
  const parentFlow = this.#flowForFrame(stack, frameIndex - 1);
  if (!parentFlow) return undefined;
  const parentStep = parentFlow.steps.find((s) => s.name === frame.parentStep && s.run === frame.key);
  if (!parentStep) return undefined;
  return this.#resolveChild(base, parentFlow, parentStep);
 }

 #stackFor(run: Run): [string, FlowStackSnapshot] | undefined {
  for (const entry of this.#stacks) if (entry[1].frames.some(frame => frame.run === run)) return entry;
  return undefined;
 }
 #rootKey(f: Flow, run: Run): string { return this.#stackFor(run)?.[0] ?? keyOf(f); }
 #deliverable(f: Flow, run?: Run): boolean {
  const stack = run && this.#stackFor(run)?.[1];
  return !this.#deps.paused() && f.state === "active" && (!stack || stack.frames.every(frame => this.#flows.find(f => keyOf(f) === frame.key)?.state === "active"));
 }

 // The root envelope remains unchanged; all frame mutations are saved atomically beside it.
 // An async completion in progress (#atomic) defers its own snapshot until facts and pending removal are final.
 #save(f: Flow, run: Run): void {
  if (this.#atomic.has(run)) return;
  const entry = this.#stackFor(run);
  if (!entry) return this.#deps.persist(FLOW_TYPE, { key: keyOf(f), run: structuredClone(run) });
  const [key, stack] = entry;
  if (this.#transaction) { this.#dirty.add(key); return; }
  this.#deps.persist(FLOW_TYPE, structuredClone({ key, run: stack.frames[0]!.run, stack }));
 }
 #emit(f: Flow, event: FlowLogEvent, extra: Omit<FlowEvent, "flow" | "hash" | "event"> = {}, run?: Run): void {
  const stack = run ? this.#stackFor(run) : undefined;
  this.#deps.log({ flow: keyOf(f), hash: f.hash, event, ...(stack ? { stackRoot: stack[0], depth: stack[1].frames.length, disposition: stack[1].disposition } : {}), ...(this.#intakeJob ? { job: this.#intakeJob, intake: "async-result" as const } : {}), ...extra });
 }

 /** Fact reader with ttl expiry: an expired or unset fact reads as `?`. */
 #reader(f: Flow, run: Run): (name: string) => string {
  return (name: string): string => {
   const fact = Object.hasOwn(run.facts, name) ? run.facts[name] : undefined; // `constructor` etc. are fact names, not prototype members
   if (!fact) return "?";
    if (f.ttl && !f.returns?.some(r => r.fact === name)) {
     const age = f.ttl.unit === "t" ? this.#deps.toolCalls() - fact.calls : this.#now() - fact.ts;
    if (age >= f.ttl.n * (f.ttl.unit === "t" ? 1 : TTL_MS[f.ttl.unit])) return "?";
   }
   return fact.v;
  };
 }

 /** Every live run: a singleton's run, or each frame of a stack. */
 #allRuns(): Run[] {
  return [...this.#runs].flatMap(([key, root]) => this.#stacks.get(key)?.frames.map(frame => frame.run) ?? [root]);
 }

 #activeRuns(): [Flow, Run][] {
  return this.#flows.flatMap((root) => {
   const run = this.#runs.get(keyOf(root));
   if (!run?.active) return [];
   const stack = this.#stacks.get(keyOf(root));
   const f = stack ? this.#flowForFrame(stack, stack.frames.length - 1) : root;
   const leaf = stack?.frames.at(-1);
   return f ? [[f, leaf?.run ?? run] as [Flow, Run]] : [];
  });
 }

 /** Push/pop before exposing an instruction. No intermediate body escapes the batch barrier. */
 #settle(): void {
  for (const [key, stack] of this.#stacks) {
   const root = stack.frames[0]!.run;
   if (!root.active) continue;
   let transitions = 0;
   for (;;) {
    const frameIdx = stack.frames.length - 1;
    const frame = stack.frames[frameIdx]!;
    const f = this.#flowForFrame(stack, frameIdx);
    if (!f) break; // sync discards invalid inventories.
    const step = currentStep(f, this.#reader(f, frame.run));
    if (step?.run) {
     if (this.#deps.isSub?.()) {
      this.#failStack(f, frame.run, step, "stuck", "subagents cannot push child flows");
      break;
     }
     if (++transitions > FLOW_STABILIZE_CAP || stack.frames.length >= FLOW_DEPTH_CAP) {
      this.#failStack(f, frame.run, step, "stuck", "stack stabilization/depth cap");
      break;
     }
     const baseChild = this.#flows.find(x => keyOf(x) === step.run && x.start.event === "parent");
     const child = baseChild ? this.#resolveChild(baseChild, f, step) : undefined;
     if (!child) {
      this.#failStack(f, frame.run, step, "stuck", "child no longer loaded");
      break;
     }
     stack.disposition = "Push";
     delete stack.yieldOwner;
     frame.run.injected = step.name;
     this.#emit(f, "step", { step: step.name, child: step.run, disposition: "Push", delivered: false, stackRoot: key, depth: stack.frames.length }, frame.run);
     stack.frames.push({ key: keyOf(child), run: freshFlowRun(child, this.#newRunId()), parentStep: step.name });
     delete stack.force;
     continue;
    }
    if (step?.terminal && stack.frames.length > 1) {
     if (++transitions > FLOW_STABILIZE_CAP) {
      this.#failStack(f, frame.run, step, "stuck", "stack stabilization cap");
      break;
     }
     const parent = stack.frames[stack.frames.length - 2]!;
     const parentFlow = this.#flowForFrame(stack, stack.frames.length - 2)!;
     const target = parentFlow.returns?.find(r => r.child === frame.key);
     if (!target) {
      this.#failStack(f, frame.run, step, "stuck", "missing child return interface");
      break;
     }
     stack.disposition = "Done";
     this.#emit(f, "done", { step: step.name, terminal: step.terminal, delivered: false, stackRoot: key, depth: stack.frames.length }, frame.run);
     frame.run.active = false;
     stack.frames.pop();
     parent.run.facts[target.fact] = { v: step.terminal, ts: this.#now(), calls: this.#deps.toolCalls() };
     delete stack.force;
     continue;
    }
    if (step?.terminal === "wait" || step?.terminal === "user") {
     stack.disposition = "Yield";
     stack.yieldOwner = { flow: frame.key, step: step.name, owner: step.owner ?? (step.terminal === "wait" ? "scheduler" : "user"), terminal: step.terminal };
     delete stack.force;
    } else {
     if (step?.terminal === "done") { stack.disposition = "Done"; delete stack.force; }
     else if (stack.disposition !== "Pass") stack.disposition = "Continue";
     delete stack.yieldOwner;
     if (step && !step.terminal && (stack.force?.flow !== frame.key || stack.force.step !== step.name)) {
      stack.disposition = "Continue";
      stack.force = { flow: frame.key, step: step.name, stage: "inject", attempts: 0 };
     }
    }
    this.#save(f, frame.run);
    break;
   }
  }
 }

 #failStack(f: Flow, run: Run, step: FlowStep | undefined, event: "stuck" | "brake", reason: string): void {
  const entry = this.#stackFor(run);
  if (!entry) return;
  const [key, stack] = entry;
  stack.disposition = "Fail";
  delete stack.yieldOwner;
  stack.force = { flow: keyOf(f), step: step?.name ?? "?", stage: "fail", attempts: stack.force?.attempts ?? 0 };
  stack.frames[0]!.run.active = false;
  stack.frames[0]!.run.braked = event === "brake";
  for (const frame of stack.frames) delete frame.run.pendingJobs; // an owner-bound stack accepts no further async completions
  this.#emit(f, event, { step: step?.name, reason, disposition: "Fail", stackRoot: key, ...(run.err ? { err: run.err } : {}) }, run);
  this.#deps.persist(FLOW_STUCK_TYPE, { key, event, step: step?.name, reason, ...(run.err ? { err: run.err } : {}), stackRoot: key, leaf: keyOf(f), disposition: "Fail", needs_owner: true, path: stack.frames.map(frame => frame.key) });
  for (const [call, bindings] of this.#bound) {
   delete bindings[key];
   if (Object.keys(bindings).length === 0) this.#bound.delete(call);
  }
  this.#save(f, run);
  this.#deps.notify(`reflex: flow ${key} needs owner at "${step?.name ?? "?"}" — ${reason}`);
 }

 /** Returns false when enforcement failed open. Native delivery consumes exactly one opportunity. */
 #attempt(f: Flow, run: Run, step: FlowStep | undefined, stop: boolean): boolean {
  const entry = this.#stackFor(run);
  if (!entry) return true;
  const stack = entry[1];
  const root = stack.frames[0]!.run;
  const cfg = this.#deps.config();
  if (!stack.yieldOwner) stack.disposition = "Continue"; // a refused out-of-turn act never cancels a yield
  const force = stack.force ??= { flow: keyOf(f), step: step?.name ?? "?", stage: "inject", attempts: 0 };
  if (stop && (root.blocks ?? 0) >= cfg.maxStopBlocks) {
   this.#failStack(f, run, step, "brake", `maxStopBlocks ${cfg.maxStopBlocks} reached`);
   return false;
  }
  if (force.stage === "native" || force.attempts >= cfg.flowStuckAfter) {
   const literalTool = step?.forceTool?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
   const representable = step?.act?.kind === "regex" && step.act.field === "tool" && step.act.source === `^${literalTool}$`;
   let capability: "named" | "none" | "unknown" = "unknown";
   try { capability = this.#deps.nativeToolChoice?.() ?? "unknown"; } catch { /* Unknown on a failed capability lookup. */ }
   if (force.stage !== "native" && step?.forceTool && representable && capability === "named") {
    let delivered = false;
    try { delivered = this.#deps.requestTool?.(step.forceTool) === true; } catch { /* An adapter failure is not delivery. */ }
    if (delivered) {
     force.stage = "native";
     this.#emit(f, "step", { step: step.name, forceStage: "native", delivered: true, stackRoot: entry[0] }, run);
     this.#save(f, run);
     return false; // The delivered native request replaces, rather than adds, a refusal.
    }
   }
   this.#failStack(f, run, step, "stuck", force.stage === "native" ? "no progress after native tool choice" : "native tool choice unavailable at force bound");
   return false;
  }
  force.attempts++;
  force.stage = "block";
  root.stuck = force.attempts;
  if (stop) root.blocks = (root.blocks ?? 0) + 1;
  this.#save(f, run);
  return true;
 }

 #reason(f: Flow, step: FlowStep | undefined, lead: string, run?: Run): string {
  const gen = step?.source && (run ?? this.#runs.get(keyOf(f)))?.gen;
  return `${lead}${step ? `: ${step.body}${gen ? `\nReflex run: ${gen}` : ""}` : ""}\n— reflex ${f.scope}/${f.id}#${step?.name ?? "?"}`;
 }


 /** A changed flow file discards its run: step and fact names may no longer match. */
 sync(next: Flow[]): void {
  this.#instantiated.clear();
  this.#flows = next.filter((f) => this.#eligible(f));
  this.#synced = true;
  for (const [key, run] of this.#runs) {
   const f = this.#flows.find((x) => keyOf(x) === key);
   const stack = this.#stacks.get(key);
   if (f && f.hash === run.hash && (!stack || validFlowStack(key, run, stack, this.#flows))) continue;
   this.#stacks.delete(key);
   this.#runs.delete(key);
    if (stack) for (const [call, bindings] of this.#bound) {
     delete bindings[key];
     if (!Object.keys(bindings).length) this.#bound.delete(call);
    }
    // Re-reading a retained stale snapshot must not repeat its discard evidence.
    const discard = JSON.stringify([run.hash, run.gen, f?.hash]);
    if (run.active && this.#discarded.get(key) !== discard) {
     this.#deps.log({ flow: key, hash: run.hash, event: "discard", reason: f ? "flow file changed" : "flow no longer loaded" });
     this.#discarded.set(key, discard);
     if (stack) this.#deps.notify(`reflex: discarded stack ${key}: a frame changed or is no longer loaded`);
    }
  }
  for (const [key, parked] of this.#parked) {
   const f = this.#flows.find((x) => keyOf(x) === key);
   for (const [claim, run] of parked) if (!f?.key || run.hash !== f.hash) parked.delete(claim);
   if (parked.size === 0) this.#parked.delete(key);
  }
 }


 /** Rebuild from the selected session branch: last snapshot per flow wins. */
 restore(entries: readonly SessionEntry[], preserveBindings = false): void {
  const bindings = preserveBindings ? [...new Set([...this.#bound.keys(), ...this.#keyed.keys()])].map((call) => [call, this.exportBinding(call)!] as const) : [];
  this.#runs.clear();
  this.#stacks.clear();
  this.#bound.clear();
  this.#keyed.clear();
  this.#parked.clear();
  // Stop blocks are per run: they rebuild from each run's own snapshot.
  for (const e of entries) {
   if (e.type !== "custom") continue;
   // dev.reflex.flowstop entries stay a record of delivered blocks (owner observation); they no longer feed the brake.
   if (e.customType !== FLOW_TYPE) continue;
   const d = e.data as { key?: unknown; run?: Run; stack?: unknown } | undefined;
   if (typeof d?.key === "string" && d.run && typeof d.run.hash === "string"
     && typeof d.run.active === "boolean" && Number.isSafeInteger(d.run.stuck) && d.run.stuck >= 0
     && d.run.facts && typeof d.run.facts === "object" && !Array.isArray(d.run.facts)
     && Object.values(d.run.facts).every((fact) => fact && typeof fact.v === "string"
      && typeof fact.ts === "number" && Number.isFinite(fact.ts)
      && Number.isSafeInteger(fact.calls) && fact.calls >= 0)) {
    const run = structuredClone(d.run);
    this.#stacks.delete(d.key);
    if (d.stack !== undefined) {
     const stack = structuredClone(d.stack);
     if (!validFlowStack(d.key, run, stack, this.#synced ? this.#flows : undefined)) {
      this.#runs.delete(d.key);
      this.#deps.log({ flow: d.key, hash: run.hash, event: "discard", reason: "invalid stack snapshot" });
      this.#deps.notify(`reflex: discarded invalid stack snapshot ${d.key}`);
      continue;
     }
     stack.frames[0]!.run = run;
     this.#stacks.set(d.key, stack);
    }
    if (run.seq !== undefined && !(Number.isSafeInteger(run.seq) && run.seq >= 0)) delete run.seq;
    if (run.seen !== undefined && !(Array.isArray(run.seen) && run.seen.every((s) => typeof s === "string"))) delete run.seen;
    if (run.gen !== undefined && typeof run.gen !== "string") delete run.gen;
    if (run.blocks !== undefined && !(Number.isSafeInteger(run.blocks) && run.blocks >= 0)) delete run.blocks;
    if (run.braked !== undefined && typeof run.braked !== "boolean") delete run.braked;
    if (run.err !== undefined && typeof run.err !== "string") delete run.err;
    const frameRuns = this.#stacks.get(d.key)?.frames.map(frame => frame.run) ?? [run];
    for (const frameRun of frameRuns) normalizeRunExt(frameRun);
    for (const run of frameRuns) if (run.pendingJobs !== undefined) {
     const writer = this.#deps.writer?.() ?? "";
     const pending = run.pendingJobs;
     if (!Array.isArray(pending) || pending.length > 32 || pending.some(p => typeof run.gen !== "string" || !p || typeof p.job !== "string" || !p.job || typeof p.call !== "string" || p.writer !== writer || typeof p.overlapped !== "boolean" || !p.binding || p.binding.gen !== run.gen || typeof p.binding.from !== "boolean" || typeof p.binding.shared !== "boolean" || typeof p.binding.act !== "boolean" || !p.binding.fields || typeof p.binding.fields !== "object" || Object.entries(p.binding.fields).some(([k,v])=>!["tool","command","path"].includes(k) || (v !== undefined && typeof v !== "string")) || (p.binding.step !== undefined && typeof p.binding.step !== "string") || (p.binding.read !== undefined && typeof p.binding.read !== "string") || (p.binding.source !== undefined && (!p.binding.source || !Array.isArray(p.binding.source.argv) || p.binding.source.argv.length === 0 || p.binding.source.argv.length > 8 || !p.binding.source.argv.every(w=>typeof w === "string") || p.binding.source.run !== run.gen))) || new Set(pending.map(p=>p.job)).size !== pending.length) {
      delete run.pendingJobs;
      this.#deps.log({flow:d.key,hash:run.hash,event:"reject",reason:"async payload unsupported"});
     }
    }
    if (run.claim !== undefined && typeof run.claim !== "string") delete run.claim;
    // Keyed runs: the last snapshot per claim survives; the last one overall is current (SPEC §13.5).
    const prior = this.#runs.get(d.key);
    if (prior?.claim !== undefined && prior.claim !== run.claim) {
     const parked = this.#parked.get(d.key) ?? new Map<string, Run>();
     parked.set(prior.claim, prior);
     this.#parked.set(d.key, parked);
    }
    if (run.claim !== undefined) this.#parked.get(d.key)?.delete(run.claim);
    this.#runs.set(d.key, run);
   }
  }
  let restoredPending = 0;
  for (const [key, root] of this.#runs) {
   for (const run of this.#stacks.get(key)?.frames.map(frame => frame.run) ?? [root]) {
    restoredPending += run.pendingJobs?.length ?? 0;
    if (restoredPending > 128) {
     restoredPending -= run.pendingJobs?.length ?? 0;
     delete run.pendingJobs;
     this.#deps.log({ flow: key, hash: run.hash, event: "reject", reason: "pending job cap" });
    }
   }
  }
  // Before the first inventory sync, an empty flow list means "not loaded" rather
  // than "nothing loads". Reconcile only once the destination inventory is known.
  if (this.#synced) this.sync(this.#flows);
  for (const [call, binding] of bindings) {
   const retained = Object.fromEntries(
    Object.entries(binding).filter(([key, b]) =>
     b.keyedStart === true
      ? typeof b.flowHash === "string" && (!this.#synced || this.#flows.some((x) => keyOf(x) === key && x.hash === b.flowHash))
      : typeof b.gen === "string" && this.#bindingRun(key, b)?.gen === b.gen,
    ),
   );
   this.importBinding(call, retained);
  }
 }

 snapshot(): FlowSnapshot[] {
  return [...this.#runs].sort(([a], [b]) => a.localeCompare(b)).map(([key, run]) => {
   const stack = this.#stacks.get(key);
   return { key, run: structuredClone(run), ...(stack ? { stack: structuredClone(stack) } : {}) };
  });
 }

 /** The live run a serialized admission names: the stack's current leaf for the same root generation, else the singleton run. */
 #bindingRun(key: string, d: { rootGen?: unknown; frame?: unknown }): Run | undefined {
  const root = this.#runs.get(key);
  const stack = this.#stacks.get(key);
  const leaf = stack?.frames.at(-1);
  return stack ? (leaf && typeof d.rootGen === "string" && root?.gen === d.rootGen && leaf.key === d.frame ? leaf.run : undefined) : root;
 }

 /**
  * Turn boundary (SPEC §13.6): a producer whose result never arrives is abandoned when its
  * turn ends. At the boundary every still-bound call was admitted in an earlier turn, so
  * clearing the bindings releases them without touching same-turn serialization, which is
  * established fresh by the calls of the new turn.
  */
 #releaseTurn(): void {
  this.#bound.clear();
  this.#keyed.clear();
 }

 /** Public boundary hook for hosts that signal turn starts directly (e.g. Delivery.turnStart). */
 turn(): void {
  this.#releaseTurn();
 }


 /** Validate the entire declaration before activating any of its flows. */
 activateInherited(keys: readonly string[]): string | undefined {
  if (!this.#deps.isSub?.() || keys.length === 0) return;
  const activate: Flow[] = [];
  const rejected: { key: string; hash: string; reason: string }[] = [];
  const active = [...this.#runs.values()].filter((run) => run.active).length;
  for (const key of new Set(keys)) {
   const f = this.#flows.find((x) => keyOf(x) === key);
   if (!f || !this.#eligible(f)) {
    rejected.push({ key, hash: f?.hash ?? "", reason: "not in the trusted, applicable flow inventory" });
   } else if ((f.start.event === "parent" || f.start.event === "prompt") && !this.#runs.has(key)) {
    if (active + activate.length >= FLOW_ROOT_CAP) rejected.push({ key, hash: f.hash, reason: "active root stack cap" });
    else activate.push(f);
   }
  }
  if (rejected.length > 0) {
   const reason = `reflex-bind: cannot inherit flow(s): ${rejected.map((r) => `${r.key} (${r.reason})`).join(", ")}. Correct the binding and restart the worker.`;
   for (const { key, hash } of rejected) this.#deps.log({ flow: key, hash, event: "reject", reason });
   this.#deps.notify(reason);
   return reason;
  }
  for (const f of activate) {
   const key = keyOf(f);
   const run = this.#beginRun(f, key);
   this.#emit(f, "start", {}, run);
   this.#save(f, run);
  }
 }

 activateProfileFlows(keys: readonly string[]): void {
  if (keys.length === 0) return;
  const active = [...this.#runs.values()].filter((run) => run.active).length;
  let started = 0;
  for (const key of new Set(keys)) {
   const f = this.#flows.find((x) => keyOf(x) === key);
   if (!f || !this.#eligible(f) || f.start.event !== "parent" || f.params?.length || this.#runs.has(key)) continue;
   if (active + started >= FLOW_ROOT_CAP) {
    this.#emit(f, "reject", { reason: "active root stack cap" });
    this.#deps.notify(`reflex: flow ${key} activation rejected: active root stack cap`);
    continue;
   }
   started++;
   const run = this.#beginRun(f, key);
   this.#emit(f, "start", {}, run);
   this.#save(f, run);
  }
 }

 #beginRun(f: Flow, key: string): Run {
  const run = freshFlowRun(f, this.#newRunId());
  this.#runs.set(key, run);
  if (f.steps.some(step => step.run || step.forceTool)) this.#stacks.set(key, { version: 1, frames: [{ key, run }], disposition: "Continue" });
  return run;
 }

 /** `start:` match activates; a match while active is a re-entry. Either way every fact resets to `?`. `key:` flows start at their result instead. */
 start(event: Flow["start"]["event"], fields: Record<string, string | undefined>, extra?: FlowToolExtra): void {
  if (event === "prompt") this.#releaseTurn(); // the next user turn abandons result-less producers of earlier turns
  for (const f of this.#flows) {
   if (!this.#eligible(f) || f.key) continue;
   if (f.start.event === "parent" || event === "parent" || f.start.event !== event || !matcherHits(f.start.match, fields, FLOW_DEFAULT_FIELD[event], extra)) continue;
   const key = keyOf(f);
   const prior = this.#runs.get(key);
   if (this.#deps.isSub?.() && event === "prompt" && prior !== undefined && (this.#deps.inherited?.().has(keyOf(f)) ?? false)) {
    continue;
   }
   if (!prior?.active && [...this.#runs.values()].filter(r => r.active).length >= FLOW_ROOT_CAP) {
    this.#emit(f, "reject", { reason: "active root stack cap" });
    this.#deps.notify(`reflex: flow ${keyOf(f)} activation rejected: active root stack cap`);
    continue;
   }
   if (this.#stacks.delete(key)) for (const [call, bindings] of this.#bound) {
    delete bindings[key];
    if (!Object.keys(bindings).length) this.#bound.delete(call);
   }
   const run = this.#beginRun(f, key);
   this.#emit(f, prior?.active ? "reentry" : "start", {}, run);
   this.#save(f, run);
  }
 }

 observeExternalFlows(ctx: HostProviderContext, current: () => boolean): Promise<void> {
  const run = this.#observeQueue.then(
   () => this.#observeExternalFlowsImpl(ctx, current),
   () => this.#observeExternalFlowsImpl(ctx, current),
  );
  this.#observeQueue = run.catch(() => {});
  return run;
 }

 async #observeExternalFlowsImpl(ctx: HostProviderContext, current: () => boolean): Promise<void> {
  if (!current()) return;
  const providers = this.#deps.providers;
  if (!providers?.length || !hasProviderHook(providers, "observeExternalFlow") || this.#flows.length === 0) return;
  if (this.#deps.paused() || ctx.isSub) return;
  const timeoutMs = this.#deps.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  for (const f of [...this.#flows]) {
   for (const p of providers) {
    let observeFn: HostProvider["observeExternalFlow"];
    let providerId: unknown;
    try {
     observeFn = p?.observeExternalFlow;
     providerId = p?.id;
    } catch {
     continue;
    }
    if (typeof observeFn !== "function") continue;
    const key = keyOf(f);
    const prior = this.#runs.get(key);
    const obs = await runBounded(
     () => observeFn.call(p, f, prior ? structuredClone(prior) : undefined, ctx),
     timeoutMs,
     undefined,
    );
    if (!current()) return;
    if (!this.#flows.some((x) => keyOf(x) === key && x.hash === f.hash)) continue;
    try {
     if (!isPlainObject(obs)) continue;
     const active = obs.active;
     if (active !== undefined && typeof active !== "boolean") continue;
     const replaceFacts = Boolean(obs.replaceFacts);
     const injectedRaw = obs.injected;
     const released = obs.released;
     const externalOwned = obs.externalOwned;
     const extPayload = obs.ext;
     const factsPayload = obs.facts;
     const snapObs: ExternalFlowObservation = {
      ...(active !== undefined ? { active } : {}),
      replaceFacts,
      ...(typeof injectedRaw === "string" ? { injected: injectedRaw } : {}),
      ...(typeof released === "boolean" ? { released } : {}),
      ...(typeof externalOwned === "boolean" ? { externalOwned } : {}),
      ...(extPayload !== undefined ? { ext: extPayload } : {}),
      ...(factsPayload !== undefined ? { facts: factsPayload as Record<string, string> } : {}),
     };
     const nextRun = this.#applyExternalObservation(f, prior, typeof providerId === "string" ? providerId : "", snapObs);
     const stackable = f.start.event !== "parent" && f.steps.some((step) => step.run || step.forceTool);
     const existingStack = this.#stacks.get(key);
     if (replaceFacts || !prior) {
      if (existingStack) {
       for (const [call, bindings] of this.#bound) {
        delete bindings[key];
        if (Object.keys(bindings).length === 0) this.#bound.delete(call);
       }
      }
      if (stackable) {
       this.#stacks.set(key, { version: 1, frames: [{ key, run: nextRun }], disposition: "Continue" });
      } else {
       this.#stacks.delete(key);
      }
     } else if (existingStack) {
      existingStack.frames[0]!.run = nextRun;
     }
     this.#runs.set(key, nextRun);
     this.#save(f, nextRun);
    } catch {
     // Fail open: malformed, throwing-getter, revoked-proxy, or uncloneable provider observation must not crash host or corrupt state.
    }
   }
  }
 }

 #applyExternalObservation(f: Flow, prior: Run | undefined, providerId: string, obs: ExternalFlowObservation): Run {
  const now = this.#now();
  const calls = this.#deps.toolCalls();
  const validatedFacts = (raw: unknown): Run["facts"] => {
   const out: Run["facts"] = {};
   if (!isPlainObject(raw)) return out;
   for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== "string") continue;
    if (f.returns?.some((r) => r.fact === name)) continue;
    const decl = f.facts.find((d) => d.name === name);
    if (!decl || !decl.values.includes(value)) continue;
    setOwnProperty(out, name, { v: value, ts: now, calls });
   }
   return out;
  };
  const ext: Record<string, unknown> = isPlainObject(prior?.ext) ? cloneOwnRecord(structuredClone(prior!.ext)) : {};
  if (obs.ext !== undefined && typeof providerId === "string" && providerId.length > 0 && !FORBIDDEN_PROVIDER_IDS.has(providerId)) {
   try {
    setOwnProperty(ext, providerId, structuredClone(obs.ext));
   } catch {
    // Ignore uncloneable provider ext payload; preserve prior ext and fail open.
   }
  }
  const rawReflex = Object.hasOwn(ext, "_reflex") && isPlainObject(ext._reflex) ? ext._reflex : undefined;
  const reflex: Record<string, boolean> = {};
  if (rawReflex && Object.hasOwn(rawReflex, "released") && rawReflex.released === true) reflex.released = true;
  if (rawReflex && Object.hasOwn(rawReflex, "externalOwned") && rawReflex.externalOwned === true) reflex.externalOwned = true;
  if (typeof obs.released === "boolean") {
   if (obs.released) reflex.released = true;
   else delete reflex.released;
  }
  if (typeof obs.externalOwned === "boolean") {
   if (obs.externalOwned) reflex.externalOwned = true;
   else delete reflex.externalOwned;
  }
  if (Object.keys(reflex).length > 0) ext._reflex = reflex;
  else delete ext._reflex;
  const finalExt = Object.keys(ext).length > 0 ? ext : undefined;
  const injected = typeof obs.injected === "string" ? obs.injected : undefined;
  if (obs.replaceFacts || !prior) {
   return {
    hash: f.hash,
    active: typeof obs.active === "boolean" ? obs.active : true,
    gen: this.#newRunId(),
    stuck: 0,
    blocks: 0,
    facts: validatedFacts(obs.facts),
    ...(injected !== undefined ? { injected } : {}),
    ...(finalExt ? { ext: finalExt } : {}),
   };
  }
  const next: Run = structuredClone(prior);
  if (typeof obs.active === "boolean") next.active = obs.active;
  for (const [k, v] of Object.entries(validatedFacts(obs.facts))) setOwnProperty(next.facts, k, v);
  if (injected !== undefined) next.injected = injected;
  if (finalExt) next.ext = finalExt;
  else delete next.ext;
  return next;
 }

 inFlight(): boolean {
  return this.#bound.size > 0;
 }

 /** Current-step instructions not yet injected (deliverable flows only). A `done` step deactivates. */
 stepText(): string {
  this.#settle();
  const out: string[] = [];
  for (const [f, run] of this.#activeRuns()) {
   const step = currentStep(f, this.#reader(f, run));
   if (!step || step.name === run.injected) continue;
   run.injected = step.name;
   const delivered = this.#deliverable(f, run) && !step.silent;
   const recap = step.recap !== undefined && (run.seen?.includes(step.name) ?? false);
   this.#emit(f, "step", { step: step.name, delivered, ...(step.recap !== undefined ? { recap } : {}), ...(step.silent ? { reason: "silent" } : {}) }, run);
   if (delivered && !recap) run.seen = [...(run.seen ?? []).filter((s) => s !== step.name), step.name];
   if (step.terminal === "done") {
    run.active = false;
    const stack = this.#stackFor(run)?.[1];
    if (stack) stack.frames[0]!.run.active = false;
    delete run.pendingJobs;
    this.#emit(f, "done", { step: step.name }, run);
   }
   this.#save(f, run);
   if (delivered) out.push(`Flow ${f.id}, step "${step.name}": ${recap ? step.recap : step.body}${step.source ? `\nReflex run: ${run.gen}` : ""}`);
  }
  return out.join("\n\n");
 }


 /** Non-mutating check of whether any non-reentering active flow would block this tool call in `guardTool`. */
 wouldBlockTool(fields: Record<string, string | undefined>, extra?: FlowToolExtra): boolean {
  if (this.#deps.paused()) return false;
  this.#settle();
  if (isUsageCall(fields.command)) return false;
  const cfg = this.#deps.config();
  for (const [f, run] of this.#activeRuns()) {
   if (isExternalOwned(run)) continue;
   const rootKey = this.#rootKey(f, run);
   const root = this.#flows.find((x) => keyOf(x) === rootKey);
   if (root && this.#eligible(root) && root.start.event === "tool" && matcherHits(root.start.match, fields, "command", extra)) continue;
   const step = currentStep(f, this.#reader(f, run));
   if (step?.terminal === "done") continue;
   const act = step?.act !== undefined && stepActHits(step, fields, extra);
   const from = f.from !== undefined && matcherHits(f.from, fields, "command", extra);
   const shared = from && f.shared !== undefined && matcherHits(f.shared, fields, "command", extra);
   const matchingSteps = f.steps.filter((s) => s.act && stepActHits(s, fields, extra));
   const sourceStep = act ? (step?.source ? step : undefined) : matchingSteps.every((s) => s.read) ? matchingSteps.find((s) => s.source) : undefined;
   if (sourceStep?.source) {
    const argv = literalArgv(fields.command ?? "");
    const prefix = sourceStep.source.argv;
    const prefixMatches = argv && prefix.every((word, i) => argv[i] === word);
    const indexes = argv?.flatMap((word, i) => (word === "--reflex-run" ? [i] : [])) ?? [];
    const reason = !from || !prefixMatches ? "source command mismatch" : indexes.length !== 1 || argv![indexes[0]! + 1] !== run.gen ? "source run mismatch" : undefined;
    if (reason) {
     if (this.#deliverable(f, run)) return true;
     continue;
    }
   }
   let pending = false;
   let exclusive = false;
   for (const calls of this.#bound.values()) {
    const other = calls[rootKey];
    if (other?.run !== run || !other.from) continue;
    pending = true;
    if (!other.shared) exclusive = true;
   }
   for (const p of run.pendingJobs ?? []) {
    if (p.writer !== (this.#deps.writer?.() ?? "") || !p.binding.from) continue;
    pending = true;
    if (!p.binding.shared) exclusive = true;
   }
   const overlap = from && pending && (!shared || exclusive);
   const canAttemptBlock = (): boolean => {
    const entry = this.#stackFor(run);
    if (!entry) return true;
    const force = entry[1].force;
    if (!force) return true;
    return force.stage !== "native" && force.attempts < cfg.flowStuckAfter;
   };
   if (overlap && this.#deliverable(f, run)) {
    if (canAttemptBlock()) return true;
    continue;
   }
   if (act) continue;
   const matched = f.steps.filter((s) => s.act !== undefined && stepActHits(s, fields, extra));
   const force = this.#stackFor(run)?.[1].force;
   const forcing = !step?.terminal && force !== undefined && force.stage !== "inject";
   if (matched.length === 0 && !forcing) continue;
   if (step && !step.terminal && matched.length > 0 && matched.every((s) => s.read)) continue;
   if (!this.#deliverable(f, run)) continue;
   if (canAttemptBlock()) return true;
  }
  return false;
 }

 previewToolStartBlock(fields: Record<string, string | undefined>, extra?: FlowToolExtra): string | undefined {
  if (this.#deps.paused() || isUsageCall(fields.command)) return undefined;
  let remaining = FLOW_ROOT_CAP;
  for (const run of this.#runs.values()) if (run.active) remaining--;
  let preview: BoundFlowRuntime | undefined;
  for (const f of this.#flows) {
   if (f.key || f.start.event !== "tool" || !this.#eligible(f) || !matcherHits(f.start.match, fields, "command", extra)) continue;
   const key = keyOf(f);
   if (!this.#runs.get(key)?.active) {
    if (remaining <= 0) continue;
    remaining--;
   }
   if (f.state !== "active") continue;
   if (!preview) {
    // Only new runs are needed: the caller checks existing, non-reentering runs separately.
    // The throwaway runtime reuses Director stabilization and the real admission guard,
    // with no live bindings, persistence, logs, notifications, or native tool requests.
    preview = new BoundFlowRuntime({
     ...this.#deps, log() {}, persist() {}, notify() {}, requestTool: undefined,
     runId: () => "", // no generation is minted for a preview; literal argv cannot supply an empty token
    });
    preview.#flows = this.#flows;
   }
   preview.#beginRun(f, key);
  }
  return preview?.guardTool(fields, undefined, extra);
 }

 /** Records the call binding, then blocks an act that belongs to a step other than the current one. */
 guardTool(fields: Record<string, string | undefined>, call: string | undefined, extra?: FlowToolExtra): string | undefined {
  this.#settle();
  if (isUsageCall(fields.command)) return undefined; // usage text is no act, no fact producer and never out of turn
  let block: string | undefined;
  let blocker: string | undefined;
  const allowedBy: [Flow, Run][] = [];
  const binding: Record<string, Binding> = {};
  // A `key:` start call is never refused or bound by its own flow: its result selects the run (SPEC §13.5).
  const keyed: Record<string, { flowHash: string; fields: Record<string, string | undefined>; extra?: FlowToolExtra }> = {};
  for (const f of this.#flows) if (f.key && f.start.event === "tool" && this.#eligible(f) && matcherHits(f.start.match, fields, "command", extra)) keyed[keyOf(f)] = { flowHash: f.hash, fields: { ...fields }, ...(extra ? { extra } : {}) };
  for (const [f, run] of this.#activeRuns()) {
   if (keyed[keyOf(f)]) continue;
   if (isExternalOwned(run)) continue; // the host, not a model tool, owns this producer
   const step = currentStep(f, this.#reader(f, run));
   if (step?.terminal === "done") continue;
   const act = step?.act !== undefined && stepActHits(step, fields, extra);
   // A flow without from: never serializes: nothing it admits is a fact-producing call.
   const from = f.from !== undefined && matcherHits(f.from, fields, "command", extra);
   const shared = from && f.shared !== undefined && matcherHits(f.shared, fields, "command", extra);
   const bkey = this.#rootKey(f, run);
   const needsExtras = (m: FlowMatcher["kind"] | "ok", list: readonly { when: readonly { kind: string }[] }[]) =>
    list.some((line) => line.when.some((w) => w.kind === m));
   const needsPaths = (list: readonly { when: readonly { kind: string; field?: string }[] }[]) =>
    list.some((line) => line.when.some((w) => w.kind === "glob" || (w.kind === "regex" && w.field === "path")));
   const okLines = step ? [...step.ok, ...step.fail] : [];
   binding[bkey] = {
    run,
    ...(this.#stackFor(run) ? { rootGen: this.#stackFor(run)![1].frames[0]!.run.gen, frame: keyOf(f) } : {}),
    from, shared, ...(step ? { step: step.name } : {}), act,
    fields: { tool: fields.tool, command: fields.command, path: fields.path },
    ...(extra?.paths && needsPaths(okLines) ? { paths: [...extra.paths] } : {}),
    ...(extra?.args && needsExtras("args", okLines) ? { args: structuredClone(extra.args) } : {}),
   };
   const matchingSteps = f.steps.filter(s => s.act && stepActHits(s, fields, extra));
   const sourceStep = act ? (step?.source ? step : undefined) : matchingSteps.every(s => s.read) ? matchingSteps.find(s => s.source) : undefined;
   if (sourceStep?.source) {
    const argv = literalArgv(fields.command ?? "");
    const prefix = sourceStep.source.argv;
    const prefixMatches = argv && prefix.every((word, i) => argv[i] === word);
    const indexes = argv?.flatMap((word, i) => word === "--reflex-run" ? [i] : []) ?? [];
    const reason = !from || !prefixMatches ? "source command mismatch" : indexes.length !== 1 || argv![indexes[0]! + 1] !== run.gen ? "source run mismatch" : undefined;
    if (reason) {
     this.#emit(f, "reject", { call, step: step?.name, reason, intake: "source" }, run);
     if (this.#deliverable(f, run) && block === undefined) { block = this.#reason(f, step, reason, run); blocker = bkey; }
     delete binding[bkey];
     continue;
    }
    binding[bkey]!.source = { argv: [...prefix], run: run.gen! };
   }
   // Refuse before execution; waiting here deadlocks hosts that prepare a whole batch first.
   // Shared producers may overlap each other, never an exclusive producer (SPEC §13.6).
   let pending = false;
   let exclusive = false;
   for (const calls of this.#bound.values()) {
    const other = calls[this.#rootKey(f, run)];
    if (other?.run !== run || !other.from) continue;
    pending = true;
    if (!other.shared) exclusive = true;
   }
   for (const p of run.pendingJobs ?? []) {
    if (p.writer !== (this.#deps.writer?.() ?? "") || !p.binding.from) continue;
    pending = true;
    if (!p.binding.shared) exclusive = true;
   }
   const overlap = from && pending && (!shared || exclusive);
   if (overlap && this.#deliverable(f, run)) {
    if (block === undefined) {
     if (!this.#attempt(f, run, step, false)) { delete binding[this.#rootKey(f, run)]; continue; }
     block = this.#reason(f, step, `Flow ${f.id} has a fact-producing call in flight; retry this call after its result`, run);
     blocker = this.#rootKey(f, run);
     this.#emit(f, "block", { step: step?.name, delivered: true, reason: "fact-producing call in flight", ...(call ? { call } : {}) }, run);
    }
    continue;
   }
   // Explicit shadow: observe the collision, never refuse or serialize; normal shadow processing continues.
   if (overlap && f.state === "shadow") this.#emit(f, "divergence", { step: step?.name, reason: "fact-producing call in flight", ...(call ? { call } : {}) }, run);
   if (act) {
    allowedBy.push([f, run]);
    continue;
   }
   const matched = f.steps.filter((s) => s.act !== undefined && stepActHits(s, fields, extra));
   const force = this.#stackFor(run)?.[1].force;
   const forcing = !step?.terminal && force !== undefined && force.stage !== "inject";
   if (matched.length === 0 && !forcing) {
    const stack = this.#stackFor(run)?.[1];
    if (stack && !from && !step?.terminal) { stack.disposition = "Pass"; this.#save(f, run); }
    continue;
   }
   // A read is in turn at every non-terminal step; a call that also matches a non-read act is that act.
   if (step && !step.terminal && matched.length > 0 && matched.every((s) => s.read)) {
    binding[this.#rootKey(f, run)]!.read = matched[0]!.name;
    allowedBy.push([f, run]);
    continue;
   }
   const other = matched.find((s) => !s.read) ?? matched[0];
   if (!this.#deliverable(f, run)) {
    this.#emit(f, "divergence", { step: step?.name, reason: `act of step "${other?.name ?? "unrelated tool"}" out of turn`, ...(call ? { call } : {}) }, run);
    continue;
   }
   if (block !== undefined) continue;
   if (!this.#attempt(f, run, step, false)) { delete binding[this.#rootKey(f, run)]; continue; }
   block = this.#reason(f, step, `Flow ${f.id} is at step "${step?.name ?? "?"}", not "${other?.name ?? "unrelated tool"}"`, run);
   blocker = this.#rootKey(f, run);
   run.injected = step?.name;
   this.#emit(f, "block", { step: step?.name, delivered: true, reason: `act of step "${other?.name ?? "unrelated tool"}" out of turn`, ...(call ? { call } : {}) }, run);
   this.#save(f, run);
  }
  if (blocker) for (const [f, run] of allowedBy) this.#emit(f, "conflict", { reason: `blocked by ${blocker}`, ...(call ? { call } : {}) }, run);
  for (const key of Object.keys(binding)) if (!this.#runs.get(key)?.active) delete binding[key];
  if (call !== undefined && block === undefined && Object.keys(binding).length > 0) this.#bound.set(call, binding);
  if (call !== undefined && block === undefined && Object.keys(keyed).length > 0) this.#keyed.set(call, keyed);
  return block;
 }


 result(call: string | undefined, text: string, isError: boolean, phase: FlowResult["phase"] = "final", job?: FlowResult["job"] & { overlapped?: boolean }): void {
  const bindings = call === undefined ? undefined : this.#bound.get(call);
  const before = this.#activeRuns().filter(([, run]) => this.#stackFor(run)).map(([f, run]) => ({
   f, run, step: currentStep(f, this.#reader(f, run))?.name,
   values: JSON.stringify(Object.fromEntries(f.facts.map(d => [d.name, this.#reader(f, run)(d.name)]))),
   admitted: bindings?.[this.#rootKey(f, run)],
  }));
  this.#transaction = true;
  try {
   this.#applyResult(call, text, isError, phase, job);
   for (const prior of before) {
    const { f, run } = prior;
    const stack = this.#stackFor(run)?.[1];
    const rootKey = this.#rootKey(f, run);
    const stuckBefore = stack?.frames[0]!.run.stuck;
    if (!stack || !stack.frames[0]!.run.active) continue;
    const step = currentStep(f, this.#reader(f, run));
    const values = JSON.stringify(Object.fromEntries(f.facts.map(d => [d.name, this.#reader(f, run)(d.name)])));
    if (values !== prior.values || step?.name !== prior.step) {
     this.#dirty.add(rootKey);
     delete stack.force;
     run.stuck = 0;
     stack.frames[0]!.run.stuck = 0;
    } else if (phase === "final" && prior.admitted?.run === run && prior.admitted.act && prior.admitted.step === step?.name && !(isError && text === "") && this.#deliverable(f, run)) {
     // A running acknowledgement is not a result: it never spends a force attempt.
     this.#attempt(f, run, step, false);
    }
    if (stack.force) stack.frames[0]!.run.stuck = stack.force.attempts;
    if (stack.frames[0]!.run.stuck !== stuckBefore) this.#dirty.add(rootKey);
   }
   this.#settle();
  } finally {
   this.#transaction = false;
   for (const key of this.#dirty) {
    const stack = this.#stacks.get(key);
    const f = this.#flows.find(f => keyOf(f) === key);
    if (stack && f) this.#save(f, stack.frames[0]!.run);
   }
   this.#dirty.clear();
  }
 }

 #serialize(b: Binding): FlowCallBinding {
  return { ...(b.rootGen ? { rootGen: b.rootGen, frame: b.frame } : {}), gen: b.run.gen, from: b.from, shared: b.shared, step: b.step, act: b.act, read: b.read, fields: { ...b.fields }, ...(b.paths ? { paths: [...b.paths] } : {}), ...(b.args ? { args: structuredClone(b.args) } : {}), ...(b.source ? { source: structuredClone(b.source) } : {}) };
 }

 asyncResult(jobs: { job: string; text: string; state: "running" | "completed" | "failed" | "cancelled"; incomplete?: boolean; type?: "bash"; durationMs?: number }[], reason?: string): void {
  if (reason || new Set(jobs.map(j => j.job)).size !== jobs.length) {
   for (const [f, run] of this.#activeRuns()) {
    const pending = (run.pendingJobs ?? []).filter(p => jobs.some(j => j.job === p.job));
    this.#emit(f, "reject", { reason: reason ?? "async payload unsupported", intake: "async-result", ...(pending[0] ? { call: pending[0].call, job: pending[0].job } : {}) }, run);
   }
   return;
  }
  for (const job of jobs) {
   if (job.state === "running") continue;
   // A suspended parent's job completes with its own frame: release it, never apply its output to the leaf.
   for (const [key, stack] of this.#stacks) {
    const root = stack.frames[0]!.run;
    const rootFlow = this.#flows.find(x => keyOf(x) === key);
    if (!root.active || !rootFlow) continue;
    for (let i = 0; i + 1 < stack.frames.length; i++) {
     const frame = stack.frames[i]!;
     const p = frame.run.pendingJobs?.find(x => x.job === job.job && x.writer === (this.#deps.writer?.() ?? "") && x.binding.gen === frame.run.gen);
     if (!p) continue;
     frame.run.pendingJobs = frame.run.pendingJobs!.filter(x => x !== p);
     this.#emit(this.#flowForFrame(stack, i) ?? rootFlow, "reject", { call: p.call, job: job.job, intake: "async-result", reason: job.state === "completed" && !job.incomplete ? "suspended frame completion" : job.incomplete ? "async output incomplete" : "async job cancelled" }, frame.run);
     this.#save(rootFlow, root);
    }
   }
   const matches = this.#activeRuns().flatMap(([f, run]) => (run.pendingJobs ?? []).filter(p => p.job === job.job && p.writer === (this.#deps.writer?.() ?? "") && p.binding.gen === run.gen).map(p => ({ f, run, p })));
   if (!matches.length) continue;
   if (job.type && matches.some(({ p }) => p.binding.fields.tool !== undefined && p.binding.fields.tool !== job.type)) {
    for (const { f, run, p } of matches) this.#emit(f, "reject", { call: p.call, job: job.job, intake: "async-result", reason: "async payload unsupported" }, run);
    continue;
   }
   const call = matches[0]!.p.call;
   const exported: ExportedBinding = {};
   for (const { f, run, p } of matches) {
    run.pendingJobs = run.pendingJobs!.filter(x => x !== p);
    if (job.state === "cancelled" || job.incomplete) {
     this.#emit(f, "reject", { call, job: job.job, intake: "async-result", reason: job.incomplete ? "async output incomplete" : "async job cancelled" }, run);
     this.#save(f, run);
    } else exported[this.#rootKey(f, run)] = p.binding;
   }
   if (!Object.keys(exported).length) continue;
   this.importBinding(call, exported);
   // result() may pop a finished child frame: name the owning root now, then persist it, never the detached child.
   const owners = matches.map(({ f, run }) => ({ key: this.#rootKey(f, run), f, run }));
   for (const { run } of matches) this.#atomic.add(run);
   this.#intakeJob = job.job;
   try { this.result(call, job.type === "bash" ? asyncResultText({ ...job, type: "bash" }, matches.some(m => m.p.overlapped)) : job.text, job.state === "failed"); }
   finally { this.#intakeJob = undefined; for (const { run } of matches) this.#atomic.delete(run); }
   for (const { key, f, run } of owners) {
    const stack = this.#stacks.get(key);
    const rootFlow = this.#flows.find(x => keyOf(x) === key);
    if (stack && rootFlow) this.#save(rootFlow, stack.frames[0]!.run);
    else this.#save(f, run);
   }
  }
 }
 #intakeJob?: string;

 /** Fact intake stays shared with singleton flows; bindings name only the current leaf (SPEC §13.4). */
 #applyResult(call: string | undefined, text: string, isError: boolean, phase: FlowResult["phase"], job?: FlowResult["job"] & { overlapped?: boolean }): void {
  const binding = call === undefined ? undefined : this.#bound.get(call);
  const keyed = call === undefined ? undefined : this.#keyed.get(call);
  if (call !== undefined) { this.#bound.delete(call); this.#keyed.delete(call); }
  // ponytail: a keyed start acknowledged as an async job is dropped; key from its final receipt if hosts ever background one.
  if (phase === "running") {
   if (!binding) return;
   for (const [f, run] of this.#activeRuns()) {
    const b = binding[this.#rootKey(f, run)];
    if (!b || b.run !== run || !(b.act || b.read !== undefined || b.from)) continue;
    const writer = this.#deps.writer?.() ?? "";
    const count = this.#allRuns().reduce((n, r) => n + (r.pendingJobs ?? []).filter(p => p.writer === writer).length, 0);
    if (!job || job.state !== "running" || !job.id || this.#allRuns().some(r => (r.pendingJobs ?? []).some(p => p.job === job.id && (r === run || p.call !== call)))) {
     this.#emit(f, "reject", { call, reason: "async payload unsupported" }, run); continue;
    }
    if ((run.pendingJobs?.length ?? 0) >= 32 || count >= 128) {
     this.#emit(f, "reject", { call, job: job.id, reason: "pending job cap" }, run);
     this.#deps.notify("reflex: pending job cap; use a fresh synchronous read"); continue;
    }
    const exported = this.#serialize(b);
    (run.pendingJobs ??= []).push({ job: job.id, call: call!, writer, binding: exported, overlapped: job.overlapped === true });
    this.#save(f, run);
   }
   return;
  }
  for (const [key, entry] of Object.entries(keyed ?? {})) {
   const f = this.#flows.find((x) => keyOf(x) === key);
   if (f && f.hash === entry.flowHash) this.#keyedResult(f, entry.fields, call, text, isError, entry.extra);
  }
  // Only an admitted producer/act failure belongs to this run; unrelated tools never replace its diagnostic.
  if (isError && text !== "" && binding) {
   const err = createHash("sha256").update(text).digest("hex").slice(0, 12);
   for (const [f, run] of this.#activeRuns()) {
    const b = binding[this.#rootKey(f, run)];
    if (!b || b.run !== run || !(b.act || b.from || b.read !== undefined) || run.err === err) continue;
    run.err = err;
    this.#save(f, run);
   }
  }
  if (!binding) return;
  // A refused ask or denied call is an empty-text error: it names no failure and applies no fail: line.
  if (isError && text === "") return;
  // ok: act-success facts (fail: act-failure facts on an error result) — the admission step's lines, evaluated
  // against the admission call's fields and this result's text, before and independent of the FACT-block path.
  // Not gated on the admission step still being current: a late result still applies.
  // ponytail: concurrent results apply in result order; last result wins per fact — per-fact merge or @seq-style ordering is the upgrade path (from: flows keep @seq).
  for (const [f, run] of this.#activeRuns()) {
   const b = binding[this.#rootKey(f, run)];
   if (!b || b.run !== run || !b.act) continue;
   const step = f.steps.find((s) => s.name === b.step);
   if (step) this.#applyOk(f, run, step, b.fields, call, text, isError, { ...(b.paths ? { paths: b.paths } : {}), ...(b.args ? { args: b.args } : {}) });
  }
  if (isError) return;
  const genericParsed = factBlock(text);
  if (!genericParsed) {
   for (const [f, run] of this.#activeRuns()) if (binding[this.#rootKey(f, run)]?.source && binding[this.#rootKey(f, run)]?.run === run) this.#emit(f, "reject", { call, reason: "source run mismatch", intake: "source" }, run);
   return;
  }
  for (const [f, run] of this.#activeRuns()) {
   const b = binding[this.#rootKey(f, run)];
   if (!b) continue;
   let parsed = genericParsed;
   // A rejection after the @seq mark moved must still persist the mark (one snapshot per result).
   let moved = false;
   const reject = (why: string) => {
    this.#emit(f, "reject", { reason: why, ...(call ? { call } : {}) }, run);
    if (moved) this.#save(f, run);
   };
   if (b.run !== run) {
    reject("result from a previous flow run");
    continue;
   }
   // A flow without from: declares no producer: the FACT path does not apply to it at all.
   if (f.from === undefined) continue;
   if (!b.from) {
    reject("result not from a from: tool");
    continue;
   }
   if ("invalid" in parsed) {
    reject(parsed.invalid);
    continue;
   }
   const sourceNames = new Set(f.steps.filter(s=>s.source).flatMap(s=>s.sets));
   if (Object.keys(parsed.facts).some(n=>sourceNames.has(n)) && !b.source) {
    reject("source command mismatch"); continue;
   }
   if (b.source) {
    const lines = stripFactTrailers(text);
    const marker = lines.flatMap((line,i)=>line.startsWith("REFLEX-RUN") ? [i] : []);
    const firstFact = lines.findIndex((line,i)=>line.startsWith("FACT ") && lines.slice(i).every(l=>l.startsWith("FACT ")));
    if (marker.length !== 1 || marker[0] !== firstFact - 1 || lines[marker[0]!] !== `REFLEX-RUN ${b.source.run}`) {
     reject("source run mismatch"); continue;
    }
   }
   if (parsed.seq !== undefined) {
    if (run.seq !== undefined && parsed.seq <= run.seq) {
     reject(`stale snapshot @seq=${parsed.seq}; ${run.seq} already seen`);
     continue;
    }
    // A newer bound snapshot makes every older one stale, even if its own facts are rejected below.
    run.seq = parsed.seq;
    moved = true;
   } else if (f.shared) {
    reject("flow declares shared: producers; result lacks FACT @seq");
    continue;
   }
   const names = Object.keys(parsed.facts);
   const bad = names.find((n) => f.returns?.some(r => r.fact === n) || !f.facts.find((d) => d.name === n)?.values.includes(parsed.facts[n]!));
   if (bad !== undefined) {
    reject(`undeclared fact or value "${bad}=${parsed.facts[bad]}"`);
    continue;
   }
   const bound2 = names.filter((n) => !f.free.includes(n));
   // A producer newer than the pack this run was rendered with can report a declared fact the
   // current step does not set (a leaf update under a running seat). The run keeps
   // the pack it started with: drop that fact and log it, when the result carries all the step sets.
   let stale: string[] = [];
   if (bound2.length > 0) {
    const step = currentStep(f, this.#reader(f, run));
    // A read applies its own step's sets:, and only while the step it was admitted at is current.
    const owner = b.read === undefined ? step : f.steps.find((s) => s.name === b.read);
    if (!(b.act || b.read !== undefined) || !step || !owner || b.step !== step.name) {
     reject(`facts ${bound2.join(",")} need the current step's act (call was at "${b.step ?? "?"}", now "${step?.name ?? "?"}")`);
     continue;
    }
    const missing = owner.sets.filter((s) => !Object.hasOwn(parsed.facts, s));
    const extra = bound2.filter((n) => !owner.sets.includes(n));
    if (missing.length > 0 || (extra.length > 0 && owner.sets.length === 0)) {
     reject(`step "${owner.name}" sets ${owner.sets.join(",")}; missing ${missing.join(",") || "-"}, extra ${extra.join(",") || "-"}`);
     continue;
    }
    stale = extra;
   }
   const facts = stale.length === 0 ? parsed.facts : Object.fromEntries(names.filter((n) => !stale.includes(n)).map((n) => [n, parsed.facts[n]!]));
   const before = b.read === undefined ? undefined : currentStep(f, this.#reader(f, run))?.name;
   const now = this.#now();
   for (const n of Object.keys(facts)) run.facts[n] = { v: facts[n]!, ts: now, calls: this.#deps.toolCalls() };
   // Re-reading an unchanged state is not progress: a read that leaves the step in place keeps the stuck brake armed.
   if (b.read === undefined || currentStep(f, this.#reader(f, run))?.name !== before) {
    run.stuck = 0;
    delete run.err;
   }
   this.#emit(f, "facts", { ...(b.source ? { intake: "source" as const } : {}), facts, ...(stale.length > 0 ? { reason: `stale flow render: dropped ${stale.join(",")}` } : {}), ...(call ? { call } : {}) }, run);
   this.#save(f, run);
  }
 }

 /** The step's first `ok:` (or, on an error, `fail:`) line holding over the admission fields and result text. */
 #applyOk(f: Flow, run: Run, step: FlowStep, admitted: Binding["fields"], call: string | undefined, text: string, isError: boolean, extra?: FlowToolExtra): void {
  const fields = { tool: admitted.tool, command: admitted.command, path: admitted.path, text };
  for (const line of isError ? step.fail : step.ok) {
   if (!line.when.every((m) => matcherHits(m, fields, "", extra))) continue;
   const now = this.#now();
   for (const a of line.assign) run.facts[a.fact] = { v: a.value, ts: now, calls: this.#deps.toolCalls() };
   run.stuck = 0;
   delete run.err;
   this.#emit(f, "facts", { facts: Object.fromEntries(line.assign.map((a) => [a.fact, a.value])), ...(call ? { call } : {}) }, run);
   this.#save(f, run);
   return;
  }
 }

 /** The host's claim after this result, as the flow's key; undefined when unclaimed (or `key: task` without a task). */
 #claimKey(f: Flow): string | undefined {
  let claim: FlowClaim | undefined;
  try {
   claim = sanitizeClaim(this.#deps.claim?.());
  } catch {
   claim = undefined;
  }
  if (!claim && this.#deps.providers?.length && this.#deps.providerContext) {
   try {
    const ctx = this.#deps.providerContext();
    claim = collectClaim(this.#deps.providers, ctx);
   } catch { claim = undefined; }
  }
  if (!claim) return undefined;
  if (f.key === "thread") return claim.thread;
  return claim.task === undefined ? undefined : `${claim.thread}/${claim.task}`;
 }

 /**
  * A `key:` start call's result (SPEC §13.5): the claim the host confirmed after it selects the run. The same claim keeps
  * its run, finished or not (no reset, no repeated step text); another claim parks the current run and resumes or starts
  * its own. The result then applies as an act of the selected run's current step.
  */
 #keyedResult(f: Flow, admitted: Record<string, string | undefined>, call: string | undefined, text: string, isError: boolean, extra?: FlowToolExtra): void {
  if (isError && text === "") return; // a refused or denied call confirms nothing
  const id = this.#claimKey(f);
  if (id === undefined) {
   this.#emit(f, "reject", { reason: "no confirmed claim", ...(call ? { call } : {}) });
   return;
  }
  const key = keyOf(f);
  let run = this.#runs.get(key);
  if (run?.claim !== id) {
   const parked = this.#parked.get(key) ?? new Map<string, Run>();
   const resumed = parked.get(id);
   if (!resumed && [...this.#runs].filter(([k, r]) => k !== key && r.active).length >= FLOW_ROOT_CAP) {
    this.#emit(f, "reject", { reason: "active root stack cap" });
    this.#deps.notify(`reflex: flow ${key} activation rejected: active root stack cap`);
    return;
   }
   if (run?.claim !== undefined) parked.set(run.claim, run);
   parked.delete(id);
   this.#parked.set(key, parked);
   run = resumed ?? { hash: f.hash, active: true, gen: this.#newRunId(), facts: {}, stuck: 0, blocks: 0, claim: id };
   this.#runs.set(key, run);
   this.#emit(f, resumed ? "reentry" : "start", { reason: `claim ${id}` }, run);
   this.#save(f, run);
  }
  if (!run.active) return; // a finished claim stays finished: late or retried receipts replay nothing
  const step = currentStep(f, this.#reader(f, run));
  if (step?.act && stepActHits(step, admitted, extra)) this.#applyOk(f, run, step, admitted, call, text, isError, extra);
 }


 /** Refuses a stop while any active flow sits at a non-terminal step; brakes hand control back. */
 stop(): string | undefined {
  this.#settle();
  const cfg = this.#deps.config();
  for (const [f, run] of this.#activeRuns()) {
   const step = currentStep(f, this.#reader(f, run));
   if (isReleased(run) || step?.terminal || step?.silent) continue;
   if (!this.#deliverable(f, run)) {
    this.#emit(f, "divergence", { step: step?.name, reason: "stop at a non-terminal step" }, run);
    continue;
   }
   if (this.#stackFor(run)) {
    if (!this.#attempt(f, run, step, true)) continue;
    run.injected = step?.name;
    this.#emit(f, "block", { step: step?.name, delivered: true, reason: "stop at a non-terminal step", stackRoot: this.#rootKey(f, run) }, run);
    this.#save(f, run);
    this.#deps.persist(FLOW_STOP_TYPE, { key: this.#rootKey(f, run), leaf: keyOf(f) });
    return this.#reason(f, step, `Flow ${f.id} is at step "${step?.name ?? "?"}"`, run);
   }
   if (run.stuck >= cfg.flowStuckAfter) {
    run.active = false;
    delete run.pendingJobs;
    const reason = `${run.stuck} refused stops without progress`;
    this.#emit(f, "stuck", { step: step?.name, reason, ...(run.err ? { err: run.err } : {}) }, run);
    this.#halt(f, run, "stuck", step, reason);
    this.#save(f, run);
    this.#deps.notify(`reflex: flow ${f.id} is stuck at step "${step?.name ?? "?"}" — handing control back`);
    continue;
   }
   if ((run.blocks ?? 0) >= cfg.maxStopBlocks) {
    const reason = `maxStopBlocks ${cfg.maxStopBlocks} reached`;
    this.#emit(f, "brake", { step: step?.name, delivered: false, reason, ...(run.err ? { err: run.err } : {}) }, run);
    if (!run.braked) {
     run.braked = true;
     this.#halt(f, run, "brake", step, reason);
     this.#save(f, run);
     this.#deps.notify(`reflex: flow ${f.id} reached maxStopBlocks (${cfg.maxStopBlocks}) at step "${step?.name ?? "?"}" — its stop blocks are logged, not enforced`);
    }
    continue;
   }
   run.stuck++;
   run.injected = step?.name;
   run.blocks = (run.blocks ?? 0) + 1;
   this.#emit(f, "block", { step: step?.name, delivered: true, reason: "stop at a non-terminal step" }, run);
   this.#save(f, run);
   this.#deps.persist(FLOW_STOP_TYPE, { key: keyOf(f) });
   return this.#reason(f, step, `Flow ${f.id} is at step "${step?.name ?? "?"}"`, run);
  }
  return undefined;
 }

 /** Stuck and brake leave a structured session record, not just a notice. */
 #halt(f: Flow, run: Run, event: "stuck" | "brake", step: FlowStep | undefined, reason: string): void {
  this.#deps.persist(FLOW_STUCK_TYPE, { key: keyOf(f), event, step: step?.name, reason, ...(run.err ? { err: run.err } : {}) });
 }


 exportBinding(call: string): ExportedBinding | undefined {
  const bound = this.#bound.get(call);
  const keyed = this.#keyed.get(call);
  if (!bound && !keyed) return undefined;
  const out: ExportedBinding = {};
  if (bound) {
   for (const [key, b] of Object.entries(bound)) {
    out[key] = { ...(b.rootGen ? { rootGen: b.rootGen, frame: b.frame } : {}), ...(b.run.gen !== undefined ? { gen: b.run.gen } : {}), from: b.from, shared: b.shared, ...(b.step !== undefined ? { step: b.step } : {}), act: b.act, ...(b.source ? { source: structuredClone(b.source) } : {}), ...(b.read !== undefined ? { read: b.read } : {}), fields: { ...b.fields }, ...(b.paths ? { paths: [...b.paths] } : {}), ...(b.args ? { args: structuredClone(b.args) } : {}) };
   }
  }
  if (keyed) {
   for (const [key, k] of Object.entries(keyed)) {
    if (out[key] !== undefined) continue;
    out[key] = {
     keyedStart: true,
     flowHash: k.flowHash,
     from: false,
     shared: false,
     act: false,
     fields: {
      ...(k.fields.tool !== undefined ? { tool: k.fields.tool } : {}),
      ...(k.fields.command !== undefined ? { command: k.fields.command } : {}),
      ...(k.fields.path !== undefined ? { path: k.fields.path } : {}),
      ...(k.fields.outside !== undefined ? { outside: k.fields.outside } : {}),
     },
     ...(k.extra?.paths ? { paths: [...k.extra.paths] } : {}),
     ...(k.extra?.args ? { args: structuredClone(k.extra.args) } : {}),
    };
   }
  }
  return out;
 }

 importBinding(call: string, data: unknown): void {
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const binding: Record<string, Binding> = {};
  const keyed: Record<string, { flowHash: string; fields: Record<string, string | undefined>; extra?: FlowToolExtra }> = {};
  for (const [key, raw] of Object.entries(data as Record<string, unknown>)) {
   if (!raw || typeof raw !== "object") continue;
   const d = raw as { keyedStart?: unknown; flowHash?: unknown; gen?: unknown; rootGen?: unknown; frame?: unknown; from?: unknown; shared?: unknown; step?: unknown; act?: unknown; read?: unknown; fields?: unknown; paths?: unknown; args?: unknown; source?: FlowCallBinding["source"] };
   const f = d.fields && typeof d.fields === "object" ? (d.fields as Record<string, unknown>) : {};
   const field = (v: unknown) => (typeof v === "string" ? v : undefined);
   const paths = Array.isArray(d.paths) && d.paths.every((p) => typeof p === "string") ? [...d.paths] : undefined;
   const args = isPlainObject(d.args) ? cloneOwnRecord(structuredClone(d.args)) : undefined;
   if (d.keyedStart === true) {
    if (typeof d.flowHash !== "string" || d.flowHash.length === 0) continue;
    const extra: FlowToolExtra | undefined =
     paths !== undefined || args !== undefined
      ? { ...(paths !== undefined ? { paths } : {}), ...(args !== undefined ? { args } : {}) }
      : undefined;
    keyed[key] = {
     flowHash: d.flowHash,
     fields: { tool: field(f.tool), command: field(f.command), path: field(f.path), outside: field(f.outside) },
     ...(extra ? { extra } : {}),
    };
    continue;
   }
   const live = this.#bindingRun(key, d);
   // Without a matching generation the admission belonged to an earlier run (or a legacy snapshot):
   // a detached placeholder keeps it from ever counting as the current run's producer.
   const run: Run = live && typeof d.gen === "string" && live.gen === d.gen ? live : { hash: "", active: false, facts: {}, stuck: 0 };
   binding[key] = {
    run,
    ...(typeof d.rootGen === "string" && typeof d.frame === "string" ? { rootGen: d.rootGen, frame: d.frame } : {}),
    ...(d.source && Array.isArray(d.source.argv) && d.source.argv.every(x => typeof x === "string") && typeof d.source.run === "string" ? {source: structuredClone(d.source)} : {}),
    from: d.from === true,
    shared: d.shared === true,
    ...(typeof d.step === "string" ? { step: d.step } : {}),
    act: d.act === true,
    ...(typeof d.read === "string" ? { read: d.read } : {}),
    fields: { tool: field(f.tool), command: field(f.command), path: field(f.path) },
    ...(paths ? { paths } : {}),
    ...(args ? { args } : {}),
   };
  }
  if (Object.keys(binding).length > 0) this.#bound.set(call, binding);
  if (Object.keys(keyed).length > 0) this.#keyed.set(call, keyed);
 }


 forecastFrames(): ForecastFrame[] {
  const runs = this.#activeRuns();
  return runs.map(([flow, run]) => {
   const read = this.#reader(flow, run);
   const step = currentStep(flow, read);
   return {
    flow: keyOf(flow), flow_hash: flow.hash, step: step?.name ?? "",
    facts: Object.fromEntries([...flow.facts].sort((a, b) => a.name.localeCompare(b.name)).map((fact) => [fact.name, read(fact.name)])),
    runnable: this.#deliverable(flow, run) && step !== undefined && !step.terminal,
   };
  });
 }

 /** Active, unpaused, non-shadow flow frames for signal-time `when: flow:` gating (pure/read-only). */
 activeFlows(preview?: { event: "prompt" | "tool"; fields: Record<string, string | undefined>; paths?: readonly string[]; args?: Record<string, unknown> }): ActiveFlowRef[] {
  if (this.#deps.paused()) return [];
  const out: ActiveFlowRef[] = [];
  const flowByKey = new Map(this.#flows.map((f) => [keyOf(f), f] as const));
  const started = new Map<string, Flow>();
  let activeCount = [...this.#runs.values()].filter((r) => r.active).length;

  if (preview) {
   for (const f of this.#flows) {
    if (!this.#eligible(f)) continue;
    if (f.key || f.start.event !== preview.event || !matcherHits(f.start.match, preview.fields, FLOW_DEFAULT_FIELD[preview.event], preview)) continue;
    const k = keyOf(f);
    if (this.#deps.isSub?.() && preview.event === "prompt" && this.#runs.has(k) && (this.#deps.inherited?.().has(k) ?? false)) continue;
    if (!this.#runs.get(k)?.active) {
     if (activeCount >= FLOW_ROOT_CAP) continue;
     activeCount++;
    }
    started.set(k, f);
   }
  }

  const emitFrames = (frames: Array<{ key: string; flow: Flow; run: Run; parentStep?: string }>) => {
   let transitions = 0;
   const working = [...frames];
   for (;;) {
    const top = working.at(-1);
    if (!top) return;
    const step = currentStep(top.flow, this.#reader(top.flow, top.run));
    if (step?.run) {
     if (this.#deps.isSub?.()) return;
     if (++transitions > FLOW_STABILIZE_CAP || working.length >= FLOW_DEPTH_CAP) return;
     const baseChild = this.#flows.find((x) => keyOf(x) === step.run && x.start.event === "parent");
     const child = baseChild ? this.#resolveChild(baseChild, top.flow, step) : undefined;
     if (!child) return;
     working.push({ key: keyOf(child), flow: child, run: { hash: child.hash, active: true, facts: {}, stuck: 0, blocks: 0 }, parentStep: step.name });
     continue;
    }
    if (step?.terminal && working.length > 1) {
     if (++transitions > FLOW_STABILIZE_CAP) return;
     const parent = working[working.length - 2]!;
     const target = parent.flow.returns?.find((r) => r.child === top.key);
     if (!target) return;
     working.pop();
     parent.run.facts[target.fact] = { v: step.terminal, ts: this.#now(), calls: this.#deps.toolCalls() };
     continue;
    }
    break;
   }
   if (working.some((frame) => frame.flow.state !== "active")) return;
   const leaf = working.at(-1)!;
   const leafStep = currentStep(leaf.flow, this.#reader(leaf.flow, leaf.run));
   if (!leafStep || leafStep.terminal === "done") return;
   for (let i = 0; i < working.length; i++) {
    const frame = working[i]!;
    const frameStep = i + 1 < working.length ? working[i + 1]!.parentStep : leafStep.name;
    if (frameStep) out.push({ key: frame.key, step: frameStep });
   }
  };

  for (const root of this.#flows) {
   if (!this.#eligible(root)) continue;
   const k = keyOf(root);
   if (started.has(k)) continue;
   const run = this.#runs.get(k);
   if (!run?.active) continue;
   const stack = this.#stacks.get(k);
   if (stack) {
    const frames: Array<{ key: string; flow: Flow; run: Run; parentStep?: string }> = [];
    let valid = true;
    for (let i = 0; i < stack.frames.length; i++) {
     const fr = stack.frames[i]!;
     const fl = this.#flowForFrame(stack, i) ?? flowByKey.get(fr.key);
     if (!fl) { valid = false; break; }
     frames.push({ key: fr.key, flow: fl, run: { ...fr.run, facts: { ...fr.run.facts } }, ...(fr.parentStep !== undefined ? { parentStep: fr.parentStep } : {}) });
    }
    if (valid) emitFrames(frames);
   } else {
    if (root.state !== "active") continue;
    const step = currentStep(root, this.#reader(root, run));
    if (step && step.terminal !== "done") out.push({ key: k, step: step.name });
   }
  }

  for (const [k, f] of started) {
   const freshRun: Run = { hash: f.hash, active: true, facts: {}, stuck: 0, blocks: 0 };
   if (f.steps.some((step) => step.run || step.forceTool)) {
    emitFrames([{ key: k, flow: f, run: freshRun }]);
   } else {
    if (f.state !== "active") continue;
    const step = currentStep(f, this.#reader(f, freshRun));
    if (step && step.terminal !== "done") out.push({ key: k, step: step.name });
   }
  }

  return out;
 }

 /** `/reflex status` summary. */
 summary(): string[] {
  this.#settle();
  return this.#activeRuns().map(([f, run]) => `flow ${keyOf(f)}${f.state === "shadow" ? " (shadow)" : ""} at ${currentStep(f, this.#reader(f, run))?.name ?? "?"}${this.#stackFor(run)?.[1].yieldOwner ? ` — yield to ${this.#stackFor(run)![1].yieldOwner!.owner}` : ""}`);
 }
}

export function createFlowRuntime(deps: FlowDeps): FlowRuntime {
 return new BoundFlowRuntime(deps);
}
