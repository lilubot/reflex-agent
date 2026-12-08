import { hostDiagnostics } from "../core/hosts.ts";
// OMP session loading, branch restoration, and opportunistic learning.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry, TurnEndEvent } from "@oh-my-pi/pi-coding-agent";
import { filterReflexesByProfile, loadReflexes, parseSubagentBinding, projectKey, learnedDirOf } from "../core/index.ts";
import { laneIdOf, normalizeRoot } from "../core/project.ts";
import { reviewHarness } from "../loop/harness.ts";
import { agentFields, autoApply, clusters, distilled, isTrusted, loadConfig, loadTrust, openLog, review, verdictRow } from "../loop/index.ts";
import type { Application, HostProvider, HostProviderContext, Project, Proposal, PauseSnapshot } from "../types.ts";
import { collectClaim, hasProviderHook, PAUSE_TYPE, resetProviders, restoreProviders, SPENT_TYPE, WRITER_TYPE, type FlowRuntime } from "../runtime/index.ts";
import { effectiveProfile, eligibleFlows, type SessionState } from "./state.ts";
import { append, normalizeSpendKey, sessionReady, stamp, toolLine, toolNameKeyed } from "./deliver.ts";
import { readForecast } from "../core/forecast.ts";
import { OmpUsage } from "./usage.ts";

/** The `tool command|path` line of a persisted toolCall block (the `session_tools` stop field).
 * Best effort: a block shape without a name or arguments yields no line, never an error. */
function restoredToolLine(block: unknown): string {
 const b = block as { name?: unknown; toolName?: unknown; arguments?: unknown; input?: unknown };
 const tool = [b.name, b.toolName].find((v): v is string => typeof v === "string") ?? "";
 const raw = b.arguments ?? b.input;
 return toolLine(tool, raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined);
}

export class SessionRuntime {
 private readonly usage = new OmpUsage();

 constructor(
  private readonly pi: ExtensionAPI,
  private readonly state: SessionState,
  private readonly flowRt: FlowRuntime,
  /** Writer-session id generator: `randomUUID` in production, a fixed sequence in tests (see `createReflexExtension`). */
  private readonly newWriterId: () => string = randomUUID,
  private readonly providers: readonly HostProvider[] = [],
 ) { }

 private providerCtx(cwd = this.state.project?.root ?? ""): HostProviderContext {
  const { sessionId, controlSessionId, judgeGeneration } = this.state;
  const isCurrent = () => this.state.sessionId === sessionId && this.state.controlSessionId === controlSessionId && this.state.judgeGeneration === judgeGeneration;
  return {
   cwd,
   projectRoot: this.state.project?.root,
   sessionId,
   controlSessionId,
   isSub: this.state.isSub,
   paused: this.state.paused,
   isCurrent,
   exec: this.pi.exec.bind(this.pi),
   persist: (customType, data) => {
    if (!isCurrent()) return;
    try { this.pi.appendEntry(customType, data); } catch { /* best-effort */ }
   },
  };
 }


 private refreshEnabledReflexes(): void {
  const profileFiltered = filterReflexesByProfile(this.state.reflexes, this.state.home, effectiveProfile(this.state));
  if (this.state.disabledPackPaths.size === 0) {
   this.state.enabledReflexes = profileFiltered;
   return;
  }
  const packsRoot = join(this.state.home, "packs");
  this.state.enabledReflexes = profileFiltered.filter((r) => {
   if (r.scope !== "pack") return true;
   const path = relative(packsRoot, r.path);
   return !this.state.disabledPackPaths.has(sep === "/" ? path : path.replaceAll(sep, "/"));
  });
 }


 private readonly setPackRule = (payload: unknown): void => {
  try {
   if (!sessionReady(this.state) || !payload || typeof payload !== "object" ||
    !("sessionId" in payload) || payload.sessionId !== this.state.controlSessionId ||
    !("packPath" in payload) || typeof payload.packPath !== "string" ||
    !("enabled" in payload) || typeof payload.enabled !== "boolean" ||
    !("acknowledge" in payload) || typeof payload.acknowledge !== "function") return;
   const path = payload.packPath;
   if (!path.endsWith(".md") || path.indexOf("/") < 1 || path.includes("\\") ||
    /^[a-z]:/i.test(path) || posix.isAbsolute(path) ||
    posix.normalize(path) !== path || path.startsWith("../")) return;
   const previousSize = this.state.disabledPackPaths.size;
   if (payload.enabled) this.state.disabledPackPaths.delete(path);
   else this.state.disabledPackPaths.add(path);
   if (this.state.disabledPackPaths.size !== previousSize) this.refreshEnabledReflexes();
   payload.acknowledge();
  } catch {
   // No acknowledgement on failure: callers requiring the gate must refuse to proceed.
  }
 };


 /** Files are tiny; re-reading them on every prompt keeps edits live without a watcher. */
 reloadReflexes(): void {
  if (!this.state.project) return;
  try {
   const config = loadConfig(this.state.home);
   const judgeKey = JSON.stringify([config.llmJudgeEnabled, config.llmJudgeLocalUrl, config.llmJudgeModel, config.llmJudgeTimeoutMs, config.llmJudgeAllowBlocks]);
   if (this.state.judgeConfigKey !== judgeKey) {
    this.state.rotateJudge();
    this.state.judgeConfigKey = judgeKey;
   }
   this.state.config = config;
   const trust = loadTrust(this.state.home);
   const loaded = loadReflexes({ root: this.state.project.root, home: this.state.home, project: this.state.project, learnedDir: this.state.learnedAt || undefined, isTrusted: (h) => isTrusted(trust, h) });
   this.state.reflexes = loaded.reflexes;
   this.state.errors = loaded.errors;
   this.state.untrusted = loaded.untrusted;
   this.state.untrustedProfiles = loaded.untrustedProfiles ?? [];
   this.state.profiles = loaded.profiles;
   this.state.packFiles = loaded.packFiles;
   this.state.loadStopped = loaded.stopped;
   this.state.flows = loaded.flows;
   this.state.untrustedFlows = loaded.untrustedFlows;
   this.state.forecast = readForecast(this.state.config.forecastFile, this.state.flows);
   this.refreshEnabledReflexes();
   this.flowRt.sync(eligibleFlows(this.state));
   if (this.state.flowBinding?.length) this.state.flowBindingError = this.flowRt.activateInherited(this.state.flowBinding);
   if (this.state.restored && !this.state.flowBindingError) {
    const prof = effectiveProfile(this.state);
    if (prof?.flows?.length) this.flowRt.activateProfileFlows(prof.flows);
   }
  } catch {
   this.state.packFiles = undefined; // never retain an apparently current digest after a failed reload
   // keep whatever loaded before
  }
 }


 private async resolveProject(cwd: string): Promise<Project> {
  let root = cwd;
  let remote: string | undefined;
  try {
   const r = await this.pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 5_000 });
   if (r.code === 0 && r.stdout.trim()) root = r.stdout.trim();
  } catch {
   // not a git repo → root stays cwd
  }
  try {
   const m = await this.pi.exec("git", ["remote", "get-url", "origin"], { cwd: root, timeout: 5_000 });
   if (m.code === 0 && m.stdout.trim()) remote = m.stdout.trim();
  } catch {
   // no remote → key falls back to the root path
  }
  return { key: projectKey(root, remote), root, remote };
 }


 private async initSession(ctx: ExtensionContext): Promise<void> {
  // reset() clears the live pause; the restore that follows re-syncs durability
  this.pausedDurable = false;
  // Retire the old binding before any fallible work or project change.
  this.state.reset();
  this.state.unsubscribePackControl?.();
  this.state.unsubscribePackControl = undefined;
  this.state.home = process.env.REFLEX_HOME || join(homedir(), ".reflex");
  this.state.isSub = ctx.agent.kind === "sub";
  this.state.agentName = typeof ctx.agent?.name === "string" ? ctx.agent.name : "";
  // #262: capture the writer's identity once; every working-kind row it logs carries it
  this.state.agent = this.state.isSub ? agentFields(ctx.agent.id, ctx.agent.parentId) : {};
  // per-writer identity: the log file is shared by every session on this project,
  // so a toolCallId alone (unique only within a session) is not a correlation key
  this.state.sessionId = this.newWriterId();
  this.state.heldOut.clear(); // holdout assignment is per writer session
  this.usage.bind(this.state.sessionId, ctx);
  this.state.shells.clear();
  this.state.project = await this.resolveProject(ctx.cwd);
  this.state.laneId = laneIdOf(this.state.project.root);
  this.state.config = loadConfig(this.state.home);
  this.state.learnedAt = learnedDirOf(this.state.home, this.state.project.key, this.state.project.root, this.state.config.learnedInRepo);
  this.state.harnessAt = join(this.state.home, "learned", "_harness");
  this.state.harnessPoolIncomplete = false;
  this.state.verdictCursor.clear();
  this.reloadReflexes();
  this.state.log = openLog(this.state.home, this.state.project.key);
  this.state.unsubscribePackControl = this.pi.events.on("reflex:set-pack-rule", this.setPackRule);
  // A capped load means rules are missing, not just one bad file: say so loudly and say where.
  // Subagents get this warning too: they run the same guard inventory.
  if (this.state.loadStopped.length > 0) {
   ctx.ui.notify(`reflex: rule loading stopped at a cap (${this.state.loadStopped.join(", ")}) — later rules there are absent; /reflex status lists the errors`, "warning");
  }
  if (this.state.isSub) return; // subagents get tool guards (and the cap warning) only: no info notify, no session row, no learning
  const active = this.appendHeader(this.state.project);
  const untrustedCount = this.state.untrusted.length + this.state.untrustedProfiles.length;
  const parts = [
   active > 0 ? `${active} active` : "",
   this.state.reflexes.length - active > 0 ? `${this.state.reflexes.length - active} shadow` : "",
   untrustedCount > 0 ? `${untrustedCount} untrusted` : "",
   this.state.errors.length > 0 ? `${this.state.errors.length} invalid` : "",
   this.state.flows.length > 0 ? `${this.state.flows.length} flow(s)` : "",
   this.state.untrustedFlows.length > 0 ? `${this.state.untrustedFlows.length} untrusted flow(s)` : "",
  ].filter(Boolean);
  if (parts.length > 0) ctx.ui.notify(`reflex: ${parts.join(" · ")}`, "info");
 }

/** Writer-session provenance row (SPEC §9): `session`/`root` identify the writer; returns the active reflex count. */
private appendHeader(project: Project): number {
 const active = this.state.reflexes.filter((r) => r.state === "active").length;
 append(this.state, { ts: Date.now(), kind: "session", host: "omp", ...hostDiagnostics(), project: project.key, active, shadow: this.state.reflexes.length - active, session: this.state.sessionId, root: project.root });
 return active;
}


 /** `<home>/distill/<key>.json`: where `/reflex distill` asks the agent to write its answer. */
 distillPath(): string { return join(this.state.home, "distill", `${this.state.project?.key ?? "none"}.json`); }

 readonly isHarnessProposal = (p: Proposal): boolean => { return normalizeRoot(dirname(resolve(p.path))) === normalizeRoot(resolve(this.state.harnessAt)); };


 /**
   * Lifecycle + mined proposals, plus validated creates from a distill answer if one exists.
   * `distillProblems` keeps the rejected-entry reasons for /reflex review to show.
   */
 computeProposals(): Proposal[] {
  if (!this.state.project || !this.state.log) return [];
  this.state.distillProblems = [];
  try {
   const rows = this.state.log.read();
   // review() already runs learn() against the learned dir; calling both duplicated creates
   const proposals = review({ reflexes: this.state.reflexes, rows, config: this.state.config, root: this.state.project.root, learnedDir: this.state.learnedAt, key: this.state.project.key, lane: this.state.laneId });
   const harness = reviewHarness(this.state.home, this.state.reflexes, this.state.config);
   proposals.push(...harness.proposals);
   this.state.distillProblems.push(...harness.problems);
   this.state.harnessStats = harness.stats;
   try {
    const answerPath = this.distillPath();
    if (existsSync(answerPath)) {
     if (statSync(answerPath).size > 256 * 1024) {
      this.state.distillProblems.push("project distill answer exceeds 256 KiB");
     } else {
      const answer = distilled(readFileSync(answerPath, "utf8"), clusters(rows, { root: this.state.project.root, existing: this.state.reflexes }), {
       learnedDir: this.state.learnedAt,
       key: this.state.project.key,
       existing: this.state.reflexes,
       rows,
       lane: this.state.laneId,
       root: this.state.project.root,
       // Verdict ownership follows the learned store: local stores ignore sibling tombstones.
       rejectedRoot: this.state.config.learnedInRepo ? this.state.project.root : undefined,
      });
      this.state.distillProblems.push(...answer.problems);
      const paths = new Set(proposals.map((p) => p.path));
      proposals.push(...answer.proposals.filter((p) => !paths.has(p.path)));
     }
    }
   } catch {
    this.state.distillProblems.push("project distill answer could not be read or processed");
   }
   return proposals;
  } catch {
   return [];
  }
 }


 /** Mine + review + auto-apply under `autonomy`. Best-effort by design; never throws. */
 runLearning(): { applications: Application[]; pending: Proposal[] } {
  const out = { applications: [] as Application[], pending: [] as Proposal[] };
  if (this.state.isSub || !this.state.project || !this.state.log || this.state.paused) return out;
  try {
   const proposals = this.computeProposals();
   out.applications = [
    ...autoApply(proposals.filter((p) => !this.isHarnessProposal(p)), this.state.config, this.state.project.root, this.state.home, this.state.learnedAt || undefined, {
     maxActive: this.state.config.maxActive,
     activeCount: this.state.reflexes.filter((r) => r.state === "active" && r.scope === "project").length,
    }),
    ...autoApply(proposals.filter(this.isHarnessProposal), this.state.config, this.state.project.root, this.state.home, undefined, {
     maxActive: this.state.config.maxActive,
     activeCount: this.state.reflexes.filter((r) => r.state === "active" && r.scope === "harness").length,
    }, this.state.harnessAt),
   ];
   const attempted = new Set(out.applications.map((a) => a.proposal));
   for (const a of out.applications) {
    const tomb = verdictRow(a.proposal, a.outcome, { session: this.state.sessionId, root: this.state.project.root });
    if (tomb) append(this.state, tomb);
   }
   out.pending = proposals.filter((p) => !attempted.has(p));
   this.state.pending = out.pending;
   if (out.applications.length > 0) this.reloadReflexes();
  } catch {
   // learning is opportunistic
  }
  return out;
 }


 /**
      * Rebuild once:session allowances and attempted tool-call count from the current branch.
      * A rebuilt factory keeps delivered allowances spent (keyed by stable file path, #116: an
      * edit does not re-arm one); navigation before a delivery rearms it and drops abandoned
      * calls. A missing or failing sessionManager keeps current state.
      */
 restoreSpent(ctx: ExtensionContext, preserveTurn = false): SessionEntry[] | undefined {
  if (!preserveTurn) this.state.rotateJudge(); // navigation invalidates in-flight judgments and cached decisions; compaction does not
  // Restore/load may reject a stack before any stop event has supplied a UI context.
  this.state.flowUi = ctx;
  try {
   // Read first: a failed journal read must not erase live safety or retry state.
   const branch = ctx.sessionManager.getBranch();
   this.restoreBranch(branch, preserveTurn, ctx.cwd);
   return branch;
  } catch {
   this.diagnose(ctx, "reflex: could not read selected branch; retaining live state");
  }
 }

private restoreBranch(branch: SessionEntry[], preserveTurn: boolean, cwd = this.state.project?.root ?? ""): void {
 const restored = new Set<string>();
 const writers = new Set<string>();
 const entryHashes = new Set<string>();
 const restoredTools: string[] = [];
 let restoredToolCalls = 0;
 let paused = false;
 for (const entry of branch) {
  if (entry.type === "custom" && entry.customType === PAUSE_TYPE) {
   const data = entry.data as Partial<PauseSnapshot> | null | undefined;
   if (data?.version === 1 && typeof data.paused === "boolean") paused = data.paused;
  }
  if (entry.type === "custom" && entry.customType === WRITER_TYPE) {
   const data = (entry.data ?? {}) as { session?: unknown };
   if (typeof data.session === "string") writers.add(data.session); // #6005: branch-bound writer lineage
  }
  if (entry.type === "message" && entry.message?.role === "assistant") {
   const m = (entry.message as { model?: unknown }).model;
   if (typeof m === "string" && m.trim() !== "") this.state.model = m.trim();
   if (Array.isArray(entry.message.content)) {
    for (const block of entry.message.content) {
     if (block.type !== "toolCall") continue;
     restoredToolCalls++;
     const line = restoredToolLine(block);
     if (line) restoredTools.push(line);
    }
   }
  }
  if (entry.type !== "custom" || entry.customType !== SPENT_TYPE) continue;
  const data = (entry.data ?? {}) as { key?: unknown; hash?: unknown };
  if (typeof data.key === "string") restored.add(normalizeSpendKey(data.key)); // stable identity spend (#116)
  else if (typeof data.hash === "string") restored.add(data.hash); // legacy {hash}-only entries suppress by content
 if (typeof data.hash === "string") entryHashes.add(data.hash); // the hash leg seed for delivered tool guards
 }
 if (this.state.isSub) {
  let task: string | undefined;
  for (const entry of branch) {
   const raw = entry !== null && typeof entry === "object" && "task" in entry ? (entry as { task?: unknown }).task : undefined;
   if (entry.type === "session_init" && typeof raw === "string") { task = raw; break; }
  }
  if (task !== undefined) {
   const parsed = parseSubagentBinding(task, homedir());
   this.state.binding = parsed?.invalid ? { roots: [] } : parsed?.write;
   this.state.flowBinding = parsed ? (parsed.invalid ? [] : parsed.flows.map((f) => `${f.scope}/${f.id}`)) : [];
   this.state.bindInvalid = parsed?.invalid === true;
   this.state.boundKind = parsed?.invalid ? undefined : parsed?.kind;
  } else if (!this.state.flowBindingError) {
   this.state.binding = null;
   this.state.flowBinding = null;
   this.state.bindInvalid = false;
   this.state.boundKind = undefined;
  }
  this.refreshEnabledReflexes();
  if (this.state.flows.length > 0) this.flowRt.sync(eligibleFlows(this.state));
 } else {
  this.state.binding = undefined;
  this.state.flowBinding = [];
  this.state.bindInvalid = false;
  this.state.boundKind = undefined;
  this.refreshEnabledReflexes();
  if (this.state.flows.length > 0) this.flowRt.sync(eligibleFlows(this.state));
 }
 this.flowRt.restore(branch, preserveTurn);
 this.state.flowBindingError = this.flowRt.activateInherited(this.state.flowBinding ?? []);
 this.state.restored = true;
 if (!this.state.flowBindingError) {
  const prof = effectiveProfile(this.state);
  if (prof?.flows?.length) this.flowRt.activateProfileFlows(prof.flows);
 }
 this.state.spent.clear();
 for (const key of restored) this.state.spent.add(key);
 // A rebuild that lost its spend entries still must not re-arm a delivered tool-name-keyed
 // once:session guard (#6005): the branch's dev.reflex.writer entries name the sessions that
 // wrote its tool calls, and those writers' delivered fired rows rejoin by hash, as do present
 // spend entries. The shared project log holds every session's rows, so a writer the branch
 // never recorded cannot spend its allowance. `spent` keeps its branch-derived shape; the hash
 // leg lives in its own set, seeded from all loaded reflexes — disabled packs included, so
 // re-enabling a rule must not re-arm it. Command-keyed guards restore from spend entries
 // alone — a fork prefix that dropped one rearms them — and the content hash also identifies a
 // byte-identical copy in another pack, which keeps its own allowance (session-once.jsonl).
 this.state.spentToolHashes.clear();
 try {
  const toolHashes = new Set(this.state.reflexes.filter((r) => r.once === "session" && toolNameKeyed(r)).map((r) => r.hash));
  for (const hash of restored) if (toolHashes.has(hash)) this.state.spentToolHashes.add(hash);
 for (const hash of entryHashes) if (toolHashes.has(hash)) this.state.spentToolHashes.add(hash);
  if (writers.size > 0 && toolHashes.size > 0) {
   const logRows = this.state.log?.read() ?? [];
   for (const row of logRows) {
    if (row.kind === "fired" && row.event === "tool" && row.delivered && !row.shadow && toolHashes.has(row.hash) && typeof row.session === "string" && writers.has(row.session)) this.state.spentToolHashes.add(row.hash);
   }
  }
 } catch {
  // A failed log read keeps the entry-derived allowances.
 }
 this.state.sessionToolCalls = restoredToolCalls;
 this.state.sessionTools = restoredTools;
 this.state.paused = paused;
 const pCtx = this.providerCtx(cwd);
 restoreProviders(this.providers, branch, pCtx);
 if (hasProviderHook(this.providers, "getClaim")) this.state.claim = collectClaim(this.providers, pCtx);
 this.pausedDurable = paused; // the selected branch is the journal: live and durable agree
 if (!preserveTurn) this.resetNavigation();
}

 private diagnose(ctx: ExtensionContext, message: string): void {
  try { ctx.ui.notify(message, "warning"); } catch { /* diagnostics never throw into the host */ }
 }

 private resetNavigation(): void {
  this.state.prepped = undefined;
  this.state.preparedDelivery = undefined;
  this.state.pendingPrompt = undefined;
  this.state.satisfiedGuards.clear();
  this.state.spentTurn.clear();
  this.state.refusedThisTurn.clear();
  this.state.stopInjectedThisTurn = false;
  this.state.turnTools = [];
  this.state.shells.clear();
 }

 /** Diagnostic preimage only; cancelled compaction has no behavioral side effects. */
 compactPreimage: unknown;
 beforeCompact(ctx: ExtensionContext): void {
  try {
   const branch = ctx.sessionManager.getBranch();
   this.compactPreimage = {
    branch: structuredClone(branch),
    durable: {
     flows: this.flowRt.snapshot(),
     spent: [...this.state.spent].sort(),
     toolCalls: this.state.sessionToolCalls,
     sessionTools: [...this.state.sessionTools],
     paused: this.state.paused,
    },
   };
  } catch {
   this.diagnose(ctx, "reflex: could not capture selected branch before compaction");
  }
 }

 compact(ctx: ExtensionContext): void {
  this.restoreSpent(ctx, true);
  this.compactPreimage = undefined;
 }

 /** The pause value the selected branch's journal holds; differs from `state.paused` after a failed pause append. */
 private pausedDurable = false;

 /** Returns false on observable append failure, never a disk-flush guarantee. */
 setPaused(value: boolean): boolean {
  if (this.state.paused === value && this.pausedDurable === value) return true;
  let persisted = true;
  try {
   const data: PauseSnapshot = { version: 1, paused: value };
   this.pi.appendEntry(PAUSE_TYPE, data);
  } catch { persisted = false; }
  if (persisted) this.pausedDurable = value;
  // A failed pause is safe live; a failed resume must not disable enforcement.
  if (persisted || value) {
   this.state.rotateJudge(); // pause/resume invalidates in-flight judgments and cached decisions
   this.state.paused = value;
   this.state.prepped = undefined;
   this.state.preparedDelivery = undefined;
   this.state.pendingPrompt = undefined;
   this.state.satisfiedGuards.clear();
  }
  return persisted;
 }

 async start(ctx: ExtensionContext): Promise<void> {
  const previousControlSessionId = this.state.controlSessionId;
  try {
   // Pending jobs belong to the host session, not the rotating log writer: establish its identity
   // before the selected branch is restored (the restore validates pending writers against it).
   const nextControlSessionId = ctx.sessionManager.getSessionId();
   if (nextControlSessionId !== this.state.controlSessionId) {
    this.state.disabledPackPaths.clear();
    this.state.claim = undefined; // a claim belongs to one host session
   }
   this.state.controlSessionId = nextControlSessionId;
   if (nextControlSessionId !== previousControlSessionId) resetProviders(this.providers, this.providerCtx(ctx.cwd));
   await this.initSession(ctx);
  } catch {
   this.state.reset();
   // state stays partial; ready() keeps guards off until a later session succeeds
  }
  this.restoreSpent(ctx);
 }

 /** Navigation abandons the previous writer without manufacturing an end row. */
 navigate(ctx: ExtensionContext): void {
  const branch = this.restoreSpent(ctx);
  try {
   this.state.sessionId = this.newWriterId();
   this.state.heldOut.clear();
   if (!this.state.isSub && this.state.project) this.appendHeader(this.state.project); // the rotated writer needs provenance too
   if (branch) this.usage.bind(this.state.sessionId, ctx, branch);
  } catch {
   // Host navigation must not throw because telemetry could not bind.
  }
 }

 shutdown(): void {
  this.state.rotateJudge();
  // Terminal evidence for THIS writer session (SPEC §9 `end`): once per writer, paused sessions included, never a
  // sub-agent, written before the final learning pass and before any state is rotated away.
  if (sessionReady(this.state) && !this.state.isSub && this.state.sessionId !== "" && this.state.endedSessionId !== this.state.sessionId) {
   this.state.endedSessionId = this.state.sessionId;
   append(this.state, { ts: stamp(), kind: "end", session: this.state.sessionId, root: this.state.project?.root, ...this.usage.finish(this.state.sessionId) });
  }
  this.state.unsubscribePackControl?.();
  this.state.unsubscribePackControl = undefined;
  this.runLearning();
 }

 turnEnd(event: TurnEndEvent, ctx: ExtensionContext): void {
  const model = (event.message as { model?: unknown } | undefined)?.model;
  if (typeof model === "string" && model.trim() !== "") this.state.model = model.trim();
  this.usage.collect(this.state.sessionId, event, ctx);
  this.state.turnCount++;
  if (this.state.turnCount % 10 === 0) this.runLearning(); // throttled background learning
 }
}
