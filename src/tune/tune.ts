// Flow tuner: offline improvement loop over a decompiled skill IR or recorded OMP sessions (zero src/omp imports).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { lower, splitCommand, STATE_CHANGING, stepKeys, type IR } from "../compile/compile.ts";
import { slug } from "../compile/ir-types.ts";
import { evaluate, matcherHits, parseReflex } from "../core/index.ts";
import { DEFAULT_CONFIG, type ActiveFlowRef, type FlowStep, type ReflexScope } from "../types.ts";
import { loadPackArtifacts, newReplayRefusal, replayPack, replayResults, type PackArtifact, type Replay, type RunRow } from "./replay.ts";
import { readOmpResultOrder, replaySessionPack } from "./replay-omp.ts";
import { dispatchText, toolTargets } from "./targets.ts";

const parseLines = (s: string): Record<string, any>[] => s.replace(/^\uFEFF/, "").split("\n").flatMap((l) => { try { return l.trim() ? [JSON.parse(l)] : []; } catch { return []; } });
const ALIAS: Record<string, string> = { Bash: "bash", Read: "read", Write: "write", Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Grep: "grep", Glob: "find" };

export interface CallSample { [k: string]: string | undefined; tool: string; command?: string; path?: string; content?: string }
interface ScoredRun {
 run: RunRow;
 replay: Replay;
 calls?: CallSample[];
 replayWith?: (artifacts: readonly PackArtifact[]) => Replay;
}
export interface Set_ { pass: ScoredRun[]; fail: ScoredRun[]; commands: string[] }

function ccCallsFromEvents(events: Record<string, any>[]): CallSample[] {
 const out: CallSample[] = [];
 for (const e of events) {
  if (e?.type !== "assistant") continue;
  for (const c of e.message?.content ?? []) {
   if (c?.type !== "tool_use" || typeof c.name !== "string") continue;
   const tool = ALIAS[c.name] ?? c.name;
   const command = typeof c.input?.command === "string" ? c.input.command : undefined;
   const path = typeof c.input?.file_path === "string" ? c.input.file_path : typeof c.input?.path === "string" ? c.input.path : typeof c.input?.notebook_path === "string" ? c.input.notebook_path : undefined;
   const content = typeof c.input?.content === "string" ? c.input.content : (c.name === "Task" || c.name === "Agent") && typeof c.input?.prompt === "string" ? c.input.prompt : undefined;
   out.push({ tool, command, path, content });
  }
 }
 return out;
}

export function evaluatePack(ir: IR, name: string, prompt: string, dirs: string[], pick: (r: RunRow) => boolean, failPick: (r: RunRow) => boolean): Set_ {
 const { files } = lower(ir, name, "0".repeat(64), "active", { profile: ir.profile, emitThinPointer: true });
 const artifacts: PackArtifact[] = Object.entries(files).map(([path, content]) => ({ path, content }));
 const pass: Set_["pass"] = [], fail: Set_["fail"] = [];
 const commands: string[] = [];
 for (const d of dirs) {
  for (const r of replayResults(artifacts, prompt, d, (r) => r.pass ? pick(r) : failPick(r))) {
   const events = parseLines(readFileSync(join(d, "runs", `${r.run.id}.jsonl`), "utf8"));
   const calls = ccCallsFromEvents(events);
   const entry: ScoredRun = {
    ...r, calls, replayWith: (pack) => replayPack(pack, r.run.prompt ?? prompt, events),
   };
   if (r.run.pass) {
    for (const c of calls) if (c.command) commands.push(c.command);
    runsCallsCache.set(r.run.id, calls);
    pass.push(entry);
   } else fail.push(entry);
  }
 }
 return { pass, fail, commands };
}

export const scoreSet = (s: Set_) => ({
 passing: s.pass.length,
 falseBlocked: s.pass.filter((r) => r.replay.divergences.length > 0).length,
 reachedDone: s.pass.filter((r) => r.replay.done).length,
 failing: s.fail.length,
 caught: s.fail.filter((r) => r.replay.divergences.length > 0).length,
});

function withRuleScope(artifacts: readonly PackArtifact[], path: string, when: string): PackArtifact[] {
 return artifacts.map((artifact) => artifact.path !== path ? artifact : {
  path,
  content: artifact.content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/^---\n([\s\S]*?)\n---(?=\n|$)/, (_header, body: string) => {
   const next = /^when\s*:/m.test(body) ? body.replace(/^when\s*:.*$/m, (line) => `${line}, ${when}`) : `${body}\nwhen: ${when}`;
   return `---\n${next}\n---`;
  }),
 });
}

function isShellStep(x: { tool?: string; path?: string }): boolean {
 if (x.path) return false;
 if (!x.tool) return true;
 try {
  return new RegExp(`^(?:${x.tool})$`, "i").test("bash");
 } catch {
  return false;
 }
}

function cmdBaseRegex(cmdBase: string): RegExp {
 const t = cmdBase.trim();
 const startBnd = /^\w/.test(t) ? "\\b" : "(?:^|(?<=[\\s;&|(]))";
 const endBnd = /\w$/.test(t) ? "\\b" : "(?=$|[\\s;&|)])";
 const body = t.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
 return new RegExp(`(?:^\\s*|[\\n;&|(]\\s*)${startBnd}${body}${endBnd}`, "i");
}

function ownStepRan(s: IR["steps"][number], calls: readonly CallSample[]): boolean {
 const toolPat = s.tool ?? (s.path ? "edit|write|ast_edit" : undefined);
 const toolRe = toolPat ? new RegExp(`^(?:${toolPat})$`, "i") : undefined;
 const pathRe = s.path ? new RegExp(s.path, "i") : undefined;
 if (s.command.trim() !== "") {
  const cmdBase = splitCommand(s.command).base;
  if (!cmdBase) return false;
  const cmdRe = cmdBaseRegex(cmdBase);
  return calls.some((c) => (!toolRe || toolRe.test(c.tool)) && c.command !== undefined && cmdRe.test(c.command));
 }
 if (!toolRe && !pathRe) return false;
 return calls.some((c) => (!toolRe || toolRe.test(c.tool)) && (!pathRe || (c.path !== undefined && pathRe.test(c.path))));
}

export function tuneOnce(ir: IR, name: string, train: Set_, options?: { pruneNoOps?: boolean }): { ir: IR; ops: string[] } {
 const next: IR = structuredClone(ir);
 const ops: string[] = [];
 const keys = stepKeys(next);
 const scope: ReflexScope = next.profile?.scope ?? "pack";
 const primaryFlowId = slug(name);

 const { files } = lower(next, name, "0".repeat(64), "active", { profile: next.profile });
 const artifacts: PackArtifact[] = Object.entries(files).map(([path, content]) => ({ path, content }));
 const loaded = loadPackArtifacts(artifacts, scope);
 const primaryFlow = loaded.flows.find((f) => f.id === primaryFlowId)
  ?? loaded.flows.find((f) => !f.start || f.start.event !== "parent")
  ?? loaded.flows[0];
 const runPrepStep = primaryFlow?.steps.find((st) => Boolean(st.run));
 const childFlow = runPrepStep?.run
  ? loaded.flows.find((f) => `${f.scope}/${f.id}` === runPrepStep.run)
  : undefined;

 const foldedIndices: number[] = [];
 next.steps.forEach((s, i) => {
  if (((s.mayFail && !s.redGreen) || s.enforce === false) && i !== next.steps.length - 1) return;
  foldedIndices.push(i);
 });
 interface LoweredStepRef { flowKey: string; stepName: string; irIdx: number; flowStep?: FlowStep }
 const loweredSteps: LoweredStepRef[] = [];
 if (childFlow && primaryFlow) {
  const splitAt = Math.max(1, Math.floor(foldedIndices.length / 2));
  const childIrIndices = foldedIndices.slice(0, splitAt);
  const rootIrIndices = foldedIndices.slice(splitAt);
  const childKey = `${childFlow.scope}/${childFlow.id}`;
  const rootKey = `${primaryFlow.scope}/${primaryFlow.id}`;
  childIrIndices.forEach((irIdx, pos) => {
   const stepName = `s${pos + 1}-${slug(next.steps[irIdx]!.name)}`.slice(0, 40);
   const flowStep = childFlow.steps.find((st) => st.name === stepName);
   if (flowStep) loweredSteps.push({ flowKey: childKey, stepName, irIdx, flowStep });
  });
  rootIrIndices.forEach((irIdx, pos) => {
   const stepName = `s${pos + 1}-${slug(next.steps[irIdx]!.name)}`.slice(0, 40);
   const flowStep = primaryFlow.steps.find((st) => st.name === stepName);
   if (flowStep) loweredSteps.push({ flowKey: rootKey, stepName, irIdx, flowStep });
  });
 } else if (primaryFlow) {
  const rootKey = `${primaryFlow.scope}/${primaryFlow.id}`;
  foldedIndices.forEach((irIdx, pos) => {
   const stepName = `s${pos + 1}-${slug(next.steps[irIdx]!.name)}`.slice(0, 40);
   const flowStep = primaryFlow.steps.find((st) => st.name === stepName);
   if (flowStep) loweredSteps.push({ flowKey: rootKey, stepName, irIdx, flowStep });
  });
 }

 const scopeCandidates: { key: string; step?: string }[] = [];
 const firstRef = loweredSteps[0];
 if (firstRef) scopeCandidates.push({ key: firstRef.flowKey, step: firstRef.stepName });
 if (childFlow && primaryFlow && runPrepStep) {
  scopeCandidates.push({ key: `${primaryFlow.scope}/${primaryFlow.id}`, step: runPrepStep.name });
 }
 if (primaryFlow) {
  scopeCandidates.push({ key: `${primaryFlow.scope}/${primaryFlow.id}` });
 }

 const findBestScope = (
  rule: { id: string; scope: ReflexScope; path: string; once?: string },
  passHits: readonly { activeFlows?: { key: string; step: string }[] }[],
 ): string | undefined => {
  const ruleKey = `${rule.scope}/${rule.id}`;
  const caughtFailRuns = train.fail.filter((r) => (r.replay.ruleDivergences ?? []).some((d) => d.rule === ruleKey));
  for (const cand of scopeCandidates) {
   const targetFlow = loaded.flows.find((f) => `${f.scope}/${f.id}` === cand.key);
   if (!targetFlow) continue;
   if (cand.step !== undefined && !targetFlow.steps.some((st) => st.name === cand.step)) continue;
   const hitsAtCand = passHits.some((d) =>
    d.activeFlows?.some((af) => af.key === cand.key && (cand.step === undefined || af.step === cand.step)),
   );
   if (hitsAtCand) continue;
   const preservesCatches = caughtFailRuns.every((r) =>
    (r.replay.ruleDivergences ?? []).some(
     (d) =>
      d.rule === ruleKey &&
      d.activeFlows?.some((af) => af.key === cand.key && (cand.step === undefined || af.step === cand.step)),
    ),
   );
   if (!preservesCatches) continue;
   const when = cand.step !== undefined ? `flow:${cand.key}#${cand.step}` : `flow:${cand.key}`;
   const relevant = [...train.pass, ...caughtFailRuns];
   if (rule.once === "session" && relevant.some((r) => !r.replayWith)) continue;
   const candidate = withRuleScope(artifacts, rule.path, when);
   if (train.pass.some((r) => {
    const replay = r.replayWith?.(candidate);
    return replay !== undefined && (replay.ruleDivergences.some((d) => d.rule === ruleKey) || Boolean(newReplayRefusal(r.replay.divergences, replay.divergences)));
   })) continue;
   if (caughtFailRuns.every((r) => r.replayWith?.(candidate).ruleDivergences.some((d) => d.rule === ruleKey) !== false)) return when;
  }
  return undefined;
 };

 // 1. Block / ask rules that refuse calls in passing runs
 next.blocks.forEach((b, i) => {
  if (b.enabled === false) return;
  const entry = Object.entries(files).find(([f]) => f.startsWith(`block-${String(i + 1).padStart(2, "0")}-`));
  if (!entry) return;
  const ruleParsed = parseReflex(entry[1], entry[0], scope);
  if ("message" in ruleParsed) return;
  const ruleKey = `${ruleParsed.scope}/${ruleParsed.id}`;
  const passHits = train.pass.flatMap((r) => (r.replay.ruleDivergences ?? []).filter((d) => d.rule === ruleKey));

  if (passHits.length === 0 && train.pass.some((r) => r.replay.ruleDivergences === undefined) && train.commands.length > 0) {
   const simActive: ActiveFlowRef[] = firstRef ? [{ key: firstRef.flowKey, step: firstRef.stepName }] : [];
   const legacyHits = train.commands.filter((cmd) => {
    const v = evaluate([ruleParsed], { event: "tool", fields: { tool: "bash", command: cmd } }, DEFAULT_CONFIG, { activeFlows: simActive });
    return Boolean(v.block || v.ask);
   });
   if (legacyHits.length > 0) {
    b.enabled = false;
    ops.push(`disable block "${b.command || b.path || b.tool || "guard"}": matched ${legacyHits.length} command(s) in passing runs, e.g. ${JSON.stringify(legacyHits[0]!.split("\n")[0]!.slice(0, 80))}`);
   }
   return;
  }

  if (passHits.length === 0) return;

  if (!b.when) {
   const scopeWhen = findBestScope(ruleParsed, passHits);
   if (scopeWhen) {
    b.when = scopeWhen;
    ops.push(`scope block "${b.command || b.path || b.tool || "guard"}" to ${scopeWhen}: eliminated ${passHits.length} false block(s)`);
    return;
   }
  }
  if (train.fail.some((r) => r.replayWith && r.replay.ruleDivergences?.some((d) => d.rule === ruleKey))) return;

  b.enabled = false;
  const sample = passHits[0]?.command ? `, e.g. ${JSON.stringify(passHits[0].command.split("\n")[0]!.slice(0, 80))}` : "";
  ops.push(`disable block "${b.command || b.path || b.tool || "guard"}": matched ${passHits.length} call(s) in passing runs${sample}`);
 });

 if (Array.isArray(next.directiveRules) && next.directiveRules.length > 0) {
  const removeIdx: number[] = [];
  next.directiveRules.forEach((dr, i) => {
   if (dr.do === "inject") return;
   const entry = Object.entries(files).find(([f]) => f.startsWith(`rule-${String(i + 1).padStart(2, "0")}-`));
   if (!entry) return;
   const ruleParsed = parseReflex(entry[1], entry[0], scope);
   if ("message" in ruleParsed) return;
   const ruleKey = `${ruleParsed.scope}/${ruleParsed.id}`;
   const passHits = train.pass.flatMap((r) => (r.replay.ruleDivergences ?? []).filter((d) => d.rule === ruleKey));
   if (passHits.length === 0) return;

   if (!dr.when) {
    const scopeWhen = findBestScope(ruleParsed, passHits);
    if (scopeWhen) {
     dr.when = scopeWhen;
     ops.push(`scope rule "${ruleParsed.id}" to ${scopeWhen}: eliminated ${passHits.length} false block(s)`);
     return;
    }
   }
   if (train.fail.some((r) => r.replayWith && r.replay.ruleDivergences?.some((d) => d.rule === ruleKey))) return;
   removeIdx.push(i);
   ops.push(`disable rule "${ruleParsed.id}": matched ${passHits.length} call(s) in passing runs`);
  });
  for (const idx of removeIdx.reverse()) next.directiveRules.splice(idx, 1);
 }

 const resolveStepIdx = (stepName: string, seenRuns?: readonly { replay: Replay }[]): number | undefined => {
  const matches = loweredSteps.filter((ls) => ls.stepName === stepName);
  if (matches.length === 1) return matches[0]!.irIdx;
  if (matches.length > 1 && seenRuns) {
   for (const m of matches) {
    if (seenRuns.some((r) => r.replay.activeFlowsSeen.some((af) => af.key === m.flowKey && af.step === stepName))) {
     return m.irIdx;
    }
   }
  }
  return matches[0]?.irIdx ?? keys.get(stepName);
 };

 // 2. Stalls: passing runs that end before done
 const need = Math.max(2, Math.ceil(train.pass.length * 0.2));
 const stalls = new Map<string, Set_["pass"]>();
 for (const r of train.pass) if (!r.replay.done && r.replay.finalStep) stalls.set(r.replay.finalStep, [...(stalls.get(r.replay.finalStep) ?? []), r]);
 for (const [key, rs] of stalls) {
  const idx = resolveStepIdx(key, rs);
  if (idx === undefined || rs.length < need) continue;
  const s = next.steps[idx]!;
  let ran = 0;
  if (rs.some((r) => (r.calls ?? runsCallsCache.get(r.run.id) ?? []).length > 0)) {
   ran = rs.filter((r) => ownStepRan(s, r.calls ?? runsCallsCache.get(r.run.id) ?? [])).length;
  } else if (s.command.trim() !== "") {
   const cmdBase = splitCommand(s.command).base;
   if (cmdBase) {
    const base = cmdBaseRegex(cmdBase);
    ran = rs.filter((r) => ranIn(r, base)).length;
   }
  }
  const label = s.command.trim() ? splitCommand(s.command).base : (s.tool ?? s.name);
  if (ran >= rs.length * 0.5 && (s.success || s.requires || s.fail)) {
   ops.push(`relax step "${s.name}": ${rs.length} passing runs stall there though ${ran} ran \`${label}\`; drop ${s.success ? `success marker "${s.success}"` : s.requires ? `requirement "${s.requires}"` : `fail marker "${s.fail}"`}`);
   if (s.success) delete s.success;
   else if (s.requires) delete s.requires;
   else delete s.fail;
  } else if (ran < rs.length * 0.5 && idx < next.steps.length - 1) {
   s.enforce = false;
   ops.push(`demote step "${s.name}" to guidance: ${rs.length} passing runs stall there and only ${ran} ran \`${label}\` (they reach the outcome another way)`);
  }
 }

 // 3. Out-of-turn commands in passing runs
 const owner = (command: string): number | undefined => {
  let best: number | undefined;
  let bestLen = -1;
  next.steps.forEach((x, i) => {
   const cmdTrim = x.command.trim();
   if (cmdTrim !== "") {
    const base = splitCommand(cmdTrim).base;
    if (base) {
     const re = cmdBaseRegex(base);
     if (re.test(command) && base.length > bestLen) { best = i; bestLen = base.length; }
    }
   } else {
    const parsedStep = loweredSteps.find((ls) => ls.irIdx === i)?.flowStep;
    const [toolPart, ...rest] = command.split(" ");
    const sample = { tool: toolPart, path: rest.join(" ") || undefined, command };
    if (parsedStep?.act && matcherHits(parsedStep.act, sample, "command") && best === undefined) {
     best = i;
     bestLen = 0;
    }
   }
  });
  return best;
 };
 const oot = new Map<string, number>();
 for (const r of train.pass) {
  const seen = new Set<string>();
  for (const d of r.replay.divergences) {
   if (d.kind !== "act" || !d.step || !d.command) continue;
   const oi = owner(d.command);
   if (oi === undefined) continue;
   const key = `${d.step}\u0000${oi}`;
   if (seen.has(key)) continue;
   seen.add(key);
   oot.set(key, (oot.get(key) ?? 0) + 1);
  }
 }
 for (const [k, n] of oot) {
  if (n < 2) continue;
  const [at, ois] = k.split("\u0000") as [string, string];
  const ai = resolveStepIdx(at), oi = Number(ois);
  if (ai === undefined) continue;
  const o = next.steps[oi]!;
  if (!o.command.trim()) continue;
  const ob = splitCommand(o.command).base;
  if (!ob) continue;
  if (oi > ai && !o.idempotent && STATE_CHANGING.test(ob)) continue;
  const s = next.steps[ai]!;
  if (!s.command.trim() || !isShellStep(s)) continue;
  if ((s.admit ?? []).includes(ob)) continue;
  s.admit = [...(s.admit ?? []), ob];
  ops.push(`admit \`${ob}\` at step "${s.name}": refused out of turn in ${n} passing runs`);
 }

 // 4. Optional no-op pruning
 if (options?.pruneNoOps) {
  const before = next.blocks.length;
  next.blocks = next.blocks.filter((b) => b.enabled !== false);
  const pruned = before - next.blocks.length;
  if (pruned > 0) ops.push(`prune ${pruned} disabled block rule(s)`);
 }

 return { ir: next, ops };
}

const runsCache = new Map<string, string>();
const runsCallsCache = new Map<string, CallSample[]>();
function ranIn(r: { run: RunRow }, re: RegExp): boolean {
 const txt = runsCache.get(r.run.id) ?? "";
 return re.test(txt);
}
export function cacheCommands(dirs: string[]): void {
 for (const d of dirs) for (const row of parseLines(readFileSync(join(d, "results.jsonl"), "utf8"))) {
  const cmds: string[] = [];
  let calls: CallSample[] = [];
  try {
   const events = parseLines(readFileSync(join(d, "runs", `${row.id}.jsonl`), "utf8"));
   calls = ccCallsFromEvents(events);
   for (const c of calls) if (c.command) cmds.push(c.command);
  } catch {}
  runsCache.set(row.id, cmds.join("\n"));
  runsCallsCache.set(row.id, calls);
 }
}

// ---- OMP mode: proposals read from recorded OMP sessions against one flow or pack ----

export interface OmpSession { id: string; rows: unknown[]; pass?: boolean; resultOrder?: Map<string, number> }
export interface OmpProposal {
 kind: "admit" | "relax" | "demote" | "disable-block" | "scope-when-flow";
 step: string;
 runs: number;
 text: string;
 rule?: string;
 flow?: string;
}

const msgOf = (row: unknown): { role: string; content: unknown } | undefined => {
 if (typeof row !== "object" || row === null || (row as Record<string, unknown>).type !== "message") return undefined;
 const m = (row as Record<string, unknown>).message;
 return typeof m === "object" && m !== null ? (m as { role: string; content: unknown }) : undefined;
};

function callsOf(rows: unknown[]): CallSample[] {
 const out: CallSample[] = [];
 for (const row of rows) {
  const m = msgOf(row);
  if (!m || m.role !== "assistant" || !Array.isArray(m.content)) continue;
  for (const c of m.content) {
   const a = typeof c === "object" && c !== null ? (c as Record<string, unknown>) : undefined;
   if (a?.type !== "toolCall" || typeof a.name !== "string") continue;
   const args = typeof a.arguments === "object" && a.arguments !== null ? (a.arguments as Record<string, unknown>) : undefined;
   const command = typeof args?.command === "string" ? args.command : undefined;
   const path = toolTargets(args)[0];
   const content = typeof args?.content === "string" ? args.content : a.name === "task" ? dispatchText(args) : undefined;
   out.push({ tool: a.name, command, path, content });
  }
 }
 return out;
}

function lastAssistantText(rows: unknown[]): string | undefined {
 let last: string | undefined;
 for (const row of rows) {
  const m = msgOf(row);
  if (!m || m.role !== "assistant") continue;
  last = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((x) => (typeof x === "object" && x !== null ? String((x as Record<string, unknown>).text ?? "") : "")).join("\n") : "";
 }
 return last;
}

export function tuneOmp(
 packOrFlow: string | readonly PackArtifact[],
 sessions: OmpSession[],
 options?: { scope?: ReflexScope },
): { runs: { id: string; pass: boolean; done: boolean; finalStep?: string; finalFlow?: string; diagnostics?: string[]; divergences: string[] }[]; proposals: OmpProposal[] } {
 const artifacts: readonly PackArtifact[] = typeof packOrFlow === "string"
  ? [{ path: "replay.md", content: packOrFlow }]
  : packOrFlow;
 const scope = options?.scope ?? "pack";
 const loaded = loadPackArtifacts(artifacts, scope);
 if (loaded.errors.length > 0) throw new Error(`flow: ${loaded.errors.join("\n")}`);
 const flowsByKey = new Map(loaded.flows.map((f) => [`${f.scope}/${f.id}`, f]));
 const runs = sessions.map((s) => {
  const out = replaySessionPack(artifacts, s.rows, s.resultOrder, { scope });
  const say = lastAssistantText(s.rows);
  const heuristicPass = loaded.flows.length > 0 && out.done && (say === undefined || !/error/i.test(say));
  return {
   id: s.id,
   done: out.done,
   finalStep: out.finalStep,
   finalFlow: out.finalFlow,
   diagnostics: out.diagnostics,
   divergences: out.divergences,
   ruleDivergences: out.ruleDivergences,
   flowDivergences: out.flowDivergences,
   session: s,
   pass: s.pass ?? heuristicPass,
   calls: callsOf(s.rows),
  };
 });
 const proposals: OmpProposal[] = [];
 const pass = runs.filter((r) => r.pass);

 // Rule false-blocks in passing sessions
 const ruleHits = new Map<string, { runs: Set<string>; hits: typeof pass[number]["ruleDivergences"] }>();
 for (const r of pass) {
  for (const d of r.ruleDivergences) {
   if (!d.rule) continue;
   const rec = ruleHits.get(d.rule) ?? { runs: new Set(), hits: [] };
   rec.runs.add(r.id);
   rec.hits.push(d);
   ruleHits.set(d.rule, rec);
  }
 }
 const firstFlow = loaded.flows.find((f) => !f.start || f.start.event !== "parent") ?? loaded.flows[0];
 const firstStep = firstFlow?.steps.find((st) => !st.terminal)?.name ?? firstFlow?.steps[0]?.name;
 for (const [ruleKey, rec] of ruleHits) {
  const reflex = loaded.reflexes.find((r) => `${r.scope}/${r.id}` === ruleKey);
  const hasFlowWhen = reflex?.when.some((w) => w.kind === "flow") ?? false;
  const targetFlowKey = firstFlow ? `${firstFlow.scope}/${firstFlow.id}` : undefined;
  const hitsAtFirst = targetFlowKey && firstStep
   ? rec.hits.some((h) => h.activeFlows?.some((af) => af.key === targetFlowKey && af.step === firstStep))
   : true;
  const caughtFailRuns = runs.filter((r) => !r.pass && r.ruleDivergences.some((d) => d.rule === ruleKey));
  const candidateScope = targetFlowKey && firstStep ? `flow:${targetFlowKey}#${firstStep}` : undefined;
  const candidate = reflex && candidateScope && !hasFlowWhen && !hitsAtFirst
   ? withRuleScope(artifacts, reflex.path, candidateScope)
   : undefined;
  const candidateReplay = (r: (typeof runs)[number]) => replaySessionPack(candidate!, r.session.rows, r.session.resultOrder, { scope });
  const stillRefuses = (r: (typeof runs)[number]) => candidateReplay(r).ruleDivergences.some((d) => d.rule === ruleKey);
  if (candidate && targetFlowKey && firstStep && !pass.some((r) => {
   const replay = candidateReplay(r);
   return replay.ruleDivergences.some((d) => d.rule === ruleKey) ||
    newReplayRefusal([...r.ruleDivergences, ...r.flowDivergences], [...replay.ruleDivergences, ...replay.flowDivergences]);
  }) && caughtFailRuns.every(stillRefuses)) {
   proposals.push({
    kind: "scope-when-flow",
    step: firstStep,
    rule: ruleKey,
    runs: rec.runs.size,
    text: `scope rule "${ruleKey}" to flow:${targetFlowKey}#${firstStep}: hit ${rec.runs.size} passing session(s) outside "${firstStep}"`,
   });
  } else if (caughtFailRuns.length === 0) {
   proposals.push({
    kind: "disable-block",
    step: rec.hits[0]?.step ?? "-",
    rule: ruleKey,
    runs: rec.runs.size,
    text: `disable rule "${ruleKey}": false-blocked ${rec.runs.size} passing session(s)`,
   });
  }
 }

 // Stalls: passing runs that end before done
 const need = Math.max(2, Math.ceil(pass.length * 0.2));
 const stalls = new Map<string, typeof runs>();
 for (const r of pass) {
  if (r.done || !r.finalStep || !r.finalFlow) continue;
  const key = `${r.finalFlow}#${r.finalStep}`;
  const group = stalls.get(key);
  if (group) group.push(r);
  else stalls.set(key, [r]);
 }
 for (const [key, rs] of stalls) {
  const [flow, name] = key.split("#") as [string, string];
  const definition = flowsByKey.get(flow);
  const s = definition?.steps.find((step) => step.name === name);
  if (!s || rs.length < need) continue;
  const act = s.act;
  const ran = act ? rs.filter((r) => r.calls.some((c) => matcherHits(act, c, "command"))).length : 0;
  const qualified = loaded.flows.length > 1 ? key : name;
  if (ran >= rs.length * 0.5 && (s.ok.length > 0 || s.sets.length > 0)) proposals.push({ kind: "relax", step: name, flow, runs: rs.length, text: `relax step "${qualified}": ${rs.length} passing runs stall there though ${ran} ran its act; drop or widen its ok:/sets: requirement` });
  else if (ran < rs.length * 0.5 && definition?.steps.at(-1) !== s) proposals.push({ kind: "demote", step: name, flow, runs: rs.length, text: `demote step "${qualified}" to guidance: ${rs.length} passing runs stall there and only ${ran} ran its act (they reach the outcome another way)` });
 }

 // Out-of-turn commands in passing runs
 const oot = new Map<string, { n: number; cmd: string }>();
 for (const r of pass) {
  const seen = new Set<string>();
  for (const d of r.flowDivergences) {
   if (d.kind !== "act" || !d.flow || !d.step || !d.other || !d.command) continue;
   const k = `${d.flow}\u0000${d.step}\u0000${d.other}`;
   if (seen.has(k)) continue;
   seen.add(k);
   oot.set(k, { n: (oot.get(k)?.n ?? 0) + 1, cmd: oot.get(k)?.cmd ?? d.command });
  }
 }
 for (const [k, { n, cmd }] of oot) {
  if (n < 2) continue;
  const [flow, at, owner] = k.split("\u0000") as [string, string, string];
  const steps = flowsByKey.get(flow)?.steps ?? [];
  const ai = steps.findIndex((s) => s.name === at), oi = steps.findIndex((s) => s.name === owner);
  if (ai < 0 || oi < 0 || (oi > ai && !steps[oi]!.read && STATE_CHANGING.test(cmd))) continue;
  proposals.push({ kind: "admit", step: at, flow, runs: n, text: `admit \`${cmd.split("\n")[0]!.slice(0, 80)}\` at step "${at}" (owner: step "${owner}"): refused out of turn in ${n} passing runs` });
 }

 return { runs: runs.map(({ calls: _calls, ruleDivergences: _rd, flowDivergences: _fd, session: _session, ...r }) => r), proposals };
}

function walkJsonl(dir: string): string[] {
 const out: string[] = [];
 for (const e of readdirSync(dir, { withFileTypes: true })) {
  if (e.isDirectory()) out.push(...walkJsonl(join(dir, e.name)));
  else if (e.isFile() && e.name.endsWith(".jsonl") && !/^log-.*\.jsonl$/.test(e.name)) out.push(join(dir, e.name));
 }
 return out.sort();
}

export function findOmpSessions(input: string): string[] {
 const p = input.startsWith("~/") ? join(homedir(), input.slice(2)) : input;
 if (existsSync(p)) return statSync(p).isFile() ? [p] : walkJsonl(p);
 const parts = p.split(/[\\/]/);
 const cut = parts.findIndex((x) => /[*?[]/.test(x));
 if (cut < 0) return [];
 const root = parts.slice(0, cut).join("/") || (p.startsWith("/") ? "/" : ".");
 const re = new RegExp(`^${parts.slice(cut).join("/").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, "(?:.*/)?")}$`);
 return walkJsonl(root).filter((f) => re.test(relative(root, f).replace(/\\/g, "/")));
}

function resolveSessionsRoot(input: string): string {
 const p = input.startsWith("~/") ? join(homedir(), input.slice(2)) : input;
 if (existsSync(p)) return statSync(p).isFile() ? dirname(p) : p;
 const parts = p.split(/[\\/]/);
 const cut = parts.findIndex((x) => /[*?[]/.test(x));
 if (cut < 0) return dirname(p);
 return parts.slice(0, cut).join("/") || (p.startsWith("/") ? "/" : ".");
}

export function loadOmpSessions(input: string, verdictsPath?: string): OmpSession[] {
 const baseDir = resolveSessionsRoot(input);
 const sessions = findOmpSessions(input).map((f) => ({
  id: relative(baseDir, f).replace(/\\/g, "/") || basename(f),
  rows: parseLines(readFileSync(f, "utf8")),
  resultOrder: readOmpResultOrder(f),
 }));
 if (!verdictsPath) return sessions;
 const v = JSON.parse(readFileSync(verdictsPath, "utf8")) as { pass?: string[]; fail?: string[] };
 const verdicts = new Map<string, boolean>();
 for (const [pass, ids] of [[true, v.pass], [false, v.fail]] as const) {
  for (const id of ids ?? []) {
   const name = id.replace(/\\/g, "/").replace(/\.jsonl$/, "");
   const matches = sessions.filter((s) => (name.includes("/") ? s.id : basename(s.id)).replace(/\.jsonl$/, "") === name);
   if (matches.length !== 1) throw new Error(`${matches.length > 1 ? "ambiguous" : "unknown"} session verdict "${id}"; use a root-relative session ID`);
   if (verdicts.has(matches[0]!.id) && verdicts.get(matches[0]!.id) !== pass) throw new Error(`conflicting verdicts for session "${id}"`);
   verdicts.set(matches[0]!.id, pass);
  }
 }
 return sessions.filter((s) => verdicts.has(s.id)).map((s) => ({ ...s, pass: verdicts.get(s.id) }));
}
