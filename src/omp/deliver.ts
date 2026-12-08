import { hostProfile } from "../core/hosts.ts";
// OMP delivery and receipt accounting. Every event handler retains its host error boundary.
import type { ExtensionAPI, ExtensionContext, InputEvent, InputResult, BeforeAgentStartEvent, BeforeAgentStartResult, ToolCallEvent, ToolCallResult, ToolResultEvent, ToolResultResult, MessageEndEvent, SessionStopEvent, SessionStopResult } from "@oh-my-pi/pi-coding-agent";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { eligible, evaluate, isHeldOut, joinTail, outsideOf, parseSubagentBinding, resultRules } from "../core/index.ts";
import { argKeys, createWorkTracker, poolVerdicts, scrub } from "../loop/index.ts";
import { WORK_KINDS } from "../loop/work.ts";
import { identityDigest } from "../loop/learn.ts";
import { DEFAULT_FIELD, type ActiveFlowRef, type Fired, type HostProvider, type HostProviderContext, type LogRow, type Reflex, type ReflexEvent, type Signal, type Verdict } from "../types.ts";
import {
 decodeAsyncResult,
 DEFAULT_PROVIDER_TIMEOUT_MS,
 collectClaim,
 hasProviderHook,
 keepBlockedForTurn,
 notifyOnSignal,
 resolveSignal,
 runBounded,
 safeBlockForTool,
 safeExemptTool,
 signalMetadata,
 SPENT_TYPE,
 WRITER_TYPE,
 type FlowRuntime,
 type SignalMetadata,
 type SignalResolution,
} from "../runtime/index.ts";
import { effectiveProfile, effectiveRuntimeContext, eligibleFlows, type SessionState } from "./state.ts";
import { dispatchText, toolTargets } from "./targets.ts";
import { flowResultText } from "./tool-output.ts";

/** Stable once: session allowance key (#116): the rule's file path survives content edits,
 * so a mid-session pack redeploy cannot mint a fresh allowance per hash (ids alone collide
 * across packs). The content hash stays the trust and log identity. */
export const normalizeSpendKey = (key: string): string => key.replace(/\\/g, "/");
const spendKeyOf = (r: Pick<Reflex, "path">): string => normalizeSpendKey(r.path);

/** Delivered once:session guards keyed by tool NAME spend their content hash too (#6005): the
 * name, not a command, is what a branch restore can still see. Command-keyed guards restore
 * from spend entries alone, so a fork prefix that dropped one rearms them. */
export const toolNameKeyed = (r: Pick<Reflex, "on" | "match">): boolean =>
 r.on === "tool" && r.match.kind === "regex" && (r.match.field ?? DEFAULT_FIELD.tool) === "tool";

/** #7484: a refused write keeps its payload; `reflex:replay <id>` in any top-level text argument re-issues it. */
const REPLAY = /^reflex:replay ([0-9a-f]{8})$/;
// ponytail: held calls live in memory only and are lost on reload; persist as session entries if replays must survive restarts
const HELD_MAX = 16;
const holdable = (input: Record<string, unknown> | undefined): input is Record<string, unknown> =>
 input !== undefined && (typeof input.content === "string" || typeof input.input === "string" || Array.isArray(input.edits));
function replayId(input: Record<string, unknown> | undefined): string | undefined {
 for (const v of Object.values(input ?? {})) {
  const m = typeof v === "string" ? REPLAY.exec(v.trim()) : null;
  if (m) return m[1];
 }
 return undefined;
}

export function sessionReady(state: SessionState): boolean {
 return state.project !== undefined && state.log !== undefined;
}

/** `matchText`: the host's raw prompt, when `row` holds a trimmed copy (work binding matches the raw text, SPEC §9). */
export function append(state: SessionState, row: LogRow, matchText?: string): void {
 try {
  if (!state.log) return;
  const pattern = state.config.workPattern;
  if (state.work?.pattern !== pattern) state.work = { pattern, tracker: createWorkTracker(pattern) };
  // #262: a subagent writer stamps its identity on every working-kind row it logs (SPEC §9); a main writer carries none
  if (state.agent.agent !== undefined && WORK_KINDS.has(row.kind)) row = { ...row, ...state.agent };
  state.log.append(state.work.tracker.stamp(state.sessionId, row, matchText));
 } catch {
  // a broken log must never break the host
 }
}

/** Row stamps are observability, never control: a broken clock logs ts 0 instead of
 * eating a deliberate block decision (the log write itself is already guarded by append). */
export function stamp(): number {
 try {
  return Date.now();
 } catch {
  return 0;
 }
}

/** Stop-row tail cap (UTF-16 units). */
const STOP_TAIL = 300;

/**
 * One `stop` evidence row (SPEC §9): the scrubbed TAIL (last 300 units) of the final assistant text, tied to the
 * writer session. Scrubbing runs over the entire source BEFORE the cut (never a pre-sliced window), so neither a
 * secret straddling the cut nor a long value whose key sits far before it can leave credential characters in the
 * tail; `sourceTruncated` records that the raw source or its scrubbed form exceeded the cap (the miner refuses such
 * rows). Never throws: evidence must not affect a stop decision.
 */
function logStop(state: SessionState, text: string, metadata: SignalMetadata = {}): void {
 try {
  const project = state.project;
  if (!project) return;
  const scrubbed = scrub(text); // the WHOLE source: a credential's key prefix may sit arbitrarily far before its value
  let tail = scrubbed.slice(-STOP_TAIL);
  if (tail.length > 0 && (tail.charCodeAt(0) & 0xfc00) === 0xdc00) tail = tail.slice(1); // never start inside a surrogate pair
  // Cut if EITHER the raw source or the full scrubbed text exceeds the cap: scrubbing can expand text (a short secret
  // becomes a longer redaction marker), and the dropped prefix must never look like a complete message to the miner.
  append(state, { ts: stamp(), kind: "stop", text: tail, sourceTruncated: text.length > STOP_TAIL || scrubbed.length > STOP_TAIL, session: state.sessionId, root: project.root, ...metadata });
 } catch {
  // evidence only
 }
}

/** Reflex inject text and flow step text, in that order, as one delivery. */
const joinText = (...parts: string[]) => parts.filter(Boolean).join("\n\n");

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** The `tool command|path` line of a call (stop `tools` / `session_tools`). Shared with the branch restore so a
 * resumed session rebuilds exactly the lines a live one accumulates. */
export function toolLine(tool: string, input: Record<string, unknown> | undefined): string {
 const target = str(input?.command) ?? str(input?.path) ?? str(input?.file_path);
 return `${tool} ${target ?? ""}`.trim();
}

const injectText = (v: Verdict) => v.inject.map((f) => f.reflex.body).join("\n\n");

/** D8 provenance: host-visible block/ask reasons end with the rule that produced them; the body stays first. */
const attributed = (r: Reflex, body = r.body) => `${body}\n— reflex ${r.scope}/${r.id}`;

/** `ask` fails closed: no UI, a dismissed dialog, or a dialog that throws all mean "no". */
async function confirmOrNo(ctx: ExtensionContext, f: Fired): Promise<boolean> {
 if (!ctx.hasUI) return false;
 try {
  return (await ctx.ui.confirm(`reflex: ${f.reflex.id}`, attributed(f.reflex))) === true;
 } catch {
  return false;
 }
}

export class Delivery {
 constructor(
  private readonly pi: ExtensionAPI,
  private readonly state: SessionState,
  private readonly flowRt: FlowRuntime,
  private readonly reloadReflexes: () => void,
  private readonly providers: readonly HostProvider[] = [],
  private readonly providerTimeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
 ) { }

 private buildProviderCtx(cwd: string, isCurrent: () => boolean, extra: Partial<HostProviderContext> = {}): HostProviderContext {
  return {
   cwd,
   projectRoot: this.state.project?.root,
   sessionId: this.state.sessionId,
   controlSessionId: this.state.controlSessionId,
   isSub: this.state.isSub,
   paused: this.state.paused,
   isCurrent,
   signal: this.state.judgeController.signal,
   exec: this.pi.exec.bind(this.pi),
   persist: (customType, data) => {
    if (!isCurrent()) return;
    try { this.pi.appendEntry(customType, data); } catch { /* retain live state */ }
   },
   ...extra,
  };
 }

 private async resolve(rules: Reflex[], signal: Signal, activeFlows: readonly ActiveFlowRef[] = this.flowRt.activeFlows()): Promise<SignalResolution | undefined> {
  const writer = this.state.sessionId;
  const generation = this.state.judgeGeneration;
  const isCurrent = () => this.state.sessionId === writer && this.state.judgeGeneration === generation;
  const meta = effectiveRuntimeContext(this.state);
  const resolution = await resolveSignal(rules, signal, this.state.config, {
   judge: this.state.judge, cache: this.state.judgeCache, writer, generation: String(generation),
   signal: this.state.judgeController.signal, isCurrent, paused: this.state.paused,
   flows: this.state.flows, frames: this.flowRt.forecastFrames(), forecast: this.state.forecast,
   activeFlows,
   ...meta,
  });
  return isCurrent() ? resolution : undefined;
 }

 /** Resolve a tool signal, then let a provider mark an eligible un-matched `do: block` rule firing
  * (#8809: shell mutations the pack regex cannot express). A marked block outranks ask/inject. */
 private async resolveTool(
  rules: Reflex[],
  signal: Signal,
  activeFlows: readonly ActiveFlowRef[],
 ): Promise<SignalResolution | undefined> {
  const result = await this.resolve(rules, signal, activeFlows);
  if (!result || result.verdict.block || !hasProviderHook(this.providers, "blockForTool")) return result;
  const meta = effectiveRuntimeContext(this.state);
  const rule = rules.find((r) =>
   r.on === "tool" && r.do === "block" && r.state !== "shadow"
   && eligible(r, signal, { activeFlows, ...meta }) && safeBlockForTool(this.providers, r, signal));
  if (!rule) return result;
  const hit: Fired = { reflex: rule, shadow: false };
  return { ...result, verdict: { inject: [], block: hit, fired: [...result.verdict.fired, hit] } };
 }


 /**
   * Spent session reflexes still log shadow fires, but never act again. Turn injects
   * drop out after delivery; guards keep enforcing every matching operation. Active learned
   * injects are withheld in a deterministic `config.holdout` share of sessions and fire as
   * shadow with `holdout: true` — the control arm outcome scoring compares against.
   */
 private armed(ctx: ExtensionContext, signal?: Signal, pCtx?: HostProviderContext): Reflex[] {
  const eligible: Reflex[] = [];
  // Retain raw reflexes for verdict-delete review, but consult current pooled ownership
  // at delivery time: a foreign verdict can land after this session last reloaded.
  const pool = this.state.enabledReflexes.some((r) => r.scope === "harness") ? poolVerdicts(this.state.home, this.state.verdictCursor) : undefined;
  if (pool?.errors.length && !this.state.harnessPoolIncomplete) {
   try { ctx.ui.notify(`reflex: harness delivery disabled — incomplete pool: ${pool.errors.join("; ")}`, "warning"); } catch {
    // Optional diagnostics must not interfere with unrelated project rules.
   }
  }
  this.state.harnessPoolIncomplete = (pool?.errors.length ?? 0) > 0;
  const rejected = pool && pool.errors.length === 0 ? pool.identities : undefined;
  for (const r of this.state.enabledReflexes) {
   if (r.scope === "harness" && (pool?.errors.length || rejected?.has(identityDigest(r)))) continue;
   if (signal && this.providers.length > 0 && safeExemptTool(this.providers, r, signal, pCtx)) continue;
   if ((r.once === "turn" && r.do === "inject" && this.state.spentTurn.has(r.hash)) || this.state.satisfiedGuards.has(r.hash)) continue;
   if (
    isHeldOut(r, { session: this.state.sessionId, learnedDir: r.scope === "harness" ? this.state.harnessAt : this.state.learnedAt, holdout: this.state.config.holdout })
   ) {
    this.state.heldOut.add(r.hash);
    eligible.push({ ...r, state: "shadow" });
    continue;
   }
   const key = spendKeyOf(r);
   const used = !this.state.refusedThisTurn.has(key)
    && (this.state.spent.has(key) || this.state.spent.has(r.hash) || (r.on === "tool" && this.state.spentToolHashes.has(r.hash)));
   eligible.push(r.once === "session" && used && r.state !== "shadow" ? { ...r, state: "shadow" } : r);
  }
  return eligible;
 }

 /** Identity of what a prompt preparation was computed from: enabled rule and loaded flow hashes. */
 private ruleSet(): string {
  return [...this.state.enabledReflexes.map((r) => r.hash), "|", ...this.state.flows.map((f) => f.hash), "|", JSON.stringify(effectiveRuntimeContext(this.state))].join(",");
 }

 /**
  * `delivered` spends allowances only for actions the host accepted or guards enforced.
  * `skip` omits fires already accounted at ingress; `log` selects fires final at this
  * boundary, leaving deferred injections for dispatch to account exactly once.
  */
 private record(v: Verdict, event: ReflexEvent, opts: { skip?: Set<string>; delivered?: Fired[]; log?: Set<string>; call?: string } = {}): void {
  const deliveredHashes = new Set<string>();
  for (const f of opts.delivered ?? []) {
   deliveredHashes.add(f.reflex.hash);
   if (f.reflex.once === "session") {
    const key = spendKeyOf(f.reflex);
    const alreadySpent = this.state.spent.has(key);
    this.state.spent.add(key);
    // #6674: a provider-marked refusal stays armed for every sibling call of this response;
    // the session allowance is still persisted exactly once.
    if (event === "tool" && f.reflex.do === "block" && keepBlockedForTurn(this.providers, f.reflex)) {
     this.state.refusedThisTurn.add(key);
    }
    // A delivered tool-name-keyed guard also spends its content hash on the live binding
    // (#6005): a redeploy under a new path is the same rule, not a fresh allowance.
    if (toolNameKeyed(f.reflex)) this.state.spentToolHashes.add(f.reflex.hash);
    if (!alreadySpent) {
    try {
      this.pi.appendEntry(SPENT_TYPE, { key, hash: f.reflex.hash }); // survives factory rebuilds and reloads
    } catch {
     try { this.state.flowUi?.ui.notify("reflex: session allowance was not persisted; retaining live spend", "warning"); } catch { /* best-effort diagnostic */ }
    }
   }
   }
   if (f.reflex.once === "turn" && f.reflex.do === "inject") this.state.spentTurn.add(f.reflex.hash);
  }
  for (const f of v.fired) {
   if (opts.skip?.has(f.reflex.hash)) continue;
   // `log` defers a fire's row to a later record() call: an active inject co-fired
   // with an approved ask was NOT delivered at ingress (ask precedence) — logging it
   // here as delivered:false and then skipping it at dispatch would leave delivery
   // unaccounted and its once:session allowance unspent (F3)
   if (opts.log !== undefined && !opts.log.has(f.reflex.hash)) continue;
   append(this.state, {
    ts: stamp(),
    kind: "fired",
    reflex: f.reflex.id,
    hash: f.reflex.hash,
    event,
    action: f.reflex.do,
    shadow: f.shadow,
    delivered: deliveredHashes.has(f.reflex.hash),
    snippet: f.reflex.body,
    ...(opts.call !== undefined ? { call: opts.call } : {}),
    ...(f.shadow && this.state.heldOut.has(f.reflex.hash) ? { holdout: true } : {}),
    session: this.state.sessionId,
    root: this.state.project?.root,
   });
  }
 }

 private logOverride(f: Fired): void { return append(this.state, { ts: stamp(), kind: "override", reflex: f.reflex.id, hash: f.reflex.hash, root: this.state.project?.root }); }

 /** A dispatch-only guard suppresses Reflex delivery. Only a block cancels the host prompt. */
 private guardDispatch(ctx: ExtensionContext, v: Verdict, skip?: Set<string>): boolean {
  if (this.state.paused || (!v.block && !v.ask)) return false;
  if (v.block) {
   // OMP ignores return-value vetoes here. Abort invalidates the host's in-flight
   // preparation before it commits; do not await settlement from inside the hook.
   void ctx.abort()?.catch(error => { console.error("Reflex prompt abort failed:", error); });
   try { ctx.ui.notify(`reflex blocked: ${attributed(v.block.reflex)}`, "warning"); } catch {
    // Diagnostics cannot cancel enforcement.
   }
  }
  // The host returns no dispatch receipt for abort, and a dispatch-only ask is not presented.
  this.record(v, "prompt", { skip });
  return true;
 }

 async input(event: InputEvent, ctx: ExtensionContext): Promise<InputResult> {
  try {
   if (hostProfile("omp").promptVeto !== "omp-ingress") return undefined;
   const text = (event.text ?? "").trim();
   // Consent and its ingress bridge belong only to this input, never a queued sibling.
   this.state.pendingPrompt = undefined;
   this.state.satisfiedGuards.clear();
   // A queued input arrives while the host still has a prompt in flight (not idle) and
   // must leave that preparation's retry cache alone. An input while idle cannot be a
   // retry of anything: the host emits `input` before `prompt()`, and a preparation the
   // host cancelled (`#prepareAgentStart` -> `cancelled`, no message_start/turn_start)
   // has already released its in-flight count, so retire it here.
   // Optional on older hosts: without it, never retire here (the pre-idle behavior) rather than
   // abort this handler and skip prompt guards.
   if (ctx.isIdle?.() === true) this.state.prepped = undefined;
   if (!sessionReady(this.state) || !this.state.project || this.state.paused || ctx.agent.kind === "sub") return undefined;
   if (!text || text.startsWith("/")) return undefined; // never intercept commands
   this.reloadReflexes();
   const rules = this.armed(ctx);
   if (!rules.some((rule) => rule.on === "prompt" && rule.state === "active" && (rule.do === "block" || rule.do === "ask"))) return undefined;
   const signal: Signal = { event: "prompt", fields: { text } };
   const activeFlows = this.flowRt.activeFlows({ event: "prompt", fields: signal.fields });
   const resolution = await this.resolve(rules, signal, activeFlows);
   if (!resolution) return undefined;
   const v = resolution.verdict;
   if (!v.block && !v.ask) {
    if (event.text === text) this.state.pendingPrompt = { text, logged: new Set(), rowLogged: false, resolution, rules: this.ruleSet(), generation: this.state.judgeGeneration, activeFlowsKey: JSON.stringify(activeFlows) };
    return undefined; // dispatch logs this prompt once, with its resolved diagnostics
   }
   const log = (resolved: SignalResolution) => append(this.state, { ts: stamp(), kind: "prompt", text, session: this.state.sessionId, root: this.state.project?.root, ...signalMetadata(resolved) }, event.text);
   if (v.block) {
    log(resolution);
    try { ctx.ui.notify(`reflex blocked: ${attributed(v.block.reflex)}`, "warning"); } catch {
     // Diagnostics cannot cancel enforcement or delivery accounting.
    }
    this.record(v, "prompt", { delivered: [v.block] });
    return { handled: true }; // dispatch never fires: no bridge
   }
   const first = v.ask;
   if (!first) return undefined;
   const writer = this.state.sessionId;
   const generation = this.state.judgeGeneration;
   // Each approval re-resolves without the satisfied guard; a newly selected block or ask is enforced
   // before dispatch. Judge answers are reused, so the loop ends after at most one pass per rule.
   const traces = new Map<string, NonNullable<SignalResolution["judges"]>[number]>();
   const collect = (r: SignalResolution) => { for (const trace of r.judges ?? []) traces.set(trace.hash, trace); };
   const logFinal = (r: SignalResolution) => {
    const ordered = this.state.enabledReflexes.flatMap((rule) => traces.has(rule.hash) ? [traces.get(rule.hash)!] : []);
    log({ ...r, ...(ordered.length ? { judges: ordered.slice(0, 40) } : {}), ...(ordered.length > 40 ? { judges_truncated: true } : {}) });
   };
   collect(resolution);
   const approved: { ask: Fired; verdict: Verdict }[] = [];
   const logged = new Set<string>(); // fires whose row is final at ingress; dispatch must not count them again
   // Approved asks account in order after the one prompt row. An active inject co-fired with an ask was not
   // delivered here (ask precedence suppresses injection): its row and allowance wait for dispatch (F3).
   const flush = () => {
    for (const { ask, verdict } of approved) {
     this.logOverride(ask);
     const final = new Set(verdict.fired.filter((f) => (f.shadow || f.reflex.hash === ask.reflex.hash) && !logged.has(f.reflex.hash)).map((f) => f.reflex.hash));
     for (const hash of final) logged.add(hash);
     this.record(verdict, "prompt", { delivered: ctx.hasUI ? [ask] : [], log: final });
    }
   };
   let current = resolution;
   for (let ask = first; ;) {
    const yes = await confirmOrNo(ctx, ask);
    if (this.state.sessionId !== writer || this.state.judgeGeneration !== generation) return undefined;
    if (!yes) {
     logFinal(current);
     flush();
     try { ctx.ui.notify(`reflex held: ${attributed(ask.reflex)}`, "warning"); } catch {
      // A failed notice cannot turn a refusal into consent.
     }
     this.record(current.verdict, "prompt", { skip: logged, delivered: ctx.hasUI ? [ask] : [] }); // presented only with a UI
     return { handled: true };
    }
    approved.push({ ask, verdict: current.verdict });
    this.state.satisfiedGuards.add(ask.reflex.hash);
    const dispatchFlows = this.flowRt.activeFlows({ event: "prompt", fields: signal.fields });
    const dispatch = await this.resolve(this.armed(ctx), signal, dispatchFlows);
    if (!dispatch) return undefined;
    collect(dispatch);
    const next = dispatch.verdict;
    if (next.block) {
     logFinal(dispatch);
     flush();
     try { ctx.ui.notify(`reflex blocked: ${attributed(next.block.reflex)}`, "warning"); } catch {
      // Diagnostics cannot cancel enforcement or delivery accounting.
     }
     this.record(next, "prompt", { skip: logged, delivered: [next.block] });
     return { handled: true }; // dispatch never fires: no bridge
    }
    current = dispatch;
    if (next.ask) { ask = next.ask; continue; }
    logFinal(dispatch);
    flush();
    // the prompt still dispatches: bridge what ingress already logged so the same
    // logical prompt is not counted twice, and keep the satisfied guards out of
    // dispatch action selection
    this.state.pendingPrompt = { text, logged, rowLogged: true, resolution: dispatch, rules: this.ruleSet(), generation: this.state.judgeGeneration, activeFlowsKey: JSON.stringify(dispatchFlows) };
    return undefined;
   }
  } catch {
   // never eat the user's input because of an adapter bug
  }
  return undefined;
 }

 async beforeAgentStart(event: BeforeAgentStartEvent, ctx: ExtensionContext): Promise<BeforeAgentStartResult> {
  try {
   if (!sessionReady(this.state) || !this.state.project) return undefined;
   const promptVeto = hostProfile("omp").promptVeto === "omp-ingress";
   const prompt = { event: "prompt", fields: { text: event.prompt } } as const;
   {
    const { sessionId, controlSessionId, judgeGeneration } = this.state;
    const pCtx = this.buildProviderCtx(ctx.cwd, () => this.state.sessionId === sessionId && this.state.controlSessionId === controlSessionId && this.state.judgeGeneration === judgeGeneration);
    notifyOnSignal(this.providers, prompt, event, pCtx, this.providerTimeoutMs);
   }
   if (ctx.agent.kind === "sub") {
    if (!promptVeto) return undefined;
    this.ensureSubBinding(ctx);
    if (this.state.flowBindingError) return undefined;
    if (!this.state.paused) {
     const guards = this.armed(ctx).filter(r => r.on === "prompt" && r.do !== "inject");
     if (guards.length) {
      const resolution = await this.resolve(guards, prompt, this.flowRt.activeFlows(prompt));
      if (!resolution || this.guardDispatch(ctx, resolution.verdict)) return undefined;
     }
    }
    this.flowRt.start("prompt", { text: event.prompt });
    const flowText = this.flowRt.stepText();
    if (this.state.paused) return undefined;
    return flowText ? { message: { customType: "reflex", content: flowText, display: false } } : undefined;
   }
   const base = Array.isArray(event.systemPrompt) ? event.systemPrompt.join("\u0000") : event.systemPrompt;
   // Source-base retry: the host re-prepares the SAME submission when another
   // extension's systemPrompt override invalidated the first attempt, and the first
   // returned message was discarded — hand back the cached result without
   // re-logging the prompt or re-spending allowances (a changed system prompt is
   // the retry signature; a genuine re-dispatch of the same text keeps the base).
   // A resubmission that skips `input` (an extension's sendUserMessage) after a cancelled
   // preparation looks identical, so reuse also requires the rule and flow set the result
   // was computed from: an edited, trusted, untrusted or toggled file recomputes.
   if (this.state.prepped && this.state.prepped.prompt === event.prompt && this.state.prepped.base !== base && (promptVeto || !this.state.prepped.result)) {
    this.reloadReflexes();
    if (this.state.prepped.rules === this.ruleSet()) {
     this.state.prepped = { ...this.state.prepped, base }; // the retry becomes the latest preparation
     return this.state.prepped.result;
    }
   }
   this.state.preparedDelivery = undefined;
   this.reloadReflexes();
   if (!promptVeto) {
    // Unknown prompt capability: raw evidence only. No rule evaluation, flow start, injection, or spend.
    this.state.turnTools = [];
    this.state.pendingPrompt = undefined;
    append(this.state, { ts: stamp(), kind: "prompt", text: event.prompt, session: this.state.sessionId, root: this.state.project.root });
    this.state.prepped = { prompt: event.prompt, base, rules: this.ruleSet(), result: undefined }; // a source-base retry must not re-log
    return undefined;
   }
   // one-shot ingress bridge: same logical prompt already logged at ingress →
   // don't log the row again, don't re-count its fires
   const bridged = this.state.pendingPrompt && this.state.pendingPrompt.text === (event.prompt ?? "").trim() ? this.state.pendingPrompt : undefined;
   this.state.pendingPrompt = undefined;
   if (!bridged) this.state.satisfiedGuards.clear();
   const skip = bridged?.logged;
   const activeFlows = this.flowRt.activeFlows(prompt);
   const activeFlowsKey = JSON.stringify(activeFlows);
   const resolution = bridged?.resolution && bridged.rules === this.ruleSet() && bridged.generation === this.state.judgeGeneration && bridged.activeFlowsKey === activeFlowsKey
    ? { ...bridged.resolution, verdict: evaluate(this.armed(ctx), prompt, this.state.config, { ...bridged.resolution.matcherResolution, activeFlows, ...effectiveRuntimeContext(this.state) }) }
    : await this.resolve(this.armed(ctx), prompt, activeFlows);
   if (!resolution) return undefined;
   const v = resolution.verdict;
   if (!bridged?.rowLogged) append(this.state, { ts: stamp(), kind: "prompt", text: event.prompt, session: this.state.sessionId, root: this.state.project.root, ...signalMetadata(resolution) });
   if (this.guardDispatch(ctx, v, skip)) {
    this.state.prepped = undefined;
    if (!v.block) this.state.turnTools = []; // ask suppressed Reflex actions, not dispatch
    return undefined;
   }
   this.state.turnTools = []; // #117: reset only at root dispatch, not ingress or an abort
   this.flowRt.start("prompt", { text: event.prompt });
   const { sessionId, controlSessionId, judgeGeneration } = this.state;
   await this.observeExternalFlows(ctx.cwd);
   if (this.state.sessionId !== sessionId || this.state.controlSessionId !== controlSessionId || this.state.judgeGeneration !== judgeGeneration) return undefined;
   const flowText = this.flowRt.stepText(); // empty while paused: nothing is deliverable
   let result: BeforeAgentStartResult;
   if (this.state.paused) {
    this.record(v, "prompt", { skip, delivered: [] }); // paused: logged, never acted
    result = undefined;
   } else {
    const inject = joinText(injectText(v), flowText);
    // documented delivery: the returned message is appended once after the original
    // batch, so the model sees it in THIS turn (a sendMessage nextTurn delivery
    // queues behind the live turn and never reaches it)
    result = inject ? { message: { customType: "reflex", content: inject, display: false } } : undefined;
    if (result) {
     // Only selected injections await acceptance; all other fire rows are final now.
     const deferred = new Set<string>();
     for (const f of v.inject) deferred.add(f.reflex.hash);
     let finalAtPreparation: Set<string> | undefined;
     for (const f of v.fired) {
      if (!deferred.has(f.reflex.hash) && !skip?.has(f.reflex.hash)) (finalAtPreparation ??= new Set()).add(f.reflex.hash);
     }
     if (finalAtPreparation) this.record(v, "prompt", { log: finalAtPreparation });
     this.state.preparedDelivery = { verdict: v, skip, content: inject, log: deferred };
    } else this.record(v, "prompt", { skip, delivered: [] });
   }
   this.state.prepped = { prompt: event.prompt, base, rules: this.ruleSet(), result };
   return result;
  } catch {
   // injection is best-effort
  }
 }

 messageStart(event: { message: { role: string; customType?: string; content?: unknown } }): void {
  try {
   const delivery = this.state.preparedDelivery;
   const message = event.message;
   if (!delivery || message.role !== "custom" || message.customType !== "reflex" || message.content !== delivery.content) return;
   this.state.preparedDelivery = undefined;
   this.state.prepped = undefined;
   this.record(delivery.verdict, "prompt", { skip: delivery.skip, delivered: delivery.verdict.inject, log: delivery.log });
  } catch {
   // receipt accounting must never interrupt an accepted turn
  }
 }

 /** The subagent's own dispatch text (#258, SPEC §12.1): the first `session_init` task on the branch.
  * Resolves write roots and inherited flow bindings lazily if branch restore did not already resolve them. */
 private ensureSubBinding(ctx: ExtensionContext): void {
  if (!this.state.isSub) {
   this.state.binding = undefined;
   this.state.flowBinding = [];
   this.state.flowBindingError = undefined;
   this.state.bindInvalid = false;
   this.state.boundKind = undefined;
   return;
  }
  if (this.state.binding !== null && this.state.flowBinding !== null) return;
  let task: string | undefined;
  try {
   for (const entry of ctx.sessionManager.getBranch()) {
    const raw = entry !== null && typeof entry === "object" && "task" in entry ? entry.task : undefined;
    if (entry.type === "session_init" && typeof raw === "string") { task = raw; break; }
   }
  } catch { /* an unreadable branch leaves the session unbound */ }
  if (task !== undefined) {
   const parsed = parseSubagentBinding(task, homedir());
   this.state.binding = parsed?.invalid ? { roots: [] } : parsed?.write;
   this.state.flowBinding = parsed ? (parsed.invalid ? [] : parsed.flows.map((f) => `${f.scope}/${f.id}`)) : [];
   this.state.bindInvalid = parsed?.invalid === true;
   this.state.boundKind = parsed?.invalid ? undefined : parsed?.kind;
  } else {
   this.state.binding = undefined;
   this.state.flowBinding = [];
   this.state.bindInvalid = false;
   this.state.boundKind = undefined;
  }
  if (this.state.boundKind !== undefined || this.state.bindInvalid) {
   this.reloadReflexes();
  }
  if (this.state.flowBinding.length > 0) {
   this.flowRt.sync(eligibleFlows(this.state));
   this.state.flowUi = ctx;
   this.state.flowBindingError = this.flowRt.activateInherited(this.state.flowBinding);
  }
 }

 /** Holds a refused write's payload and serves `reflex:replay <id>` (#7484). The replayed call is
  * gated as the held input, so a still-unmet gate refuses it again under the same id. A failing
  * replay blocks: the literal token must never reach the tool as content. */
 async toolCall(event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallResult> {
  const id = replayId(event.input);
  try {
   let input = event.input;
   if (id !== undefined) {
    const held = this.state.held.get(id);
    if (held === undefined || held.tool !== event.toolName) return { block: true, reason: `reflex: no held ${event.toolName} call ${id} in this session; resend the full call.` };
    input = held.input;
   }
   const key = holdable(input) ? `${event.toolName}\0${toolTargets(input).join("\n")}` : undefined;
   const retry = key !== undefined && this.state.refusedWrites.has(key);
   const { sessionId, controlSessionId, judgeGeneration } = this.state;
   const result = await this.gate({ ...event, input }, ctx, { retry, replay: id });
   if (this.state.sessionId !== sessionId || this.state.controlSessionId !== controlSessionId || this.state.judgeGeneration !== judgeGeneration) return undefined;
   if (result && "block" in result) {
    if (key === undefined) return result;
    this.state.refusedWrites.add(key);
    const hold = id ?? randomBytes(4).toString("hex");
    this.state.held.delete(hold);
    this.state.held.set(hold, { tool: event.toolName, input });
    while (this.state.held.size > HELD_MAX) this.state.held.delete(this.state.held.keys().next().value!);
    const note = `reflex held this ${event.toolName} call as ${hold}. Once this is handled, re-issue ${event.toolName} with any one text argument set to exactly \`reflex:replay ${hold}\` instead of resending the payload.`;
    // D8: the body stays first and the reason still ends with its rule attribution
    const at = result.reason.lastIndexOf("\n— reflex ");
    return { block: true, reason: at < 0 ? `${result.reason}\n\n${note}` : `${result.reason.slice(0, at)}\n\n${note}${result.reason.slice(at)}` };
   }
   if (key !== undefined) this.state.refusedWrites.delete(key);
   if (id === undefined) return result;
   this.state.held.delete(id);
   return { ...(result ?? {}), input };
  } catch {
   return id !== undefined ? { block: true, reason: "reflex: replay failed; resend the full call." } : undefined;
  }
 }

 private async gate(event: ToolCallEvent, ctx: ExtensionContext, mark: { retry: boolean; replay: string | undefined }): Promise<ToolCallResult> {
  try {
   if (!sessionReady(this.state) || !this.state.project) return undefined;
   if (this.state.binding === null || this.state.flowBinding === null) this.ensureSubBinding(ctx);
   const tool = event.toolName;
   const command = str(event.input?.command);
   const paths = toolTargets(event.input); // any edit shape, selectors stripped (#259/#260)
   const path = paths[0];
   // #261: a task dispatch with no literal content string matches rules by its dispatch text
   const content = str(event.input?.content) ?? (tool === "task" ? dispatchText(event.input) : undefined);
   const args = argKeys(event.input);
   const line = toolLine(tool, event.input);
   if (line) {
    this.state.turnTools.push(line);
    this.state.sessionTools.push(line);
   }
   this.state.sessionToolCalls++;
   if (this.state.flowBindingError) return { block: true, reason: this.state.flowBindingError };
   const writeBinding = this.state.binding ?? (this.state.bindInvalid ? { roots: [] } : effectiveProfile(this.state)?.write);
   const outside = writeBinding ? outsideOf(writeBinding, ctx.cwd, homedir(), { tool, targets: paths, command }) : undefined;
   const call = str(event.toolCallId);
   const toolArgs = event.input !== null && typeof event.input === "object" && !Array.isArray(event.input) ? event.input : undefined;
   const flowExtra = { paths, ...(toolArgs !== undefined ? { args: toolArgs } : {}) };
   const toolFields = { tool, command, path, content, ...(outside !== undefined ? { outside } : {}) };
   // Preview before resolve so `when: flow:` rules observe flows that this call would start,
   // without mutating flow state if `v.block` or a refused `v.ask` blocks the call.
   const activeFlows = this.flowRt.activeFlows({ event: "tool", fields: toolFields, ...flowExtra });
   // #263: only a subagent session signals `sub`; the field never reaches rows or flows
   const signal: Signal = { event: "tool", paths, ...(toolArgs !== undefined ? { args: toolArgs } : {}), fields: { tool, command, path, content, outside, ...(this.state.isSub ? { sub: "1" } : {}) } };
   const { sessionId, controlSessionId, judgeGeneration } = this.state;
   const isCurrent = () => this.state.sessionId === sessionId && this.state.controlSessionId === controlSessionId && this.state.judgeGeneration === judgeGeneration;
   const turnLines = [...this.state.turnTools];
   const pCtx = this.buildProviderCtx(ctx.cwd, isCurrent, {
    command,
    commandCwd: str(event.input?.cwd),
    toolInput: event.input,
    toolHistory: { lines: turnLines, index: turnLines.length - 1, rules: this.state.enabledReflexes },
    getBranch: () => {
     try {
      return ctx.sessionManager.getBranch();
     } catch {
      return [];
     }
    },
   });
   notifyOnSignal(this.providers, signal, event, pCtx, this.providerTimeoutMs);
   const armed = this.armed(ctx, signal, pCtx);
   let resolution = await this.resolveTool(armed, signal, activeFlows);
   if (!resolution || !isCurrent()) return undefined;
   if (!this.state.paused && hasProviderHook(this.providers, "beforeBlock")) {
    const blockingHits = resolution.verdict.fired.filter((hit) => !hit.shadow && hit.reflex.do === "block");
    if (blockingHits.length > 0) {
     const allowedKeys = new Set<string>();
     for (const hit of blockingHits) {
      let exempted = false;
      for (const p of this.providers) {
       let beforeBlock: HostProvider["beforeBlock"];
       try { beforeBlock = p?.beforeBlock; } catch { continue; }
       if (typeof beforeBlock !== "function") continue;
       const allow = await runBounded(() => beforeBlock.call(p, hit.reflex, signal, pCtx), this.providerTimeoutMs, false);
       if (!isCurrent()) return undefined;
       if (allow === true) { exempted = true; break; }
      }
      if (exempted) allowedKeys.add(`${hit.reflex.path}\0${hit.reflex.hash}`);
     }
     if (allowedKeys.size > 0) {
      const rearmed = this.armed(ctx, signal, pCtx).filter((r) => !allowedKeys.has(`${r.path}\0${r.hash}`));
      resolution = await this.resolveTool(rearmed, signal, activeFlows);
      if (!resolution || !isCurrent()) return undefined;
     }
    }
   }
   const v = resolution.verdict;
   append(this.state, {
    ts: stamp(),
    kind: "tool",
    tool,
    ...(command !== undefined ? { command } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(str(event.toolCallId) !== undefined ? { call: str(event.toolCallId) } : {}),
    ...(mark.retry ? { retry: true } : {}),
    ...(mark.replay !== undefined ? { replay: mark.replay } : {}),
    session: this.state.sessionId,
    root: this.state.project.root,
    ...signalMetadata(resolution),
   });
   // #6005: journal the writer once per binding so a later restore joins this session's fired
   // rows only; a lost record re-arms a guard (safe), never spends another session's allowance.
   if (this.state.writerJournaled !== this.state.sessionId) {
    this.state.writerJournaled = this.state.sessionId;
    try { this.pi.appendEntry(WRITER_TYPE, { session: this.state.sessionId }); } catch { /* lineage is best-effort */ }
   }

   if (this.state.paused) {
    this.flowRt.start("tool", toolFields, flowExtra);
    this.flowRt.guardTool(toolFields, call, flowExtra);
    this.record(v, "tool", { call }); // paused: logged, nothing delivered
    this.state.shells.admit(tool, call);
    return undefined;
   }
   // A block is absolute: a model re-issuing the same command is not an override, so
   // only a user's yes on `ask` ever writes an override row (and can demote a reflex).
   if (v.block) {
    const blocks = v.fired.filter((hit) => !hit.shadow && hit.reflex.do === "block");
    const reasons: string[] = [];
    for (const hit of blocks) {
     const extras: string[] = [];
     for (const p of this.providers) {
      let enrichRefusal: HostProvider["enrichRefusal"];
      try { enrichRefusal = p?.enrichRefusal; } catch { continue; }
      if (typeof enrichRefusal !== "function") continue;
      const extra = await runBounded(() => enrichRefusal.call(p, hit.reflex, signal, pCtx), this.providerTimeoutMs, undefined);
      if (!isCurrent()) return undefined;
      if (typeof extra === "string") {
       const cleaned = extra.replace(/^(?:\r?\n)+/, "");
       if (cleaned.trim() !== "") extras.push(cleaned);
      }
     }
     reasons.push(attributed(hit.reflex, extras.length > 0 ? `${hit.reflex.body}\n\n${extras.join("\n\n")}` : hit.reflex.body));
    }
    this.record(v, "tool", { delivered: blocks, call });
    return { block: true, reason: reasons.join("\n\n") };
   }
   // If an already-active (non-reentering) flow blocks this call, flow block outranks reflex ask/inject
   // and no new tool flow starts for the blocked call.
   if (this.flowRt.wouldBlockTool(toolFields, flowExtra)) {
    const flowBlock = this.flowRt.guardTool(toolFields, call, flowExtra);
    if (flowBlock !== undefined) {
     this.record(v, "tool", { call });
     return { block: true, reason: flowBlock };
    }
   }
   if (v.ask) {
    const ask = v.ask;
    const yes = await confirmOrNo(ctx, ask);
    if (!isCurrent()) return undefined;
    this.record(v, "tool", { delivered: ctx.hasUI ? [ask] : [], call }); // no UI → nobody was asked
    if (yes) {
     this.logOverride(ask);
     this.flowRt.start("tool", toolFields, flowExtra);
     const flowBlock = this.flowRt.guardTool(toolFields, call, flowExtra);
     if (flowBlock !== undefined) return { block: true, reason: flowBlock };
     this.state.shells.admit(tool, call);
     return undefined;
    }
    return {
     block: true,
     reason: ctx.hasUI
      ? attributed(ask.reflex)
      : attributed(ask.reflex, `${ask.reflex.body}\n(needs confirmation, no UI)`),
    };
   }
   this.flowRt.start("tool", toolFields, flowExtra);
   const flowBlock = this.flowRt.guardTool(toolFields, call, flowExtra);
   if (flowBlock !== undefined) {
    this.record(v, "tool", { call });
    return { block: true, reason: flowBlock };
   }
   const reflexText = injectText(v);
   const inject = joinText(reflexText, this.flowRt.stepText());
   this.state.shells.admit(tool, call); // no block from here on: the call executes
   if (inject) {
    this.record(v, "tool", { delivered: reflexText ? v.inject : [], call });
    return { additionalContext: inject };
   }
   this.record(v, "tool", { call });
   return undefined;
  } catch {
   return undefined; // OMP blocks on a throwing tool_call handler; our bugs must not
  }
 }

 private async observeExternalFlows(cwd: string, extra: Partial<HostProviderContext> = {}): Promise<void> {
  if (this.state.isSub || this.state.paused || !this.state.project) return;
  const { sessionId, controlSessionId, judgeGeneration } = this.state;
  const isCurrent = () => this.state.sessionId === sessionId && this.state.controlSessionId === controlSessionId && this.state.judgeGeneration === judgeGeneration;
  const pCtx = this.buildProviderCtx(cwd, isCurrent, extra);
  await this.flowRt.observeExternalFlows(pCtx, isCurrent);
 }

 async toolResult(event: ToolResultEvent, _ctx: ExtensionContext): Promise<ToolResultResult> {
  try {
   if (!sessionReady(this.state) || !this.state.project) return undefined;
   const text = (event.content ?? []).map((c) => (typeof c.text === "string" ? c.text : "")).join("\n");
   const errorKnown = hostProfile("omp").errorFlags === "omp-is-error";
   const call = str(event.toolCallId);
   const overlapped = this.state.shells.settle(call);
   const { sessionId, controlSessionId, judgeGeneration } = this.state;
   const isCurrent = () => this.state.sessionId === sessionId && this.state.controlSessionId === controlSessionId && this.state.judgeGeneration === judgeGeneration;
   const resultSignal: Signal = {
    event: "result",
    fields: { tool: event.toolName, text, error: errorKnown && event.isError === true ? "1" : undefined, ...(this.state.isSub ? { sub: "1" } : {}) },
   };
   const pCtx = this.buildProviderCtx(_ctx.cwd, isCurrent, {
    errorKnown,
    toolInput: event.input,
    command: str(event.input?.command),
    stdout: text,
    commandCwd: str(event.input?.cwd),
    warn: (message) => _ctx.ui.notify(message, "warning"),
   });
   if (errorKnown) {
    await notifyOnSignal(this.providers, resultSignal, event, pCtx, this.providerTimeoutMs);
    if (!isCurrent()) return undefined;
    if (hasProviderHook(this.providers, "getClaim")) this.state.claim = collectClaim(this.providers, pCtx);
    const hasAsync = event.details !== undefined && Object.hasOwn(event.details, "async");
    if (hasAsync) {
     const async = event.details?.async;
     const running = event.toolName === "bash" && event.isError !== true && async !== null && typeof async === "object"
      && "state" in async && async.state === "running" && "type" in async && async.type === "bash"
      && "jobId" in async && typeof async.jobId === "string" && /^[A-Za-z0-9_.-]+$/.test(async.jobId);
     this.flowRt.result(call, text, event.isError === true, "running",
      running ? { id: async.jobId as string, state: "running", overlapped } : undefined);
    } else {
     if (!this.state.flowBindingError) this.flowRt.start("result", { tool: event.toolName, text });
     this.flowRt.result(call, flowResultText(event, text, overlapped), event.isError === true);
     if (event.toolName === "bash" && !event.details?.timedOut && typeof event.input?.command === "string") {
      await this.observeExternalFlows(_ctx.cwd, {
       command: event.input.command,
       stdout: text,
       commandCwd: str(event.input?.cwd),
       toolInput: event.input,
      });
      if (!isCurrent()) return undefined;
     }
    }
   }
   const resolution = await this.resolve(
    // issue #8: learned error remedies see only true failures in their own lane
    resultRules(this.armed(_ctx), this.state.laneId, errorKnown && event.isError === true),
    resultSignal,
   );
   if (!resolution) return undefined;
   const v = resolution.verdict;
   append(this.state, {
    ts: stamp(),
    kind: "result",
    tool: event.toolName,
    error: event.isError === true, // raw evidence; unknown error semantics only withhold success-derived authority below
    text,
    ...(str(event.toolCallId) !== undefined ? { call: str(event.toolCallId) } : {}),
    session: this.state.sessionId,
    root: this.state.project.root,
    ...signalMetadata(resolution),
   });

   // SPEC §13.6: while another call of the batch is in flight the step may still move; its last result delivers.
   const flowText = errorKnown && !this.flowRt.inFlight() ? this.flowRt.stepText() : "";
   const reflexText = injectText(v);
   if (this.state.paused) {
    this.record(v, "result", { call });
    return undefined;
   }
   this.record(v, "result", { delivered: reflexText ? v.inject : [], call });
   const inject = joinText(reflexText, flowText);
   return inject ? { additionalContext: inject } : undefined;
  } catch {
   return undefined;
  }
 }

 /** Finalized host custom messages are notifications, not tool results or activation signals. */
 messageEnd(event: MessageEndEvent): void {
  try {
   if (!sessionReady(this.state) || hostProfile("omp").backgroundResults !== "omp-async-message") return;
   const message = event.message;
   if (message.role !== "custom" || message.customType !== "async-result") return;
   const decoded = decodeAsyncResult(message);
   if ("reason" in decoded) this.flowRt.asyncResult(decoded.jobs ?? [], decoded.reason);
   else this.flowRt.asyncResult(decoded.jobs);
   // Consider the entire delivery before selecting one settled instruction.
   const content = this.flowRt.inFlight() ? "" : this.flowRt.stepText();
   if (content) this.pi.sendMessage({ customType: "reflex", content, display: false }, { deliverAs: "nextTurn" });
  } catch {
   // Unsupported host payloads and optional delivery failures never interrupt the host.
  }
 }

 turnStart(): void {
  this.state.stopInjectedThisTurn = false;
  this.state.prepped = undefined; // a new turn's preparations are never retries
  // #117: tool lines survive turn boundaries so the run's stop sees them all; the clear
  // lives at root dispatch (before_agent_start), not input ingress.
  this.state.spentTurn.clear(); // a new host turn rearms once: turn injections
  this.state.refusedThisTurn.clear(); // sibling refusals end with the response (#6674)
  this.state.shells.clear(); // every call of the previous response has resulted by now
  this.flowRt.turn(); // SPEC §13.6: a still-bound producer was admitted in an earlier turn — release it
 }

 async sessionStop(event: SessionStopEvent, ctx: ExtensionContext): Promise<SessionStopResult> {
  try {
   if (!sessionReady(this.state) || ctx.agent.kind === "sub") return undefined;
   if (hostProfile("omp").stopTiming !== "main-final") { logStop(this.state, event.text ?? ""); return undefined; } // unknown timing: evidence only, no judge call or delivery
   const stopSignal: Signal = {
    event: "stop",
    fields: { text: event.text ?? "", tools: this.state.turnTools.join("\n"), session_tools: joinTail(this.state.sessionTools), tool_calls: String(this.state.sessionToolCalls) },
   };
   {
    const { sessionId, controlSessionId, judgeGeneration } = this.state;
    const pCtx = this.buildProviderCtx(ctx.cwd, () => this.state.sessionId === sessionId && this.state.controlSessionId === controlSessionId && this.state.judgeGeneration === judgeGeneration);
    notifyOnSignal(this.providers, stopSignal, event, pCtx, this.providerTimeoutMs);
   }
   const resolution = await this.resolve(this.armed(ctx), stopSignal);
   if (!resolution) return undefined;
   logStop(this.state, event.text ?? "", signalMetadata(resolution)); // evidence first (a paused session still records it), before any fired row
   if (this.state.paused) return undefined;
   const v = resolution.verdict;
   if (v.block) {
    this.record(v, "stop", { delivered: [v.block] });
    return { decision: "block", reason: attributed(v.block.reflex) };
   }
   this.state.flowUi = ctx;
   const flowBlock = this.flowRt.stop();
   if (flowBlock !== undefined) {
    this.record(v, "stop", { delivered: [] });
    return { decision: "block", reason: flowBlock };
   }
   if (v.ask) {
    const ask = v.ask;
    const yes = await confirmOrNo(ctx, ask);
    this.record(v, "stop", { delivered: ctx.hasUI ? [ask] : [] });
    if (!yes) return { decision: "block", reason: attributed(ask.reflex) };
    this.logOverride(ask);
    return undefined;
   }
   const inject = injectText(v);
   if (inject && !this.state.stopInjectedThisTurn) {
    this.state.stopInjectedThisTurn = true; // at most one continuation per turn; host limits are separate
    this.record(v, "stop", { delivered: v.inject });
    return { continue: true, additionalContext: inject };
   }
   this.record(v, "stop", { delivered: [] });
  } catch {
   return undefined;
  }
  return undefined;
 }
}
