// `reflex trace` — explain rule and flow matching, firing, and all skip reasons for a signal or JSONL trace.
import { existsSync, lstatSync, opendirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { evalWithUnless, unlessAllowsRule } from "../core/evaluate.ts";
import { hostProfile } from "../core/hosts.ts";
import {
 activeProfileFor,
 evaluate,
 filterFlowsByProfile,
 filterReflexesByProfile,
 inspectFlow,
 isFlowFile,
 isHeldOut,
 joinTail,
 learnedDirOf,
 parsePackManifest,
 parseReflex,
 parseSubagentBinding,
 REFLEX_VERSION,
 validatePackDependencies,
} from "../core/index.ts";
import { readBounded } from "../core/load.ts";
import {
 envPaused,
 journalPath,
 journalTypes,
 pausedFlag,
 readJournal,
 readSpentSession,
 spendKeyOf,
 type Entry,
} from "../hooks/journal.ts";
import { getHostDescriptor, HOST_REGISTRY, implementedHosts } from "../hosts/registry.ts";
import {
 CODEX_TOOL_INPUT_OPTIONS,
 collectToolTargets,
 computeOutsideField,
 extractToolFields,
 plainObject,
} from "../hooks/tools.ts";
import { createFlowRuntime, type FlowEvent } from "../runtime/index.ts";
import {
 DEFAULT_CONFIG,
 DEFAULT_FIELD,
 KNOWN_HOSTS,
 type ActiveFlowRef,
 type Config,
 type Flow,
 type KindProfile,
 type PackManifest,
 type Project,
 type Reflex,
 type ReflexError,
 type ReflexEvent,
 type ReflexScope,
 type Signal,
 type Verdict,
 type WhenClause,
} from "../types.ts";
import { loadProjectContext } from "./project.ts";
import { CliError, emitJson, type CliOptionSpec, type CliRegistry } from "./registry.ts";

const TRACE_OPTIONS: readonly CliOptionSpec[] = [
 { name: "event", type: "string", valueName: "<event>", choices: ["prompt", "tool", "result", "stop"] as const, description: "Event type to simulate." },
 { name: "tool", type: "string", valueName: "<name>", description: "Tool name for tool/result events (e.g. bash, edit, mcp__github__...)." },
 { name: "command", type: "string", valueName: "<cmd>", description: "Shell command string for tool events." },
 { name: "path", type: "string", valueName: "<file>", repeatable: true, description: "Target file path (repeatable)." },
 { name: "args", type: "string", valueName: "<json>", description: "Structured JSON object of tool arguments (for args.<dotpath>~)." },
 { name: "text", type: "string", valueName: "<str>", description: "Prompt, result output, or assistant stop text." },
 { name: "content", type: "string", valueName: "<str>", description: "Written/edited content or subagent dispatch text." },
 { name: "error", type: "boolean", description: "Mark result event as an error (error=1)." },
 { name: "sub", type: "boolean", description: "Evaluate as a subagent (sub=1)." },
 { name: "kind", type: "string", valueName: "<role>", description: "Active kind:<role> profile (overrides REFLEX_KIND)." },
 { name: "model", type: "string", valueName: "<id>", description: "Model identifier for when: model~<regex> (overrides REFLEX_MODEL)." },
 { name: "env", type: "string", valueName: "<name>", description: "Environment tag for when: env:<name> (overrides REFLEX_ENV)." },
 { name: "dir", type: "string", valueName: "<path>", description: "Project directory (default: cwd)." },
 { name: "home", type: "string", valueName: "<dir>", description: "Reflex home directory override." },
 { name: "host", type: "string", valueName: "<host>", choices: ["auto", ...KNOWN_HOSTS] as const, description: "Host dialect for tool normalization and session lookup (default: auto)." },
 { name: "session", type: "string", valueName: "<id>", description: "Session ID for holdout, once: session, and flow snapshot state." },
 { name: "trace", type: "string", valueName: "<file.jsonl>", description: "Replay a JSONL transcript file step-by-step." },
];

export type TraceSkipReason =
 | "untrusted"
 | "when"
 | "unless"
 | "shadow"
 | "holdout"
 | "once"
 | "profile"
 | "paused"
 | "forecast"
 | "llm-offline"
 | "precedence"
 | "budget";

export interface TraceRuleDecision {
 id: string;
 scope: ReflexScope;
 path: string;
 event: ReflexEvent;
 do: Reflex["do"];
 state: Reflex["state"];
 status: "fired" | "skipped" | "missed";
 reason?: TraceSkipReason | "event" | "no-match";
 detail?: string;
 delivered?: boolean;
 wouldMatch?: boolean;
}

export interface TraceFlowEntry {
 key: string;
 id: string;
 scope: ReflexScope;
 path: string;
 state: Flow["state"];
 status: "active" | "started" | "completed" | "blocked" | "skipped" | "idle";
 reason?: string;
 detail?: string;
 stepBefore?: string;
 stepAfter?: string;
 blockMessage?: string;
}

const SCOPE_ORDER: Record<ReflexScope, number> = { project: 0, user: 1, pack: 2, harness: 3 };
const MAX_RULE_BYTES = 64 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 1_024;
const REMOTE_CAP = 20_000;

function normalizeRemote(remote: string | undefined): string {
 return (remote ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").replace(/\.git$/i, "");
}

function whenLoadHolds(clauses: readonly WhenClause[], project: Project): boolean {
 for (const clause of clauses) {
  if (clause.kind === "has") {
   if (!existsSync(join(project.root, clause.file))) return false;
  } else if (clause.kind === "remote" && !clause.regex.test(normalizeRemote(project.remote).slice(0, REMOTE_CAP))) {
   return false;
  }
 }
 return true;
}

function scanWhenFilteredHome(
 home: string,
 project: Project,
 loaded: ReturnType<typeof loadProjectContext>["loaded"],
): { reflexes: Reflex[]; flows: Flow[] } {
 const reflexes: Reflex[] = [];
 const flows: Flow[] = [];
 const loadedReflexPaths = new Set(loaded.reflexes.map((r) => resolve(r.path)));
 const loadedFlowPaths = new Set(loaded.flows.map((f) => resolve(f.path)));
 const errorPaths = new Set(loaded.errors.map((e) => resolve(e.path)));
 const budget = { entries: 0, bytes: 0 };

 const scanMdDir = (dir: string, scope: "user" | "pack"): boolean => {
  let dh;
  try {
   dh = opendirSync(dir);
  } catch {
   return false;
  }
  try {
   for (;;) {
    const entry = dh.readSync();
    if (!entry) return false;
    if (++budget.entries > MAX_ENTRIES) return true;
    if (entry.isDirectory() || !entry.name.endsWith(".md")) continue;
    const filePath = join(dir, entry.name);
    const absPath = resolve(filePath);
    if (loadedReflexPaths.has(absPath) || loadedFlowPaths.has(absPath) || errorPaths.has(absPath)) continue;
    let st;
    try {
     st = lstatSync(filePath);
    } catch {
     continue;
    }
    if (!st.isFile()) continue;
    const read = readBounded(filePath, Math.min(MAX_RULE_BYTES, MAX_TOTAL_BYTES - budget.bytes));
    budget.bytes += read.bytes;
    if (budget.bytes > MAX_TOTAL_BYTES) return true;
    if (read.err || !read.content) continue;
    const content = read.content.toString("utf8");
    if (isFlowFile(content)) {
     const parsed = inspectFlow(content, filePath, scope, true);
     if (!("message" in parsed) && !whenLoadHolds(parsed.flow.when, project)) {
      flows.push(parsed.flow);
     }
    } else {
     const reflex = parseReflex(content, filePath, scope);
     if (!("message" in reflex) && !whenLoadHolds(reflex.when, project)) {
      reflexes.push(reflex);
     }
    }
   }
  } catch {
   return false;
  } finally {
   dh.closeSync();
  }
 };

 if (scanMdDir(home, "user")) return { reflexes, flows };

 const packsDir = join(home, "packs");
 const presentPacks = new Set<string>();
 const badPacks = new Set<string>();
 const manifests = new Map<string, { manifest: PackManifest; path: string }>();
 const packDirs: string[] = [];

 let packsDh;
 try {
  packsDh = opendirSync(packsDir);
 } catch {
  packsDh = undefined;
 }
 if (packsDh) {
  try {
   for (;;) {
    const entry = packsDh.readSync();
    if (!entry) break;
    if (++budget.entries > MAX_ENTRIES) break;
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    presentPacks.add(name);
    packDirs.push(name);
    const manifestPath = join(packsDir, name, "pack.json");
    let st;
    try {
     st = lstatSync(manifestPath);
    } catch (e) {
     if ((e as NodeJS.ErrnoException).code !== "ENOENT") badPacks.add(name);
     continue;
    }
    if (!st.isFile()) {
     badPacks.add(name);
     continue;
    }
    const read = readBounded(manifestPath, Math.min(MAX_RULE_BYTES, MAX_TOTAL_BYTES - budget.bytes));
    budget.bytes += read.bytes;
    if (budget.bytes > MAX_TOTAL_BYTES) {
     badPacks.add(name);
     break;
    }
    if (read.err || !read.content) {
     badPacks.add(name);
     continue;
    }
    const parsedManifest = parsePackManifest(read.content.toString("utf8"), manifestPath, name);
    if ("message" in parsedManifest) badPacks.add(name);
    else manifests.set(name, { manifest: parsedManifest, path: manifestPath });
   }
  } catch {
   // ignore unreadable packs dir
  } finally {
   packsDh.closeSync();
  }
 }

 if (manifests.size > 0) {
  const depCheck = validatePackDependencies(manifests, presentPacks, REFLEX_VERSION, badPacks);
  for (const bad of depCheck.invalidPacks) badPacks.add(bad);
 }

 for (const name of packDirs) {
  if (badPacks.has(name)) continue;
  if (scanMdDir(join(packsDir, name), "pack")) break;
 }

 reflexes.sort((a, b) => SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
 flows.sort((a, b) => SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
 return { reflexes, flows };
}

function normalizeTool(host: string, name: string): string {
 if (host !== "auto") {
  const aliases = hostProfile(host).toolAliases;
  if (aliases !== "unknown" && Object.hasOwn(aliases, name)) return aliases[name]!;
  return name;
 }
 for (const cand of KNOWN_HOSTS) {
  const aliases = hostProfile(cand).toolAliases;
  if (aliases !== "unknown" && Object.hasOwn(aliases, name)) return aliases[name]!;
 }
 return name;
}

function checkWhenClauses(
 clauses: readonly WhenClause[],
 ctx: {
  project: Project & { root: string };
  signal: Signal;
  activeFlows: readonly ActiveFlowRef[];
  kind?: string;
  model?: string;
  env?: string;
 },
): string | undefined {
 for (const c of clauses) {
  if (c.kind === "has") {
   if (!existsSync(join(ctx.project.root, c.file))) return `when: has:${c.file} (file missing)`;
  } else if (c.kind === "remote") {
   const norm = normalizeRemote(ctx.project.remote).slice(0, 20_000);
   if (!c.regex.test(norm)) return `when: remote~${c.regex.source} (no match)`;
  } else if (c.kind === "failed") {
   if (ctx.signal.fields.error !== "1") return "when: failed (error!=1)";
  } else if (c.kind === "sub") {
   if (ctx.signal.fields.sub !== "1") return "when: sub (not subagent)";
  } else if (c.kind === "flow") {
   const target = `${c.scope}/${c.id}`;
   const matched = ctx.activeFlows.some((ref) => ref.key === target && (c.step === undefined || ref.step === c.step));
   const ok = c.negated ? !matched : matched;
   if (!ok) {
    return `when: ${c.negated ? "!" : ""}flow:${target}${c.step ? `#${c.step}` : ""}`;
   }
  } else if (c.kind === "kind") {
   if (!ctx.kind || c.role !== ctx.kind) return `when: kind:${c.role} (kind=${ctx.kind ?? "unset"})`;
  } else if (c.kind === "env") {
   if (!ctx.env || c.name !== ctx.env) return `when: env:${c.name} (env=${ctx.env ?? "unset"})`;
  } else if (c.kind === "model") {
   if (!ctx.model || !c.regex.test(ctx.model.slice(0, 20_000))) return `when: model~${c.regex.source}`;
  }
 }
 return undefined;
}

function deterministicPatternMatches(r: Reflex, signal: Signal): boolean {
 const def = DEFAULT_FIELD[signal.event];
 if (r.match.kind === "llm") {
  return r.match.prefilter ? evalWithUnless(r.match.prefilter, undefined, signal, def, r) : true;
 }
 return evalWithUnless(r.match, undefined, signal, def, r);
}

interface SessionState {
 spent: Set<string>;
 entries: Entry[];
 toolCalls: number;
 paused: boolean;
}

function journalBackendsForTrace(host: string): { stateDir: string; prefix: string }[] {
 const registered = implementedHosts()
  .map((id) => HOST_REGISTRY[id])
  .filter((d): d is NonNullable<typeof d> => Boolean(d?.stateDir && d.journalPrefix));
 if (host !== "auto") {
  const match = registered.find((d) => d.id === host) ?? getHostDescriptor(host);
  return match?.stateDir && match.journalPrefix ? [{ stateDir: match.stateDir, prefix: match.journalPrefix }] : [];
 }
 return registered.map((d) => ({ stateDir: d.stateDir!, prefix: d.journalPrefix! }));
}

function readSessionState(home: string, host: string, session: string | undefined, envPause: boolean): SessionState {
 const backends = journalBackendsForTrace(host);
 const paused = envPause || backends.some((b) => existsSync(pausedFlag(home, b.stateDir)));
 const spent = new Set<string>();
 const allEntries: Entry[] = [];
 let toolCalls = 0;

 if (session) {
  for (const b of backends) {
   const jPath = journalPath(home, session, b.stateDir);
   if (!existsSync(jPath)) continue;
   const entries = readJournal(jPath);
   allEntries.push(...entries);
   for (const key of readSpentSession(entries)) spent.add(key);
   const types = journalTypes(b.prefix);
   for (const e of entries) {
    if (e.customType === types.call) toolCalls++;
   }
  }
 }
 return { spent, entries: allEntries, toolCalls, paused };
}

function traceSingleSignal(opts: {
 signal: Signal;
 loaded: ReturnType<typeof loadProjectContext>["loaded"];
 whenFilteredReflexes?: readonly Reflex[];
 project: Project & { root: string };
 home: string;
 config: Config;
 learnedDir: string;
 session?: string;
 spentSession: Set<string>;
 paused: boolean;
 activeFlows: readonly ActiveFlowRef[];
 kind?: string;
 model?: string;
 envName?: string;
 profile: KindProfile | undefined;
}): {
 verdict: Verdict;
 decisions: TraceRuleDecision[];
} {
 const {
  signal,
  loaded,
  whenFilteredReflexes = [],
  project,
  home,
  config,
  learnedDir,
  session,
  spentSession,
  paused,
  activeFlows,
  kind,
  model,
  envName,
  profile,
 } = opts;

 const whenGatedSet = new Set(whenFilteredReflexes);
 const allReflexes = [...loaded.reflexes, ...whenFilteredReflexes].sort(
  (a, b) => SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
 );
 const allowedReflexes = new Set(filterReflexesByProfile(allReflexes, home, profile));
 const decisions: TraceRuleDecision[] = [];
 const candidates: Reflex[] = [];

 for (const r of loaded.untrusted) {
  const eventOk = r.on === signal.event;
  const patOk = eventOk && deterministicPatternMatches(r, signal);
  const whenFail = patOk ? checkWhenClauses(r.when, { project, signal, activeFlows, kind, model, env: envName }) : undefined;
  const unlessOk = patOk && !whenFail ? unlessAllowsRule(r, signal, true) : false;
  decisions.push({
   id: r.id,
   scope: r.scope,
   path: r.path,
   event: r.on,
   do: r.do,
   state: r.state,
   status: "skipped",
   reason: "untrusted",
   detail: "untrusted project rule (run `reflex trust` to approve)",
   wouldMatch: eventOk && patOk && !whenFail && unlessOk,
  });
 }

 for (const r of allReflexes) {
  if (r.on !== signal.event) {
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "missed",
    reason: "event",
    detail: `listens on ${r.on}, traced ${signal.event}`,
   });
   continue;
  }
  if (!allowedReflexes.has(r)) {
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "skipped",
    reason: "profile",
    detail: `excluded by kind:${kind ?? "?"} profile packs`,
   });
   continue;
  }
  if (!deterministicPatternMatches(r, signal)) {
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "missed",
    reason: "no-match",
    detail: "match pattern did not match signal",
   });
   continue;
  }
  const whenFail = checkWhenClauses(r.when, { project, signal, activeFlows, kind, model, env: envName });
  if (whenFail) {
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "skipped",
    reason: "when",
    detail: whenFail,
   });
   continue;
  }
  if (whenGatedSet.has(r)) {
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "skipped",
    reason: "when",
    detail: "when: load-time condition not met",
   });
   continue;
  }
  if (!unlessAllowsRule(r, signal, true)) {
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "skipped",
    reason: "unless",
    detail: "exempted by unless: condition",
   });
   continue;
  }
  if (r.state === "shadow") {
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "skipped",
    reason: "shadow",
    detail: "state: shadow (logs fire only, never intervenes)",
   });
   continue;
  }
  const effectiveLearnedDir = r.scope === "harness" ? join(home, "learned", "_harness") : learnedDir;
  const heldOut =
   session !== undefined &&
   (isHeldOut(r, { session, learnedDir: effectiveLearnedDir, holdout: config.holdout }) ||
    (r.learned === true &&
     (r.scope === "project" || r.scope === "harness") &&
     isHeldOut(r, { session, learnedDir: dirname(resolve(r.path)), holdout: config.holdout })));
  if (heldOut) {
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "skipped",
    reason: "holdout",
    detail: `session "${session}" assigned to control arm (holdout=${config.holdout})`,
   });
   continue;
  }
  if (r.once === "session" && (spentSession.has(spendKeyOf(r)) || spentSession.has(r.hash))) {
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "skipped",
    reason: "once",
    detail: "once: session already spent in this session",
   });
   continue;
  }
  if (paused) {
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "skipped",
    reason: "paused",
    detail: "reflex is paused",
   });
   continue;
  }
  if (r.forecast) {
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "skipped",
    reason: "forecast",
    detail: `forecast gate (${r.forecast.flow}#${r.forecast.step}) unavailable offline`,
   });
   continue;
  }
  if (r.match.kind === "llm") {
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "skipped",
    reason: "llm-offline",
    detail: "llm: predicate unverified offline (prefilter matched)",
   });
   continue;
  }
  candidates.push(r);
 }

 const verdict = evaluate(candidates, signal, config, { activeFlows, kind, model: model, env: envName });
 const deliveredSet = new Set<Reflex>();
 if (verdict.block) deliveredSet.add(verdict.block.reflex);
 else if (verdict.ask) deliveredSet.add(verdict.ask.reflex);
 else for (const f of verdict.inject) deliveredSet.add(f.reflex);

 for (const r of candidates) {
  if (deliveredSet.has(r)) {
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "fired",
    delivered: true,
   });
  } else if (verdict.block || verdict.ask) {
   const blocker = verdict.block ?? verdict.ask!;
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "skipped",
    reason: "precedence",
    detail: `superseded by ${blocker.reflex.do} ${blocker.reflex.scope}/${blocker.reflex.id}`,
   });
  } else {
   decisions.push({
    id: r.id,
    scope: r.scope,
    path: r.path,
    event: r.on,
    do: r.do,
    state: r.state,
    status: "skipped",
    reason: "budget",
    detail: `inject budget (${config.injectBudget} chars) exceeded`,
   });
  }
 }

 return { verdict, decisions };
}

function formatTraceReport(opts: {
 event: ReflexEvent;
 signal: Signal;
 verdict: Verdict;
 decisions: TraceRuleDecision[];
 flows: TraceFlowEntry[];
 errors: readonly ReflexError[];
}): string {
 const lines: string[] = [];
 const target = opts.signal.fields.command ?? opts.signal.fields.path ?? opts.signal.fields.tool ?? opts.signal.fields.text ?? "";
 lines.push(`reflex trace: event=${opts.event}${target ? ` (${target.slice(0, 100)})` : ""}`);

 const fired = opts.decisions.filter((d) => d.status === "fired");
 const skipped = opts.decisions.filter((d) => d.status === "skipped");
 const missedCount = opts.decisions.filter((d) => d.status === "missed").length;

 lines.push("", `Matched / Fired (${fired.length}):`);
 if (fired.length === 0) {
  lines.push("  (none)");
 } else {
  for (const d of fired) {
   lines.push(`  [FIRED:${d.do}] ${d.scope}/${d.id} (${d.path})`);
  }
 }

 lines.push("", `Skipped (${skipped.length}):`);
 if (skipped.length === 0) {
  lines.push("  (none)");
 } else {
  for (const d of skipped) {
   lines.push(`  [SKIP:${d.reason}] ${d.scope}/${d.id} — ${d.detail ?? d.reason}`);
  }
 }

 if (opts.flows.length > 0) {
  lines.push("", `Flows (${opts.flows.length}):`);
  for (const f of opts.flows) {
   const stepNote = f.stepBefore || f.stepAfter ? ` [${f.stepBefore ?? "-"} -> ${f.stepAfter ?? "-"}]` : "";
   const reasonNote = f.reason ? ` — ${f.detail ? `${f.reason} (${f.detail})` : f.reason}` : "";
   lines.push(`  [${f.status.toUpperCase()}] ${f.key}${stepNote}${reasonNote}`);
  }
 }

 if (opts.errors.length > 0) {
  lines.push("", `Diagnostics (${opts.errors.length}):`);
  for (const e of opts.errors) {
   lines.push(`  [DIAG] ${e.path}: ${e.message}`);
  }
 }

 lines.push("", `Summary: ${fired.length} fired, ${skipped.length} skipped, ${missedCount} non-matching`);
 return lines.join("\n") + "\n";
}

function flowExtraFromSignal(
 signal: Pick<Signal, "paths" | "args">,
): { paths?: readonly string[]; args?: Record<string, unknown> } | undefined {
 if (!signal.paths && !signal.args) return undefined;
 return {
  ...(signal.paths ? { paths: signal.paths } : {}),
  ...(signal.args ? { args: signal.args } : {}),
 };
}

function dedupePaths(...lists: Array<readonly string[] | undefined>): string[] {
 const out: string[] = [];
 for (const list of lists) {
  if (!list) continue;
  for (const item of list) {
   if (typeof item === "string" && !out.includes(item)) out.push(item);
  }
 }
 return out;
}

function replayJsonlTrace(opts: {
 tracePath: string;
 loaded: ReturnType<typeof loadProjectContext>["loaded"];
 whenFilteredReflexes?: readonly Reflex[];
 project: Project & { root: string };
 home: string;
 osHome: string;
 config: Config;
 learnedDir: string;
 session?: string;
 host: string;
 paused: boolean;
 /** `--sub`: every event is subagent-scoped for flows, as if each row carried `"sub": true`. */
 sub: boolean;
 kind?: string;
 model?: string;
 envName?: string;
 profile: KindProfile | undefined;
}): {
 steps: { index: number; event: ReflexEvent; signal: Signal; fired: TraceRuleDecision[]; skipped: TraceRuleDecision[]; flowBlock?: string }[];
 flows: TraceFlowEntry[];
 errors: ReflexError[];
 summary: { events: number; fired: number; skipped: number; flowBlocks: number };
} {
 const raw = readFileSync(opts.tracePath, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
 const rows: Record<string, any>[] = [];
 for (const line of raw.split("\n")) {
  if (!line.trim()) continue;
  try {
   const parsed: unknown = JSON.parse(line);
   if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) rows.push(parsed as Record<string, any>);
  } catch {
   // skip malformed line
  }
 }

 const spentSession = new Set<string>();
 const activeFlowDefs = filterFlowsByProfile(opts.loaded.flows, opts.home, opts.profile);
 const flowEvents: FlowEvent[] = [];
 let calls = 0;
 // Live hosts run main-scope flows in the main session and `when: sub` flows in subagent sessions; replay keeps one runtime per scope and routes each event by its sub flag.
 const subInheritedFlowKeys = new Set<string>(opts.profile?.flows ?? []);
 const makeRuntime = (isSub: boolean) => {
  const runtime = createFlowRuntime({
   log: (r) => flowEvents.push(r),
   persist: () => {},
   notify: () => {},
   config: () => opts.config,
   toolCalls: () => calls,
   paused: () => opts.paused,
   isSub: () => isSub,
   ...(isSub ? { inherited: () => subInheritedFlowKeys } : {}),
   runtimeContext: () => ({ kind: opts.kind, model: opts.model, env: opts.envName }),
  });
  runtime.sync(activeFlowDefs);
  if (opts.profile?.flows?.length) runtime.activateProfileFlows(opts.profile.flows);
  return runtime;
 };
 const mainRt = makeRuntime(false);
 const subRt = makeRuntime(true);
 const scopeSeen = { main: false, sub: false };

 const applySubagentBindText = (text: string | undefined): void => {
  if (!text) return;
  const parsedBind = parseSubagentBinding(text, opts.osHome);
  if (!parsedBind || parsedBind.invalid || parsedBind.flows.length === 0) return;
  const inheritedKeys = parsedBind.flows.map((f) => `${f.scope}/${f.id}`);
  for (const key of inheritedKeys) subInheritedFlowKeys.add(key);
  subRt.sync(activeFlowDefs);
  subRt.activateInherited(inheritedKeys);
 };

 const steps: { index: number; event: ReflexEvent; signal: Signal; fired: TraceRuleDecision[]; skipped: TraceRuleDecision[]; flowBlock?: string }[] = [];
 const toolById = new Map<string, string>();
 let lastAssistantText = "";
 let sawResults = false;
 let lastMessage: string | undefined;
 const toolHistory: string[] = [];

 const runSignal = (idx: number, signal: Signal, callId?: string, isError = false) => {
  const isSub = opts.sub || signal.fields.sub === "1";
  scopeSeen[isSub ? "sub" : "main"] = true;
  const effectiveSignal: Signal =
   isSub && signal.fields.sub !== "1"
    ? { ...signal, fields: { ...signal.fields, sub: "1" } }
    : signal;
  const rt = isSub ? subRt : mainRt;
  const flowExtra = flowExtraFromSignal(effectiveSignal);
  let flowBlock: string | undefined;
  if (effectiveSignal.event === "prompt") {
   if (isSub) applySubagentBindText(effectiveSignal.fields.text);
   rt.start("prompt", effectiveSignal.fields);
   rt.stepText();
  } else if (effectiveSignal.event === "tool") {
   calls++;
   if (!isSub && /^(?:task|agent|invoke_subagent)$/i.test(effectiveSignal.fields.tool ?? "")) {
    applySubagentBindText(effectiveSignal.fields.content);
   }
   rt.start("tool", effectiveSignal.fields, flowExtra);
   flowBlock = rt.guardTool(effectiveSignal.fields, callId, flowExtra);
   rt.stepText();
  } else if (effectiveSignal.event === "result") {
   rt.start("result", effectiveSignal.fields);
   rt.result(callId, effectiveSignal.fields.text ?? "", isError);
   rt.stepText();
  } else if (effectiveSignal.event === "stop") {
   flowBlock = rt.stop();
  }

  const res = traceSingleSignal({
   signal: effectiveSignal,
   loaded: opts.loaded,
   whenFilteredReflexes: opts.whenFilteredReflexes,
   project: opts.project,
   home: opts.home,
   config: opts.config,
   learnedDir: opts.learnedDir,
   session: opts.session,
   spentSession,
   paused: opts.paused,
   activeFlows: rt.activeFlows(),
   kind: opts.kind,
   model: opts.model,
   envName: opts.envName,
   profile: opts.profile,
  });

  for (const d of res.decisions) {
   if (d.status === "fired") {
    const r = opts.loaded.reflexes.find((x) => x.id === d.id && x.scope === d.scope && x.path === d.path);
    if (r?.once === "session") {
     spentSession.add(spendKeyOf(r));
     spentSession.add(r.hash);
    }
   }
  }

  steps.push({
   index: idx,
   event: effectiveSignal.event,
   signal: effectiveSignal,
   fired: res.decisions.filter((d) => d.status === "fired"),
   skipped: res.decisions.filter((d) => d.status === "skipped"),
   ...(flowBlock ? { flowBlock } : {}),
  });
 };

 let idx = 0;
 const hookDialect = opts.host === "auto" ? "claude-code" : opts.host;
 const toolInputOpts = getHostDescriptor(hookDialect)?.toolInputOptions ?? (hookDialect === "codex" ? CODEX_TOOL_INPUT_OPTIONS : undefined);
 for (const row of rows) {
  if (row.event === "prompt" || row.event === "tool" || row.event === "result" || row.event === "stop") {
   idx++;
   const rawTool = typeof row.tool === "string" ? row.tool : undefined;
   const tool = rawTool ? normalizeTool(opts.host, rawTool) : undefined;
   const args = plainObject(row.args);
   const extracted =
    row.event === "tool" && args && rawTool
     ? extractToolFields(hookDialect, rawTool, args, toolInputOpts)
     : undefined;
   const command = typeof row.command === "string" ? row.command : extracted?.command;
   const content = typeof row.content === "string" ? row.content : extracted?.content;
   const rowPaths = Array.isArray(row.paths) ? row.paths.filter((x): x is string => typeof x === "string") : [];
   const argPaths = Array.isArray(args?.paths) ? args.paths.filter((x): x is string => typeof x === "string") : [];
   const explicitPath = typeof row.path === "string" ? [row.path] : undefined;
   const extractedPath =
    explicitPath || rowPaths.length > 0 || extracted?.path === undefined ? undefined : [extracted.path];
   const targets = dedupePaths(explicitPath, rowPaths, extractedPath, argPaths);
   const path = typeof row.path === "string" ? row.path : targets[0];
   const signalPaths = rowPaths.length > 0 || targets.length > 1 ? targets : undefined;
   const outside =
    row.event === "tool" && tool
     ? computeOutsideField(
        opts.profile,
        typeof row.cwd === "string" ? row.cwd : opts.project.root,
        opts.osHome,
        tool,
        targets,
        command,
       )
     : undefined;
   const fields: Record<string, string | undefined> = {
    ...(tool ? { tool } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(typeof row.text === "string" ? { text: row.text } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(outside !== undefined ? { outside } : {}),
    ...(row.error ? { error: "1" } : {}),
    ...(row.sub ? { sub: "1" } : {}),
   };
   const callId =
    typeof row.call === "string" ? row.call : typeof row.tool_use_id === "string" ? row.tool_use_id : undefined;
   runSignal(
    idx,
    { event: row.event, fields, ...(signalPaths ? { paths: signalPaths } : {}), ...(args ? { args } : {}) },
    callId,
    Boolean(row.error),
   );
   continue;
  }

  if (typeof row.hook_event_name === "string") {
   idx++;
   const he = row.hook_event_name;
   const rowSub = row.sub ? { sub: "1" } : {};
   if (he === "UserPromptSubmit") {
    runSignal(idx, { event: "prompt", fields: { text: typeof row.prompt === "string" ? row.prompt : "", ...rowSub } });
   } else if (he === "PreToolUse" || he === "PostToolUse") {
    const rawTool = typeof row.tool_name === "string" ? row.tool_name : "";
    const fields = extractToolFields(hookDialect, rawTool, row.tool_input, toolInputOpts);
    const args = plainObject(row.tool_input);
    if (he === "PreToolUse") {
     const targets = dedupePaths(collectToolTargets(fields, args));
     const path = fields.path ?? targets[0];
     const outside = computeOutsideField(
      opts.profile,
      typeof row.cwd === "string" ? row.cwd : opts.project.root,
      opts.osHome,
      fields.tool,
      targets,
      fields.command,
     );
     const toolFields: Record<string, string | undefined> = {
      ...fields,
      ...(path !== undefined ? { path } : {}),
      ...(outside !== undefined ? { outside } : {}),
      ...rowSub,
     };
     const signalPaths = targets.length > 1 ? targets : undefined;
     runSignal(
      idx,
      { event: "tool", fields: toolFields, ...(signalPaths ? { paths: signalPaths } : {}), ...(args ? { args } : {}) },
      typeof row.tool_use_id === "string" ? row.tool_use_id : undefined,
     );
    } else {
     const resp = typeof row.tool_response === "string" ? row.tool_response : row.tool_response ? JSON.stringify(row.tool_response) : "";
     const isErr = Boolean(row.error || row.is_error || (plainObject(row.tool_response)?.is_error === true));
     runSignal(
      idx,
      { event: "result", fields: { ...fields, text: resp, ...(isErr ? { error: "1" } : {}), ...rowSub }, ...(args ? { args } : {}) },
      typeof row.tool_use_id === "string" ? row.tool_use_id : undefined,
      isErr,
     );
    }
   } else if (he === "Stop") {
    runSignal(idx, { event: "stop", fields: { text: typeof row.last_assistant_message === "string" ? row.last_assistant_message : "", ...rowSub } });
   }
   continue;
  }

  if (row.type === "user") {
   const mc = row.message?.content ?? row.content;
   if (typeof mc === "string" && mc.trim()) {
    idx++;
    runSignal(idx, { event: "prompt", fields: { text: mc } });
   } else if (Array.isArray(mc)) {
    for (const c of mc) {
     if (c?.type === "tool_result") {
      sawResults = true;
      idx++;
      const text = typeof c.content === "string" ? c.content : Array.isArray(c.content) ? c.content.map((x: any) => x?.text ?? "").join("\n") : "";
      const tool = typeof c.tool_use_id === "string" ? toolById.get(c.tool_use_id) : undefined;
      runSignal(
       idx,
       { event: "result", fields: { ...(tool ? { tool } : {}), text, ...(c.is_error === true ? { error: "1" } : {}) } },
       typeof c.tool_use_id === "string" ? c.tool_use_id : undefined,
       c.is_error === true,
      );
     }
    }
   }
   continue;
  }

  if (row.type === "assistant" && row.message) {
   const id = row.message.id;
   if (id !== lastMessage && sawResults) {
    const turnRt = opts.sub || row.sub ? subRt : mainRt;
    turnRt.turn();
    mainRt.stepText();
    subRt.stepText();
    sawResults = false;
   }
   lastMessage = id;
   const content = row.message.content;
   if (typeof content === "string") {
    lastAssistantText = content;
    continue;
   }
   if (Array.isArray(content)) {
    const say = content.filter((c: any) => c?.type === "text" && typeof c.text === "string").map((c: any) => c.text).join("\n");
    if (say) lastAssistantText = say;
    for (const u of content.filter((c: any) => c?.type === "tool_use")) {
     idx++;
     const fields = extractToolFields(hookDialect, typeof u.name === "string" ? u.name : "", u.input, toolInputOpts);
     const args = plainObject(u.input);
     const targets = dedupePaths(collectToolTargets(fields, args));
     const path = fields.path ?? targets[0];
     const outside = computeOutsideField(
      opts.profile,
      typeof row.cwd === "string" ? row.cwd : opts.project.root,
      opts.osHome,
      fields.tool,
      targets,
      fields.command,
     );
     const toolFields: Record<string, string | undefined> = {
      ...fields,
      ...(path !== undefined ? { path } : {}),
      ...(outside !== undefined ? { outside } : {}),
     };
     const signalPaths = targets.length > 1 ? targets : undefined;
     if (typeof u.id === "string") toolById.set(u.id, fields.tool);
     const line = `${fields.tool} ${toolFields.command ?? toolFields.path ?? ""}`.trim();
     if (line) toolHistory.push(line);
     runSignal(
      idx,
      { event: "tool", fields: toolFields, ...(signalPaths ? { paths: signalPaths } : {}), ...(args ? { args } : {}) },
      typeof u.id === "string" ? u.id : undefined,
     );
    }
   }
   continue;
  }

  if (row.type === "system" && row.subtype === "hook_response" && row.hook_event === "Stop") {
   idx++;
   runSignal(idx, {
    event: "stop",
    fields: { text: lastAssistantText, tools: toolHistory.join("\n"), session_tools: joinTail(toolHistory), tool_calls: String(calls) },
   });
  }
 }

 const totalFired = steps.reduce((a, s) => a + s.fired.length, 0);
 const totalSkipped = steps.reduce((a, s) => a + s.skipped.length, 0);
 const totalFlowBlocks = steps.filter((s) => s.flowBlock !== undefined).length;
 const flows: TraceFlowEntry[] = [];
 if (steps.length > 0) {
  for (const f of activeFlowDefs) {
   const isSubFlow = f.when.some((c) => c.kind === "sub");
   const inheritedInSub = !isSubFlow && scopeSeen.sub && subInheritedFlowKeys.has(`${f.scope}/${f.id}`);
   if (isSubFlow ? scopeSeen.sub : scopeSeen.main || inheritedInSub) continue;
   flows.push({
    key: `${f.scope}/${f.id}`,
    id: f.id,
    scope: f.scope,
    path: f.path,
    state: f.state,
    status: "skipped",
    reason: "scope",
    detail: isSubFlow
     ? 'scope: sub not entered (no subagent events; mark events "sub": true or pass --sub)'
     : "scope: main not entered (every event is subagent-scoped)",
   });
  }
 }
 return {
  steps,
  flows,
  errors: opts.loaded.errors,
  summary: { events: steps.length, fired: totalFired, skipped: totalSkipped, flowBlocks: totalFlowBlocks },
 };
}

export function registerTraceCommand(registry: CliRegistry): void {
 registry.register({
  name: "trace",
  summary: "Trace why rules and flows match, fire, or are skipped for an event or JSONL transcript",
  usage: "reflex trace --event <prompt|tool|result|stop> [options] | reflex trace --trace <file.jsonl> [options]",
  options: TRACE_OPTIONS,
  examples: [
   'reflex trace --event tool --tool bash --command "git push --force" --dir .',
   'reflex trace --event tool --tool mcp__github__update_issue --args \'{"state":"closed"}\' --json',
   "reflex trace --trace ./runs/fail-1.jsonl --dir . --json",
  ],
  run(args, io) {
   if (args.positionals.length > 1) {
    throw new CliError(2, {
     code: "TOO_MANY_ARGUMENTS",
     message: `Unexpected positional argument "${args.positionals[1]}"`,
     hint: "Pass at most one JSONL trace path or use --event.",
    });
   }

   const traceOpt = args.getString("trace");
   const posArg = args.positionals[0];
   if (traceOpt && posArg) {
    throw new CliError(2, {
     code: "CONFLICTING_ARGUMENTS",
     message: "Cannot pass both --trace and a positional trace file",
    });
   }
   const traceFile = traceOpt ?? posArg;

   const eventArg = args.getString("event") as ReflexEvent | undefined;
   if (traceFile && eventArg) {
    throw new CliError(2, {
     code: "CONFLICTING_FLAGS",
     message: "Cannot combine --trace with --event",
    });
   }

   const rawArgsJson = args.getString("args");
   let parsedArgs: Record<string, unknown> | undefined;
   if (rawArgsJson !== undefined) {
    try {
     const v: unknown = JSON.parse(rawArgsJson);
     const obj = plainObject(v);
     if (!obj) throw new Error("expected a JSON object");
     parsedArgs = obj;
    } catch (err) {
     throw new CliError(2, {
      code: "INVALID_FLAG_VALUE",
      message: `Invalid --args JSON: ${err instanceof Error ? err.message : String(err)}`,
      hint: 'Pass a JSON object, e.g. --args \'{"state":"closed"}\'.',
     });
    }
   }

   const toolOpt = args.getString("tool");
   const cmdOpt = args.getString("command");
   const pathOpts = args.getStrings("path");
   const textOpt = args.getString("text");
   const contentOpt = args.getString("content");
   const isError = args.getBoolean("error");
   const isSub = args.getBoolean("sub");

   let event: ReflexEvent | undefined = eventArg;
   if (!traceFile && !event) {
    if (toolOpt || cmdOpt || pathOpts.length > 0 || parsedArgs) event = "tool";
    else if (isError) event = "result";
    else {
     throw new CliError(2, {
      code: "MISSING_REQUIRED_FLAG",
      message: "Missing --event <prompt|tool|result|stop> or --trace <file.jsonl>",
      hint: 'Example: reflex trace --event tool --tool bash --command "git status"',
     });
    }
   }

   const dirArg = args.getString("dir");
   const targetDir = resolve(io.cwd, dirArg ?? io.cwd);
   if (dirArg !== undefined && (!existsSync(targetDir) || !statSync(targetDir).isDirectory())) {
    throw new CliError(1, {
     code: "NOT_FOUND",
     file: targetDir,
     message: `Project directory not found: ${targetDir}`,
    });
   }

   const envOverride: NodeJS.ProcessEnv = { ...io.env };
   if (args.getString("home")) {
    envOverride.REFLEX_HOME = resolve(io.cwd, args.getString("home")!);
   }

   const ctx = loadProjectContext(targetDir, envOverride);
   const whenFiltered = scanWhenFilteredHome(ctx.home, ctx.project, ctx.loaded);
   const host = args.getString("host") ?? "auto";
   const session = args.getString("session");
   const kind = args.getString("kind") ?? io.env.REFLEX_KIND;
   const model = args.getString("model") ?? io.env.REFLEX_MODEL;
   const envName = args.getString("env") ?? io.env.REFLEX_ENV;
   const profile = activeProfileFor(ctx.loaded.profiles, kind);
   const learnedDir = learnedDirOf(ctx.home, ctx.project.key, ctx.project.root, ctx.config.learnedInRepo);
   const sessionState = readSessionState(ctx.home, host, session, envPaused(io.env.REFLEX_PAUSED));

   if (traceFile) {
    const absTrace = resolve(io.cwd, traceFile);
    if (!existsSync(absTrace) || statSync(absTrace).isDirectory()) {
     throw new CliError(1, {
      code: "NOT_FOUND",
      file: absTrace,
      message: `Trace file not found: ${absTrace}`,
     });
    }
    const replay = replayJsonlTrace({
     tracePath: absTrace,
     loaded: ctx.loaded,
     whenFilteredReflexes: whenFiltered.reflexes,
     project: ctx.project,
     home: ctx.home,
     osHome: ctx.osHome,
     config: ctx.config,
     learnedDir,
     session,
     host,
     paused: sessionState.paused,
     sub: isSub,
     kind,
     model,
     envName,
     profile,
    });
    if (args.json) {
     emitJson(io, {
      mode: "replay",
      traceFile: absTrace,
      project: ctx.project,
      ...replay,
     });
     return 0;
    }
    const lines = [
     `reflex trace: replay ${absTrace} (${replay.summary.events} event(s))`,
     `  Summary: ${replay.summary.fired} fired, ${replay.summary.skipped} skipped, ${replay.summary.flowBlocks} flow block(s)`,
     ...replay.steps.flatMap((s) => [
      `  #${s.index} [${s.event}] ${s.signal.fields.command ?? s.signal.fields.path ?? s.signal.fields.tool ?? ""}`.trimEnd(),
      ...s.fired.map((d) => `    [FIRED:${d.do}] ${d.scope}/${d.id}`),
      ...s.skipped.map((d) => `    [SKIP:${d.reason}] ${d.scope}/${d.id} — ${d.detail ?? d.reason}`),
      ...(s.flowBlock ? [`    [FLOW-BLOCK] ${s.flowBlock}`] : []),
     ]),
     ...replay.flows.map((f) => `  [FLOW-SKIP:${f.reason}] ${f.key} — ${f.detail}`),
     ...replay.errors.map((e) => `  [DIAG] ${e.path}: ${e.message}`),
    ];
    io.stdout(`${lines.join("\n")}\n`);
    return 0;
   }

   // Build Signal for single-event trace
   const rawTool = toolOpt;
   const normTool = rawTool ? normalizeTool(host, rawTool) : undefined;
   const effectiveHost = host === "auto" ? "claude-code" : host;
   const extracted = parsedArgs && rawTool
    ? extractToolFields(
     effectiveHost,
     rawTool,
     parsedArgs,
     getHostDescriptor(effectiveHost)?.toolInputOptions ?? (effectiveHost === "codex" ? CODEX_TOOL_INPUT_OPTIONS : undefined),
    )
    : undefined;
   const command = cmdOpt ?? extracted?.command;
   const argPaths = Array.isArray(parsedArgs?.paths)
    ? parsedArgs.paths.filter((x): x is string => typeof x === "string")
    : [];
   const allPaths = pathOpts.length > 0 ? dedupePaths(pathOpts) : extracted?.path !== undefined ? [extracted.path] : [];
   const targets = dedupePaths(allPaths, argPaths);
   const path = allPaths[0] ?? targets[0];
   const content = contentOpt ?? extracted?.content;

   const fields: Record<string, string | undefined> = {
    ...(normTool ? { tool: normTool } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(textOpt !== undefined ? { text: textOpt } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(isError ? { error: "1" } : {}),
    ...(isSub ? { sub: "1" } : {}),
   };

   if (event === "tool" && normTool) {
    const outside = computeOutsideField(profile, ctx.project.root, ctx.osHome, normTool, targets, command);
    if (outside !== undefined) fields.outside = outside;
   }

   const signalPaths = targets.length > 1 ? targets : undefined;
   const signal: Signal = {
    event: event!,
    fields,
    ...(signalPaths ? { paths: signalPaths } : {}),
    ...(parsedArgs ? { args: parsedArgs } : {}),
   };

   // Simulate active flow state
   const activeFlowsMeta = filterFlowsByProfile(ctx.loaded.flows, ctx.home, profile);
   const flowTraceEntries: TraceFlowEntry[] = [];
   const rt = createFlowRuntime({
    log: () => {},
    persist: () => {},
    notify: () => {},
    config: () => ctx.config,
    toolCalls: () => sessionState.toolCalls,
    paused: () => sessionState.paused,
    isSub: () => isSub,
    runtimeContext: () => ({ kind, model, env: envName }),
   });
   rt.sync(activeFlowsMeta);
   if (sessionState.entries.length > 0) {
    rt.restore(sessionState.entries);
   }
   const beforeMap = new Map<string, string>();
   for (const f of rt.activeFlows()) beforeMap.set(f.key, f.step);

   const flowExtra = flowExtraFromSignal(signal);
   let flowBlock: string | undefined;
   if (event === "prompt") {
    rt.start("prompt", fields);
   } else if (event === "tool") {
    rt.start("tool", fields, flowExtra);
    flowBlock = rt.guardTool(fields, "trace-call", flowExtra);
   } else if (event === "result") {
    rt.start("result", fields);
   } else if (event === "stop") {
    flowBlock = rt.stop();
   }

   const afterRefs = rt.activeFlows();
   const afterMap = new Map<string, string>();
   for (const f of afterRefs) afterMap.set(f.key, f.step);

   for (const uf of ctx.loaded.untrustedFlows) {
    flowTraceEntries.push({
     key: `${uf.scope}/${uf.id}`,
     id: uf.id,
     scope: uf.scope,
     path: uf.path,
     state: uf.state,
     status: "skipped",
     reason: "untrusted",
    });
   }
   const allFlows = [...ctx.loaded.flows, ...whenFiltered.flows].sort(
    (a, b) => SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
   );
   const allowedFlows = new Set(filterFlowsByProfile(allFlows, ctx.home, profile));
   const whenGatedFlows = new Set(whenFiltered.flows);
   for (const f of allFlows) {
    const key = `${f.scope}/${f.id}`;
    if (!allowedFlows.has(f)) {
     flowTraceEntries.push({
      key,
      id: f.id,
      scope: f.scope,
      path: f.path,
      state: f.state,
      status: "skipped",
      reason: "profile",
      detail: `excluded by kind:${kind ?? "?"} profile`,
     });
     continue;
    }
    const whenFail = checkWhenClauses(f.when, { project: ctx.project, signal, activeFlows: afterRefs, kind, model, env: envName });
    if (whenFail) {
     flowTraceEntries.push({
      key,
      id: f.id,
      scope: f.scope,
      path: f.path,
      state: f.state,
      status: "skipped",
      reason: "when",
      detail: whenFail,
     });
     continue;
    }
    if (whenGatedFlows.has(f)) {
     flowTraceEntries.push({
      key,
      id: f.id,
      scope: f.scope,
      path: f.path,
      state: f.state,
      status: "skipped",
      reason: "when",
      detail: "when: load-time condition not met",
     });
     continue;
    }
    if (f.state === "shadow") {
     flowTraceEntries.push({
      key,
      id: f.id,
      scope: f.scope,
      path: f.path,
      state: f.state,
      status: "skipped",
      reason: "shadow",
     });
     continue;
    }
    const before = beforeMap.get(key);
    const after = afterMap.get(key);
    const status = flowBlock && after ? "blocked" : !before && after ? "started" : after ? "active" : before && !after ? "completed" : "idle";
    flowTraceEntries.push({
     key,
     id: f.id,
     scope: f.scope,
     path: f.path,
     state: f.state,
     status,
     ...(before ? { stepBefore: before } : {}),
     ...(after ? { stepAfter: after } : {}),
     ...(flowBlock && after ? { blockMessage: flowBlock } : {}),
    });
   }

   const { verdict, decisions } = traceSingleSignal({
    signal,
    loaded: ctx.loaded,
    whenFilteredReflexes: whenFiltered.reflexes,
    project: ctx.project,
    home: ctx.home,
    config: ctx.config,
    learnedDir,
    session,
    spentSession: sessionState.spent,
    paused: sessionState.paused,
    activeFlows: afterRefs,
    kind,
    model,
    envName,
    profile,
   });

   if (args.json) {
    emitJson(io, {
     mode: "single",
     event,
     project: ctx.project,
     signal: {
      event: signal.event,
      fields: signal.fields,
      ...(signal.paths ? { paths: signal.paths } : {}),
      ...(signal.args ? { args: signal.args } : {}),
     },
     verdict: {
      action: verdict.block ? "block" : verdict.ask ? "ask" : verdict.inject.length > 0 ? "inject" : "allow",
      ...(verdict.block ? { block: `${verdict.block.reflex.scope}/${verdict.block.reflex.id}` } : {}),
      ...(verdict.ask ? { ask: `${verdict.ask.reflex.scope}/${verdict.ask.reflex.id}` } : {}),
      inject: verdict.inject.map((i) => `${i.reflex.scope}/${i.reflex.id}`),
      ...(flowBlock ? { flowBlock } : {}),
     },
     rules: decisions,
     flows: flowTraceEntries,
     errors: ctx.loaded.errors,
    });
    return 0;
   }

   io.stdout(
    formatTraceReport({
     event: event!,
     signal,
     verdict,
     decisions,
     flows: flowTraceEntries,
     errors: ctx.loaded.errors,
    }),
   );
   return 0;
  },
 });
}
