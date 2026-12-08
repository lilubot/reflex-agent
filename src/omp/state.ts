import type { BeforeAgentStartResult, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ReflexLogHandle, VerdictCursor, WorkTracker } from "../loop/index.ts";
import { activeProfileFor, filterFlowsByProfile, VALID_ROLE_ID } from "../core/index.ts";
import { DEFAULT_CONFIG } from "../types.ts";
import type { Config, Flow, FlowClaim, KindProfile, ProfilesConfig, Project, Proposal, Reflex, ReflexError, UntrustedProfile, Verdict, WriteBinding } from "../types.ts";
import { createShellTracker } from "./tool-output.ts";
import { JudgeCache } from "../core/judge.ts";
import type { Judge } from "../core/judge.ts";
import type { ForecastFileV1 } from "../types.ts";
import type { SignalResolution } from "../runtime/index.ts";

/** One factory binding; durable allowances are restored separately from host session entries. */
export class SessionState {
 home = "";
 project: Project | undefined;
 config: Config = DEFAULT_CONFIG;
 reflexes: Reflex[] = [];
 enabledReflexes: Reflex[] = [];
 untrusted: Reflex[] = [];
 untrustedProfiles: UntrustedProfile[] = [];
 profiles: ProfilesConfig | undefined;
 errors: ReflexError[] = [];
 packFiles: Map<string, string[]> | undefined;
 /** Capped domains have missing rules, not merely invalid files. */
 loadStopped: ("project" | "home")[] = [];
 learnedAt = "";
 harnessAt = "";
 log: ReflexLogHandle | undefined;
 /** Last valid dev.reflex.pause on the selected branch; never a global host flag. */
 paused = false;
 judgeCache = new JudgeCache();
 judgeGeneration = 0;
 judgeConfigKey = "";
 judgeController = new AbortController();
 judge: Judge | undefined;
 forecast: ForecastFileV1 | undefined;
 /** Navigation/config/pause invalidates in-flight work and all cached decisions. */
 rotateJudge(): void {
  this.judgeController.abort();
  this.judgeController = new AbortController();
  this.judgeCache = new JudgeCache();
  this.judgeGeneration++;
 }
 isSub = false;
 /** Valid subagent identity fields stamped on working-kind rows (#262); `{}` for a main session. */
 agent: { agent?: string; parent?: string } = {};
 /** Dispatch-declared write roots (#258): null = not resolved yet, undefined = unbound. */
 binding: WriteBinding | undefined | null = null;
 /** Dispatch-declared inherited flow keys (`<scope>/<id>`, SPEC §12.1): null = not resolved yet. */
 flowBinding: readonly string[] | null = null;
 /** A declared inherited flow could not be activated; worker tool admission stays closed. */
 flowBindingError: string | undefined;
 /** Dispatch-declared role (`reflex-bind: kind=<role>`, SPEC §12.1). */
 boundKind: string | undefined;
 /** True when `reflex-bind:` failed closed so profile fallbacks never widen or mask invalid bindings. */
 bindInvalid = false;
 /** Host `ctx.agent.name` for the current session. */
 agentName = "";
 /** Last observed assistant model id in this session (fallback when `REFLEX_MODEL` is unset). */
 model: string | undefined;
 /** True once `restoreBranch` has reconciled persisted flow runs. */
 restored = false;
 stopInjectedThisTurn = false;
 turnTools: string[] = [];
 /** Every tool line of the session (the `session_tools` stop field), not reset per prompt; rebuilt from the branch on restore. */
 sessionTools: string[] = [];
 turnCount = 0;
 pending: Proposal[] = [];
 distillProblems: string[] = [];
 harnessStats: string[] = [];
 harnessPoolIncomplete = false;
 /** Per-log delivery read positions; only appended bytes are parsed. */
 readonly verdictCursor: VerdictCursor = new Map();
 sessionToolCalls = 0;
 /** Evidence writer identity rotates on session initialization; control routing does not. */
 sessionId = "";
 /** §9 work correlation for this writer, rebuilt when `workPattern` changes; it clears itself when `sessionId` rotates. */
 work: { pattern: string; tracker: WorkTracker } | undefined;
 /** Writer session whose `end` row was already emitted (shutdown notifications are idempotent per writer). */
 endedSessionId = "";
 /** Writer session already journaled as a `dev.reflex.writer` branch entry (#6005); any session change re-journals. */
 writerJournaled = "";
 laneId = "";
 readonly disabledPackPaths = new Set<string>();
 controlSessionId = "";
 unsubscribePackControl: (() => void) | undefined;
 /** Host-confirmed session claim supplied by registered providers (SPEC §13.5). */
 claim: FlowClaim | undefined;
 /** Stable file-path allowances; legacy restores also contain raw content hashes. */
 readonly spent = new Set<string>();
 /** Content hashes of delivered once:session tool guards (#6005): a redeploy under a new path stays spent. Kept apart from `spent`, whose shape is the branch-derived allowance set. */
 readonly spentToolHashes = new Set<string>();
 /** Refused write payloads by hold id (#7484); insertion order is age. */
 readonly held = new Map<string, { tool: string; input: Record<string, unknown> }>();
 /** `tool\0targets` of refused writes not yet admitted: the next call on them is a retry. */
 readonly refusedWrites = new Set<string>();
 readonly heldOut = new Set<string>();
 readonly spentTurn = new Set<string>();
 /** Tool blocks kept armed for the rest of a host turn by `keepBlockedForTurn` (#6674). */
 readonly refusedThisTurn = new Set<string>();
 /** Approved ingress asks must not suppress dispatch injections. */
 readonly satisfiedGuards = new Set<string>();
 pendingPrompt: { text: string; logged: Set<string>; rowLogged: boolean; resolution?: SignalResolution; rules?: string; generation?: number; activeFlowsKey?: string } | undefined;
 /** `rules`: the enabled rule and flow hashes the result was computed from; a changed set is never a retry. */
 prepped: { prompt: string; base: string; rules: string; result: BeforeAgentStartResult } | undefined;
 /** Only the host's accepted custom message spends a prepared allowance. */
 preparedDelivery: { verdict: Verdict; skip?: Set<string>; content: string; log: Set<string> } | undefined;
 flows: Flow[] = [];
 untrustedFlows: Flow[] = [];
 flowUi: ExtensionContext | undefined;
 /** Corroborates OMP's temporary-shell notice on overlapping bash calls. */
 readonly shells = createShellTracker();

 /** Retire the old inventory before fallible initialization; preserve branch-restored allowances. */
 reset(): void {
  this.rotateJudge();
  this.log = undefined;
  this.project = undefined;
  this.pending = [];
  this.reflexes = [];
  this.enabledReflexes = [];
  this.untrusted = [];
  this.untrustedProfiles = [];
  this.profiles = undefined;
  this.errors = [];
  this.packFiles = undefined;
  this.loadStopped = [];
  this.flows = [];
  this.untrustedFlows = [];
  this.binding = null;
  this.flowBinding = null;
  this.held.clear();
  this.refusedWrites.clear();
  this.flowBindingError = undefined;
  this.boundKind = undefined;
  this.bindInvalid = false;
  this.agentName = "";
  this.model = undefined;
  this.restored = false;
  this.agent = {};
 }
}

/** Resolve OMP runtime metadata (`kind`, `model`, `env`) with SPEC §3/§12.1 precedence. */
export function effectiveRuntimeContext(state: Pick<SessionState, "boundKind" | "bindInvalid" | "agentName" | "model">): { kind?: string; model?: string; env?: string } {
 const envKindRaw = process.env.REFLEX_KIND?.trim();
 const envKind = envKindRaw && VALID_ROLE_ID.test(envKindRaw) ? envKindRaw : undefined;
 const agentKind = state.agentName && state.agentName !== "main" && VALID_ROLE_ID.test(state.agentName) ? state.agentName : undefined;
 const kind = state.bindInvalid ? undefined : (state.boundKind ?? envKind ?? agentKind);
 const envRaw = process.env.REFLEX_ENV?.trim();
 const env = envRaw && VALID_ROLE_ID.test(envRaw) ? envRaw : undefined;
 const model = process.env.REFLEX_MODEL?.trim() || state.model || undefined;
 return {
  ...(kind !== undefined ? { kind } : {}),
  ...(model !== undefined ? { model } : {}),
  ...(env !== undefined ? { env } : {}),
 };
}

export function effectiveProfile(state: Pick<SessionState, "profiles" | "boundKind" | "bindInvalid" | "agentName" | "model">): KindProfile | undefined {
 if (state.bindInvalid) return undefined;
 return activeProfileFor(state.profiles, effectiveRuntimeContext(state).kind);
}

export function eligibleFlows(state: Pick<SessionState, "flows" | "isSub" | "flowBinding" | "profiles" | "boundKind" | "bindInvalid" | "agentName" | "model" | "home">): Flow[] {
 const prof = effectiveProfile(state);
 if (!state.isSub) {
  return filterFlowsByProfile(
   state.flows.filter((f) => !f.when.some((c) => c.kind === "sub")),
   state.home,
   prof,
  );
 }
 const inherited = new Set(state.flowBinding ?? []);
 const subPool = state.flows.filter((f) => f.when.some((c) => c.kind === "sub") || inherited.has(`${f.scope}/${f.id}`));
 if (!prof || prof.packs === undefined) return subPool;
 const allowedFlows = new Set(prof.flows ?? []);
 return subPool.filter((f) => {
  const key = `${f.scope}/${f.id}`;
  if (f.scope !== "pack" || inherited.has(key) || allowedFlows.has(key)) return true;
  return filterFlowsByProfile([f], state.home, prof).length > 0;
 });
}

export function createSessionState(): SessionState {
 return new SessionState();
}
