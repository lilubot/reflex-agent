// Reflex OMP composition. Event methods retain their own host exception boundaries.
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { HostProviderContext, LogRow, ReflexExtensionOptions as BaseReflexExtensionOptions } from "../types.ts";
import type { Judge } from "../core/judge.ts";
import { collectClaim, createFlowRuntime, DEFAULT_PROVIDER_TIMEOUT_MS, type FlowRuntime } from "../runtime/index.ts";
import { registerReflexCommand } from "./command.ts";
import { createSessionState, effectiveRuntimeContext, type SessionState } from "./state.ts";
import { Delivery, append as appendLog, sessionReady, stamp } from "./deliver.ts";
import { SessionRuntime } from "./session.ts";

function bindReflex(pi: ExtensionAPI, options: ReflexExtensionOptions): void {
 pi.setLabel("Reflex");
 const state = createSessionState();
 state.judge = options.judge;
 const providers = options.providers ?? [];
 const providerTimeoutMs = options.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
 const providerContext = (): HostProviderContext => {
  const { sessionId, controlSessionId, judgeGeneration } = state;
  const isCurrent = () => state.sessionId === sessionId && state.controlSessionId === controlSessionId && state.judgeGeneration === judgeGeneration;
  return {
   cwd: state.project?.root ?? "",
   projectRoot: state.project?.root,
   sessionId,
   controlSessionId,
   isSub: state.isSub,
   paused: state.paused,
   isCurrent,
   exec: pi.exec.bind(pi),
   persist: (customType, data) => {
    if (!isCurrent()) return;
    try { pi.appendEntry(customType, data); } catch { /* best-effort */ }
   },
  };
 };
 const flowRt = createFlowRuntime({
  log: (row) => append({ ts: stamp(), kind: "flow", ...row, session: state.sessionId, root: state.project?.root }),
  persist: (customType, data) => {
   try {
    pi.appendEntry(customType, data);
   } catch {
    try { state.flowUi?.ui.notify("reflex: flow state was not persisted; retaining live state", "warning"); } catch { /* best-effort diagnostic */ }
   }
  },
  notify: (message) => {
   try { state.flowUi?.ui.notify(message, "warning"); } catch {
    // A diagnostic failure must not cancel flow or stop enforcement.
   }
  },
  config: () => state.config,
  toolCalls: () => state.sessionToolCalls,
  paused: () => state.paused,
  now: options.now,
  runId: options.runId,
  // No rulebook-backed free named-tool delivery exists on this host adapter.
  nativeToolChoice: () => "unknown",
  writer: () => state.controlSessionId,
  isSub: () => state.isSub,
  inherited: () => new Set(state.flowBinding ?? []),
  runtimeContext: () => effectiveRuntimeContext(state),
  claim: () => state.claim ?? collectClaim(providers, providerContext()),
  providers,
  providerContext,
  providerTimeoutMs,
 });
 const session = new SessionRuntime(pi, state, flowRt, options.newWriterId ?? randomUUID, providers);
 const delivery = new Delivery(pi, state, flowRt, () => session.reloadReflexes(), providers, providerTimeoutMs);
 const ready = () => sessionReady(state);
 function append(row: LogRow): void { appendLog(state, row); }

 pi.on("session_start", (_event, ctx) => session.start(ctx));
 pi.on("session_switch", (_event, ctx) => session.start(ctx));
 pi.on("session_branch", (_event, ctx) => session.navigate(ctx));
 pi.on("session_tree", (_event, ctx) => session.navigate(ctx));
 pi.on("session_before_compact", (_event, ctx) => session.beforeCompact(ctx));
 pi.on("session_compact", (_event, ctx) => session.compact(ctx));
 pi.on("session_shutdown", () => session.shutdown());
 pi.on("input", (event, ctx) => delivery.input(event, ctx));
 pi.on("before_agent_start", (event, ctx) => delivery.beforeAgentStart(event, ctx));
 pi.on("message_start", (event) => delivery.messageStart(event));
 pi.on("message_end", (event) => delivery.messageEnd(event));
 pi.on("tool_call", (event, ctx) => delivery.toolCall(event, ctx));
 pi.on("tool_result", (event, ctx) => delivery.toolResult(event, ctx));
 pi.on("turn_start", () => delivery.turnStart());
 pi.on("turn_end", (event, ctx) => session.turnEnd(event, ctx));
 pi.on("session_stop", (event, ctx) => delivery.sessionStop(event, ctx));

 registerReflexCommand(pi, {
  state,
  ready,
  flowSummary: () => flowRt.summary(),
  setPaused: (value) => session.setPaused(value),
  reloadReflexes: () => session.reloadReflexes(),
  computeProposals: () => session.computeProposals(),
  runLearning: () => session.runLearning(),
  append,
  distillPath: () => session.distillPath(),
  isHarnessProposal: session.isHarnessProposal,
  sendUserMessage: (text) => pi.sendUserMessage(text),
 });
 options.observe?.(state, flowRt);
}

export interface ReflexExtensionOptions extends BaseReflexExtensionOptions {
 /** Writer-session id generator. Tests inject fixed ids; production always uses `randomUUID`. */
 newWriterId?: () => string;
 now?: () => number;
 /** Optional deterministic flow generations for conformance and replay fixtures. */
 runId?: () => string;
 /** Read-only inspection seam; callers must not mutate the binding. */
 observe?: (state: SessionState, flows: FlowRuntime) => void;
 /** Stubbed judge for deterministic adapter conformance. */
 judge?: Judge;
 /** Optional bound in ms for async provider hooks (`beforeBlock`, `enrichRefusal`, `observeExternalFlow`); default 3000. */
 providerTimeoutMs?: number;
}

/** The extension factory with an injectable writer-id generator (a test seam; the default export is `createReflexExtension()`). */
export function createReflexExtension(options: ReflexExtensionOptions = {}): (pi: ExtensionAPI) => void {
 return (pi) => bindReflex(pi, options);
}

export default createReflexExtension();
