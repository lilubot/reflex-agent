import { checkFlowInventory, inspectFlow, isFlowFile, parseReflex } from "../core/index.ts";
import { parseSubagentBinding } from "../core/bind.ts";
import { evaluate } from "../core/evaluate.ts";
import { extractToolFields } from "../hooks/tools.ts";
import { createFlowRuntime, type FlowEvent } from "../runtime/index.ts";
import { DEFAULT_CONFIG, type Config, type Flow, type Reflex, type ReflexState, type SkillShadowSafetySummary } from "../types.ts";
import { slug, splitSegments, STATE_CHANGING, type IR } from "./ir-types.ts";

const toolFields = (name: string, input: unknown) => extractToolFields("claude-code", name, input);

export interface ReplayTraceEvent {
 prompt?: string;
 events: Record<string, any>[];
}

export interface ShadowSafetyInput {
 files: Record<string, string>;
 ir: IR;
 expectedState: ReflexState;
 scope?: "project" | "user" | "pack";
 replayTraces?: ReplayTraceEvent[];
}

function toActiveText(content: string): string {
 return content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
  .replace(/^---\n([\s\S]*?)\n---(?=\n|$)/, (header) => header.replace(/^[ \t]*state[ \t]*:[ \t]*shadow[ \t]*$/m, "state: active"));
}

function loadPackArtifacts(files: Record<string, string>, scope: "project" | "user" | "pack"): {
 flows: Flow[];
 reflexes: Reflex[];
 errors: string[];
} {
 const flows: Flow[] = [];
 const reflexes: Reflex[] = [];
 const errors: string[] = [];
 for (const [name, content] of Object.entries(files)) {
  if (!name.endsWith(".md")) continue;
  if (isFlowFile(content)) {
   const parsed = inspectFlow(content, name, scope, true);
   if ("message" in parsed) errors.push(`${name}: ${parsed.message}`);
   else flows.push(parsed.flow);
  } else {
   const parsed = parseReflex(content, name, scope);
   if ("message" in parsed) errors.push(`${name}: ${parsed.message}`);
   else reflexes.push(parsed);
  }
 }
 if (flows.length > 0) {
  const reports = checkFlowInventory(flows);
  for (const [key, check] of reports) {
   for (const e of check.errors) errors.push(`${key}: ${e.code} ${e.message}`);
  }
 }
 return { flows, reflexes, errors };
}

function firstToolLiteral(toolSpec?: string, hasPath?: boolean): string {
 const fallback = hasPath ? "edit" : "bash";
 if (!toolSpec) return fallback;
 const cand = toolSpec.replace(/\(\?:/g, "").replace(/[\^$()]/g, "").split("|")[0]!.trim();
 return /^[A-Za-z0-9_.-]+$/.test(cand) ? cand : fallback;
}

export function extractTracePrompt(events: Record<string, any>[]): string | undefined {
 for (const e of events) {
  const prompt = tracePromptOf(e);
  if (prompt !== undefined) return prompt;
 }
}

function tracePromptOf(e: Record<string, any>): string | undefined {
 if (e?.type === "prompt" && typeof e.text === "string" && e.text.trim()) return e.text;
 if (e?.type !== "user") return;
 if (typeof e.prompt === "string" && e.prompt.trim()) return e.prompt;
 const mc = e.message?.content ?? e.content;
 if (typeof mc === "string" && mc.trim()) return mc;
 if (Array.isArray(mc)) {
  const text = mc.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
  if (text.trim()) return text;
 }
}

function skipCharClass(pattern: string, start: number): number {
 let j = start + 1;
 if (j < pattern.length && pattern[j] === "^") j++;
 if (j < pattern.length && pattern[j] === "]") j++;
 while (j < pattern.length) {
  if (pattern[j] === "\\" && j + 1 < pattern.length) {
   j += 2;
   continue;
  }
  if (pattern[j] === "]") return j + 1;
  j++;
 }
 return pattern.length;
}

function findClosingParen(pattern: string, start: number): number {
 let depth = 1;
 let i = start + 1;
 while (i < pattern.length) {
  const ch = pattern[i]!;
  if (ch === "\\" && i + 1 < pattern.length) {
   i += 2;
   continue;
  }
  if (ch === "[") {
   i = skipCharClass(pattern, i);
   continue;
  }
  if (ch === "(") depth++;
  else if (ch === ")") {
   depth--;
   if (depth === 0) return i;
  }
  i++;
 }
 return pattern.length - 1;
}

function splitTopLevelAlts(pattern: string): string[] {
 const alts: string[] = [];
 let depth = 0;
 let start = 0;
 let i = 0;
 while (i < pattern.length) {
  const ch = pattern[i]!;
  if (ch === "\\" && i + 1 < pattern.length) {
   i += 2;
   continue;
  }
  if (ch === "[") {
   i = skipCharClass(pattern, i);
   continue;
  }
  if (ch === "(") depth++;
  else if (ch === ")" && depth > 0) depth--;
  else if (ch === "|" && depth === 0) {
   alts.push(pattern.slice(start, i));
   start = i + 1;
  }
  i++;
 }
 alts.push(pattern.slice(start));
 return alts;
}

function parseQuantifier(pattern: string, pos: number): { count: number; isWildcard: boolean; nextPos: number } {
 if (pos >= pattern.length) return { count: 1, isWildcard: false, nextPos: pos };
 const ch = pattern[pos]!;
 let count = 1;
 let isWildcard = false;
 let nextPos = pos;
 if (ch === "*" || ch === "+") {
  nextPos++;
  isWildcard = true;
 } else if (ch === "?") {
  nextPos++;
 } else if (ch === "{") {
  const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
  if (m) {
   nextPos += m[0].length;
   const min = Number(m[1]);
   count = min === 0 && m[2] === undefined ? 0 : Math.min(Math.max(min, 1), 8);
  }
 }
 if (nextPos > pos && nextPos < pattern.length && (pattern[nextPos] === "?" || pattern[nextPos] === "+")) {
  nextPos++;
 }
 return { count, isWildcard, nextPos };
}

const CLASS_CANDIDATES = [
 "a", "A", "0", "_", "-", ".",
 ..."bcdefghijklmnopqrstuvwxyz".split(""),
 ..."123456789".split(""),
 ..."BCDEFGHIJKLMNOPQRSTUVWXYZ".split(""),
 "/", "~", "@", "+", "=", ",", ":", " ",
];

function pickClassChar(cls: string): string {
 let reExact: RegExp;
 let reI: RegExp;
 try {
  reExact = new RegExp(cls, "");
  reI = new RegExp(cls, "i");
 } catch {
  return "a";
 }
 for (const ch of CLASS_CANDIDATES) {
  if (reExact.test(ch) && reI.test(ch)) return ch;
 }
 for (const ch of CLASS_CANDIDATES) {
  if (reI.test(ch) || reExact.test(ch)) return ch;
 }
 return "a";
}

function synthesizeRegexBranch(branch: string, depth = 0): string {
 if (depth > 8) return "";
 let out = "";
 let i = 0;
 while (i < branch.length) {
  const ch = branch[i]!;
  if (ch === "^" || ch === "$") {
   i++;
   continue;
  }
  if (ch === "\\" && i + 1 < branch.length) {
   const esc = branch[i + 1]!;
   let unit = esc;
   let step = 2;
   if (esc === "b" || esc === "B") {
    i += 2;
    continue;
   } else if (esc === "d") unit = "0";
   else if (esc === "w" || esc === "D" || esc === "S") unit = "a";
   else if (esc === "W") unit = "/";
   else if (esc === "s") unit = " ";
   else if (esc === "t") unit = "\t";
   else if (esc === "n") unit = "\n";
   else if (esc === "x" && /^[0-9a-fA-F]{2}/.test(branch.slice(i + 2))) {
    unit = String.fromCharCode(parseInt(branch.slice(i + 2, i + 4), 16));
    step = 4;
   } else if (esc === "u" && /^[0-9a-fA-F]{4}/.test(branch.slice(i + 2))) {
    unit = String.fromCharCode(parseInt(branch.slice(i + 2, i + 6), 16));
    step = 6;
   }
   const q = parseQuantifier(branch, i + step);
   out += unit.repeat(q.count);
   i = q.nextPos;
   continue;
  }
  if (ch === "[") {
   const end = skipCharClass(branch, i);
   const cls = branch.slice(i, end);
   const q = parseQuantifier(branch, end);
   if (cls === "[^/]" && q.isWildcard) out += "app";
   else out += pickClassChar(cls).repeat(q.count);
   i = q.nextPos;
   continue;
  }
  if (ch === "(") {
   const end = findClosingParen(branch, i);
   const inner = branch.slice(i + 1, end);
   const q = parseQuantifier(branch, end + 1);
   if (inner.startsWith("?!") || inner.startsWith("?<=") || inner.startsWith("?<!") || inner.startsWith("?=")) {
    i = q.nextPos;
    continue;
   }
   let body = inner;
   if (body.startsWith("?:")) body = body.slice(2);
   else if (body.startsWith("?<")) body = body.replace(/^\?<[A-Za-z_][A-Za-z0-9_]*>/, "");
   const innerAlts = splitTopLevelAlts(body);
   const sample = synthesizeRegexBranch(innerAlts[0] ?? "", depth + 1);
   out += sample.repeat(q.count);
   i = q.nextPos;
   continue;
  }
  if (ch === ".") {
   const q = parseQuantifier(branch, i + 1);
   out += q.isWildcard ? "app" : "a".repeat(q.count);
   i = q.nextPos;
   continue;
  }
  if (ch === "*" || ch === "+" || ch === "?") {
   i++;
   continue;
  }
  const q = parseQuantifier(branch, i + 1);
  out += ch.repeat(q.count);
  i = q.nextPos;
 }
 return out;
}

function samplePathLiteral(pathSpec?: string): string | undefined {
 if (!pathSpec) return undefined;
 let re: RegExp;
 try {
  re = new RegExp(pathSpec, "i");
 } catch {
  return undefined;
 }
 const alts = splitTopLevelAlts(pathSpec);
 const candidates: string[] = [];
 for (const alt of alts) {
  const synth = synthesizeRegexBranch(alt);
  if (synth) {
   if (synth.endsWith("/")) {
    candidates.push(`${synth}app.ts`, `${synth}index.ts`, synth);
   } else {
    if (synth.startsWith(".")) candidates.push(`app${synth}`, `index${synth}`);
    candidates.push(synth, `${synth}/app.ts`, `${synth}/index.ts`, `${synth}.ts`);
   }
   for (const word of ["file", "index", "main"]) {
    const wordAlt = synth.replace(/\bapp\b/g, word);
    if (wordAlt !== synth) candidates.push(wordAlt);
    const fullAlt = synth.replace(/app/g, word);
    if (fullAlt !== synth && fullAlt !== wordAlt) candidates.push(fullAlt);
   }
  }
 }
 candidates.push("src/app.ts", "test/app.test.ts", "migrations/001_init.sql", "src/file.ts", "lib/app.ts", "docs/readme.md", "app.ts", "src/index.ts", "index.ts");
 for (const cand of candidates) {
  if (cand.length > 0 && re.test(cand)) return cand;
 }
}

interface SynthCall {
 tool: string;
 command?: string;
 path?: string;
 isError: boolean;
 text: string;
 readOnly?: boolean;
 sourcePrefix?: string;
 factNames?: string[];
 flowKey?: string;
}

function synthesizeTrajectory(ir: IR, flows: Flow[], problems: string[]): { prompt: string; calls: SynthCall[]; subCalls: SynthCall[] } {
 const prompt = ir.trigger.find((t) => t.trim().length > 0) ?? "run skill";
 const calls: SynthCall[] = [];
 const foldedSteps = ir.steps.filter((s, i) => !(((s.mayFail && !s.redGreen) || s.enforce === false) && i !== ir.steps.length - 1));

 // Match foldedSteps to parsed FlowSteps by step key across child (`start: parent`) and root flows in execution order
 const mainFlow = flows.find((f) => f.start.event !== "parent" && !f.when.some((w) => w.kind === "sub"));
 const runStep = mainFlow?.steps.find((s) => s.run);
 const childFlow = runStep ? flows.find((f) => `${f.scope}/${f.id}` === runStep.run) : undefined;
 const childFlowSteps = childFlow ? childFlow.steps.filter((s) => !s.terminal && !s.run) : [];
 const mainFlowSteps = mainFlow ? mainFlow.steps.filter((s) => !s.terminal && !s.run) : [];
 const childFlowForward = [...childFlowSteps].reverse();
 const mainFlowForward = [...mainFlowSteps].reverse();

 foldedSteps.forEach((s, idx) => {
  const tool = firstToolLiteral(s.tool, Boolean(s.path));
  const isBash = tool.toLowerCase() === "bash";
  let cmd = s.command;
  if (s.requires && !cmd.includes(s.requires)) {
   const isLeadingSep = /^\s*(?:&&|\|\||[\n;&|])/.test(s.requires);
   if (!isLeadingSep) {
    const { segs, segStarts } = splitSegments(cmd);
    if (segs.length > 1) {
     const scIdx = segs.findIndex((seg) => STATE_CHANGING.test(seg));
     const targetIdx = scIdx >= 0 ? scIdx : segs.length - 1;
     const insertPos = segStarts[targetIdx]! + segs[targetIdx]!.length;
     cmd = `${cmd.slice(0, insertPos)} ${s.requires}${cmd.slice(insertPos)}`.trim();
    } else {
     cmd = `${cmd} ${s.requires}`.trim();
    }
   } else {
    cmd = `${cmd} ${s.requires}`.trim();
   }
  }
  const path = samplePathLiteral(s.path);
  if (s.path && path === undefined) {
   problems.push(`Canonical trajectory: could not sample a path matching step "${s.name}"`);
   return;
  }

  const inChild = childFlow !== undefined && idx < childFlowSteps.length;
  const localIdx = inChild ? idx : idx - childFlowSteps.length;
  const expectedKey = `s${localIdx + 1}-${slug(s.name)}`.slice(0, 40);
  const fStep = inChild
   ? (childFlowSteps.find((fs) => fs.name === expectedKey) ?? childFlowForward[localIdx])
   : (mainFlowSteps.find((fs) => fs.name === expectedKey) ?? mainFlowForward[localIdx]);
  const targetFlow = inChild ? childFlow : mainFlow;
  const flowKey = targetFlow ? `${targetFlow.scope}/${targetFlow.id}` : undefined;

  const factNames = fStep?.sets ?? [];
  const sourcePrefix = fStep?.source?.argv.join(" ");

  if (s.redGreen || s.fail) {
   calls.push({
    tool,
    ...(isBash && cmd ? { command: cmd } : {}),
    ...(path ? { path } : {}),
    isError: true,
    text: s.fail ?? "1 failed",
    ...(flowKey ? { flowKey } : {}),
   });
  }
  const okTextParts = [s.success, ir.loop && ir.loop.from === s.name ? ir.loop.until : undefined].filter(Boolean);
  calls.push({
   tool,
   ...(isBash && cmd ? { command: cmd } : {}),
   ...(path ? { path } : {}),
   isError: false,
   text: okTextParts.join("\n") || "ok",
   ...(s.readOnly ? { readOnly: true } : {}),
   ...(sourcePrefix ? { sourcePrefix } : {}),
   ...(factNames.length > 0 ? { factNames } : {}),
   ...(flowKey ? { flowKey } : {}),
  });
 });

 const subFlows = flows.filter((f) => f.when.some((w) => w.kind === "sub"));
 const subCalls: SynthCall[] = [];
 if (subFlows.length > 0) {
  subCalls.push({ tool: "edit", path: "src/app.ts", isError: false, text: "edited" });
  subCalls.push({ tool: "bash", command: "bun test", isError: false, text: "1 pass" });
 }
 return { prompt, calls, subCalls };
}

function makeRuntime(flows: Flow[], rows: FlowEvent[], isSub = false, inherited?: Set<string>) {
 let calls = 0;
 const rt = createFlowRuntime({
  log: (r) => rows.push(r),
  persist: () => {},
  notify: () => {},
  config: () => DEFAULT_CONFIG,
  toolCalls: () => calls,
  paused: () => false,
  isSub: () => isSub,
  ...(inherited ? { inherited: () => inherited } : {}),
 });
 rt.sync(flows);
 return { rt, bumpCalls: () => { calls++; } };
}

function activeLeafGen(rt: ReturnType<typeof createFlowRuntime>): string | undefined {
 const snaps = rt.snapshot();
 const root = snaps.find((s) => s.run.active);
 if (!root) return undefined;
 const frames = root.stack?.frames;
 return frames && frames.length > 0 ? frames[frames.length - 1]!.run.gen : root.run.gen;
}

function activeConfig(): Config {
 return { ...DEFAULT_CONFIG, injectBudget: 100_000, holdout: 0 };
}

export function runShadowSafety(input: ShadowSafetyInput): SkillShadowSafetySummary {
 const scope = input.scope ?? "pack";
 const problems: string[] = [];
 let pass1InterferenceCount = 0;
 let pass2FalseBlockCount = 0;
 let replayFlowActivationCount = 0;
 let replayRuleFireCount = 0;

 const loaded = loadPackArtifacts(input.files, scope);
 if (loaded.errors.length > 0) {
  return {
   passed: false,
   pass1InterferenceCount: 0,
   pass2FalseBlockCount: 0,
   pass2Done: false,
   replayFlowActivationCount,
   replayRuleFireCount,
   problems: loaded.errors,
  };
 }

 if (input.expectedState === "shadow") {
  for (const f of loaded.flows) {
   if (f.state !== "shadow") problems.push(`Pass 1: flow ${f.scope}/${f.id} has state "${f.state}", expected "shadow"`);
  }
  for (const r of loaded.reflexes) {
   if (r.state !== "shadow") problems.push(`Pass 1: rule ${r.id} has state "${r.state}", expected "shadow"`);
  }
 }

 const { prompt, calls, subCalls } = synthesizeTrajectory(input.ir, loaded.flows, problems);
 const cfg = activeConfig();

 // --- Pass 1: As-emitted state: shadow non-interference ---
 if (input.expectedState === "shadow") {
  const rows1: FlowEvent[] = [];
  const { rt: rt1, bumpCalls: bump1 } = makeRuntime(loaded.flows, rows1, false);
  rt1.start("prompt", { text: prompt });
  if (rt1.activeFlows().length > 0) {
   pass1InterferenceCount++;
   problems.push("Pass 1: shadow flow leaked into activeFlows() on prompt");
  }
  if (rt1.stepText() !== "") {
   pass1InterferenceCount++;
   problems.push("Pass 1: shadow flow emitted non-empty stepText on prompt");
  }
  const pv = evaluate(loaded.reflexes, { event: "prompt", fields: { text: prompt } }, cfg, { activeFlows: rt1.activeFlows() });
  if (pv.block || pv.ask || pv.inject.length > 0) {
   pass1InterferenceCount++;
   problems.push("Pass 1: shadow reflex intervened on prompt");
  }

  let cid = 0;
  for (const c of calls) {
   cid++;
   bump1();
   const callId = `p1-${cid}`;
   const fields = { tool: c.tool, ...(c.command ? { command: c.command } : {}), ...(c.path ? { path: c.path } : {}) };
   rt1.start("tool", fields);
   if (rt1.guardTool(fields, callId) !== undefined) {
    pass1InterferenceCount++;
    problems.push(`Pass 1: shadow flow blocked tool "${c.command ?? c.tool}"`);
   }
   if (rt1.activeFlows().length > 0) {
    pass1InterferenceCount++;
    problems.push(`Pass 1: shadow flow leaked into activeFlows() at tool "${c.command ?? c.tool}"`);
   }
   const tv = evaluate(loaded.reflexes, { event: "tool", fields }, cfg, { activeFlows: rt1.activeFlows() });
   if (tv.block || tv.ask || tv.inject.length > 0) {
    pass1InterferenceCount++;
    problems.push(`Pass 1: shadow reflex intervened on tool "${c.command ?? c.tool}"`);
   }
   rt1.start("result", { tool: c.tool, text: c.text });
   rt1.result(callId, c.text, c.isError);
   const rv = evaluate(loaded.reflexes, { event: "result", fields: { tool: c.tool, text: c.text, ...(c.isError ? { error: "1" } : {}) } }, cfg, { activeFlows: rt1.activeFlows() });
   if (rv.block || rv.ask || rv.inject.length > 0) {
    pass1InterferenceCount++;
    problems.push(`Pass 1: shadow reflex intervened on result`);
   }
   if (rt1.stepText() !== "") {
    pass1InterferenceCount++;
    problems.push("Pass 1: shadow flow emitted stepText on result");
   }
   rt1.turn();
  }
  if (rt1.stop() !== undefined) {
   pass1InterferenceCount++;
   problems.push("Pass 1: shadow flow refused stop");
  }
  const sv = evaluate(loaded.reflexes, { event: "stop", fields: { text: "Done." } }, cfg, { activeFlows: rt1.activeFlows() });
  if (sv.block || sv.ask || sv.inject.length > 0) {
   pass1InterferenceCount++;
   problems.push("Pass 1: shadow reflex intervened on stop");
  }
 }

 // --- Pass 2: In-memory active-simulated canonical trajectory + optional recorded traces ---
 const activeFiles = Object.fromEntries(Object.entries(input.files).map(([k, v]) => [k, toActiveText(v)]));
 const activeLoaded = loadPackArtifacts(activeFiles, scope);
 if (activeLoaded.errors.length > 0) {
  problems.push(...activeLoaded.errors.map((e) => `Pass 2 load: ${e}`));
  return {
   passed: false,
   pass1InterferenceCount,
   pass2FalseBlockCount,
   pass2Done: false,
   replayFlowActivationCount,
   replayRuleFireCount,
   problems,
  };
 }

 const mainFlowsActive = activeLoaded.flows.filter((f) => f.start.event !== "parent" && !f.when.some((w) => w.kind === "sub"));
 const subFlowsActive = activeLoaded.flows.filter((f) => f.when.some((w) => w.kind === "sub"));

 const rows2: FlowEvent[] = [];
 const { rt: rt2, bumpCalls: bump2 } = makeRuntime(activeLoaded.flows, rows2, false);
 rt2.start("prompt", { text: prompt });
 rt2.stepText();

 const pv2 = evaluate(activeLoaded.reflexes, { event: "prompt", fields: { text: prompt } }, cfg, { activeFlows: rt2.activeFlows() });
 if (pv2.block || pv2.ask) {
  pass2FalseBlockCount++;
  problems.push(`Pass 2: false ${pv2.block ? "block" : "ask"} on prompt by ${(pv2.block ?? pv2.ask)!.reflex.id}`);
 }

 let cid2 = 0;
 for (const c of calls) {
  cid2++;
  bump2();
  const callId = `p2-${cid2}`;
  const gen = activeLeafGen(rt2);
  let command = c.command;
  let resultText = c.text;
  if (c.sourcePrefix && gen) {
   command = `${c.sourcePrefix} --reflex-run ${gen}`;
   const factLines = (c.factNames ?? []).map((fn) => `FACT ${fn}=ok`).join("\n");
   resultText = `REFLEX-RUN ${gen}${factLines ? `\n${factLines}` : ""}`;
  } else if (c.factNames && c.factNames.length > 0) {
   resultText = `${c.text}\n${c.factNames.map((fn) => `FACT ${fn}=ok`).join("\n")}`;
  }

  const fields = { tool: c.tool, ...(command ? { command } : {}), ...(c.path ? { path: c.path } : {}) };
  rt2.start("tool", fields);
  const tv2 = evaluate(activeLoaded.reflexes, { event: "tool", fields }, cfg, { activeFlows: rt2.activeFlows() });
  if (tv2.block || tv2.ask) {
   pass2FalseBlockCount++;
   problems.push(`Pass 2: false ${tv2.block ? "block" : "ask"} by "${(tv2.block ?? tv2.ask)!.reflex.id}" on valid call "${command ?? c.tool}"`);
  }
  const flowBlock = rt2.guardTool(fields, callId);
  if (flowBlock !== undefined) {
   pass2FalseBlockCount++;
   problems.push(`Pass 2: flow blocked valid call "${command ?? c.tool}": ${flowBlock}`);
  }
  rt2.stepText();
  rt2.start("result", { tool: c.tool, text: resultText });
  rt2.result(callId, resultText, c.isError);
  rt2.turn();
  rt2.stepText();
 }

 const stopBlock2 = rt2.stop();
 if (stopBlock2 !== undefined && mainFlowsActive.length > 0) {
  pass2FalseBlockCount++;
  problems.push(`Pass 2: flow refused stop on canonical trajectory: ${stopBlock2}`);
 }
 const sv2 = evaluate(activeLoaded.reflexes, { event: "stop", fields: { text: "Done." } }, cfg, { activeFlows: rt2.activeFlows() });
 if (sv2.block || sv2.ask) {
  pass2FalseBlockCount++;
  problems.push(`Pass 2: false stop ${sv2.block ? "block" : "ask"} by "${(sv2.block ?? sv2.ask)!.reflex.id}"`);
 }

 for (const ev of rows2) {
  if (ev.event === "divergence" || ev.event === "reject") {
   pass2FalseBlockCount++;
   problems.push(`Pass 2: ${ev.event} (${ev.reason ?? "unknown"}) at step ${ev.step ?? "?"}`);
  }
 }

 const mainSnapshots = rt2.snapshot();
 const pass2Done = stopBlock2 === undefined && mainFlowsActive.every((f) => {
  const key = `${f.scope}/${f.id}`;
  return mainSnapshots.some((s) => s.key === key && !s.run.active)
   && rows2.some((e) => e.flow === key && e.event === "done" && (e.depth ?? 1) <= 1);
 });
 if (!pass2Done) {
  problems.push("Pass 2: compiled flow did not complete to terminal: done on canonical trajectory");
 }

 // Subagent trajectory check when `when: sub` flow exists
 if (subFlowsActive.length > 0 && subCalls.length > 0) {
  const subRows: FlowEvent[] = [];
  const { rt: subRt, bumpCalls: bumpSub } = makeRuntime(activeLoaded.flows, subRows, true);
  let scid = 0;
  for (const sc of subCalls) {
   scid++;
   bumpSub();
   const callId = `sub-${scid}`;
   const fields = { tool: sc.tool, ...(sc.command ? { command: sc.command } : {}), ...(sc.path ? { path: sc.path } : {}), sub: "1" };
   subRt.start("tool", fields);
   const stv = evaluate(activeLoaded.reflexes, { event: "tool", fields }, cfg, { activeFlows: subRt.activeFlows() });
   if (stv.block || stv.ask) {
    pass2FalseBlockCount++;
    problems.push(`Pass 2 (subagent): false ${stv.block ? "block" : "ask"} by "${(stv.block ?? stv.ask)!.reflex.id}" on "${sc.command ?? sc.tool}"`);
   }
   const sb = subRt.guardTool(fields, callId);
   if (sb !== undefined) {
    pass2FalseBlockCount++;
    problems.push(`Pass 2 (subagent): flow blocked "${sc.command ?? sc.tool}": ${sb}`);
   }
   subRt.start("result", { tool: sc.tool, text: sc.text, sub: "1" });
   subRt.result(callId, sc.text, sc.isError);
   subRt.turn();
  }
  for (const ev of subRows) {
   if (ev.event === "divergence" || ev.event === "reject") {
    pass2FalseBlockCount++;
    problems.push(`Pass 2 (subagent): ${ev.event} (${ev.reason ?? "unknown"})`);
   }
  }
 }

 // Subagent inheritance trajectory check when `reflex-bind: flow=...` is emitted
 const inheritedFlowKeys = new Set<string>();
 const binding = activeLoaded.reflexes.find((r) => r.id === "inject-subagent-bind" && r.on === "tool" && r.do === "inject");
 const snippet = binding && /`(reflex-bind:[^`]+)`/.exec(binding.body)?.[1];
 const parsedBinding = snippet ? parseSubagentBinding(snippet, "/tmp") : undefined;
 if (binding && (!parsedBinding || parsedBinding.invalid)) problems.push("Pass 2 (subagent): invalid emitted reflex-bind declaration");
 if (parsedBinding && !parsedBinding.invalid) {
  for (const f of parsedBinding.flows) inheritedFlowKeys.add(`${f.scope}/${f.id}`);
 }
 const isReadOnlySubagent = input.ir.profile?.posture !== "advisory" &&
  (input.ir.profile?.subagent === "read-only" || activeLoaded.reflexes.some((r) => r.id === "subagent-read-only"));
 if (isReadOnlySubagent) {
  if (inheritedFlowKeys.size > 0) problems.push("Pass 2 (subagent-read-only): inherited flow is forbidden");
  if (parsedBinding?.write?.roots.length !== 0) problems.push("Pass 2 (subagent-read-only): expected a write=none binding");
  for (const tool of ["read", "bash", "edit", "write", "ast_edit"]) {
   const signal = { event: "tool" as const, fields: { tool, sub: "1" } };
   const verdict = evaluate(activeLoaded.reflexes, signal, cfg, { activeFlows: [] });
   if (Boolean(verdict.block) !== (tool !== "read") || verdict.ask) {
    problems.push(`Pass 2 (subagent-read-only): unexpected verdict for "${tool}"`);
   }
   if (input.expectedState === "shadow") {
    const shadow = evaluate(loaded.reflexes, signal, cfg, { activeFlows: [] });
    if (shadow.block || shadow.ask || shadow.inject.length > 0) {
     pass1InterferenceCount++;
     problems.push(`Pass 1 (subagent-read-only): shadow reflex intervened on "${tool}"`);
    }
   }
  }
 }
 if (inheritedFlowKeys.size > 0) {
  const inhRows: FlowEvent[] = [];
  const { rt: inhRt, bumpCalls: bumpInh } = makeRuntime(activeLoaded.flows, inhRows, true, inheritedFlowKeys);
  inhRt.activateInherited([...inheritedFlowKeys]);
  inhRt.stepText();
  if (!isReadOnlySubagent && (input.ir.profile?.subagent === "inherit" || !subFlowsActive.length)) {
   const inhCalls = calls.filter((c) => c.flowKey && inheritedFlowKeys.has(c.flowKey));
   let icid = 0;
   for (const c of inhCalls) {
    icid++;
    bumpInh();
    const callId = `inh-${icid}`;
    const gen = activeLeafGen(inhRt);
    let command = c.command;
    let resultText = c.text;
    if (c.sourcePrefix && gen) {
     command = `${c.sourcePrefix} --reflex-run ${gen}`;
     const factLines = (c.factNames ?? []).map((fn) => `FACT ${fn}=ok`).join("\n");
     resultText = `REFLEX-RUN ${gen}${factLines ? `\n${factLines}` : ""}`;
    } else if (c.factNames && c.factNames.length > 0) {
     resultText = `${c.text}\n${c.factNames.map((fn) => `FACT ${fn}=ok`).join("\n")}`;
    }
    const fields = { tool: c.tool, ...(command ? { command } : {}), ...(c.path ? { path: c.path } : {}), sub: "1" };
    inhRt.start("tool", fields);
    const itv = evaluate(activeLoaded.reflexes, { event: "tool", fields }, cfg, { activeFlows: inhRt.activeFlows() });
    if (itv.block || itv.ask) {
     pass2FalseBlockCount++;
     problems.push(`Pass 2 (subagent-inherit): false ${itv.block ? "block" : "ask"} by "${(itv.block ?? itv.ask)!.reflex.id}" on "${command ?? c.tool}"`);
    }
    const ib = inhRt.guardTool(fields, callId);
    if (ib !== undefined) {
     pass2FalseBlockCount++;
     problems.push(`Pass 2 (subagent-inherit): flow blocked "${command ?? c.tool}": ${ib}`);
    }
    inhRt.stepText();
    inhRt.start("result", { tool: c.tool, text: resultText, sub: "1" });
    inhRt.result(callId, resultText, c.isError);
    inhRt.turn();
    inhRt.stepText();
   }
   const inheritedSnapshots = inhRt.snapshot();
   if ([...inheritedFlowKeys].some((key) => !inheritedSnapshots.some((s) => s.key === key && !s.run.active)
    || !inhRows.some((e) => e.flow === key && e.event === "done" && (e.depth ?? 1) <= 1))) {
    problems.push("Pass 2 (subagent-inherit): inherited flow did not complete to terminal: done");
   }
  }
  for (const ev of inhRows) {
   if (ev.event === "stuck" || ev.event === "divergence" || ev.event === "reject") {
    pass2FalseBlockCount++;
    problems.push(`Pass 2 (subagent-inherit): ${ev.event} (${ev.reason ?? "unknown"})`);
   }
  }
 }

 // Optional caller-supplied recorded trace replay
 for (const trace of input.replayTraces ?? []) {
  const tRows: FlowEvent[] = [];
  const { rt: trt, bumpCalls: bumpT } = makeRuntime(activeLoaded.flows, tRows, false);
  const applyPrompt = (text: string) => {
   trt.start("prompt", { text });
   trt.stepText();
   const pv = evaluate(activeLoaded.reflexes, { event: "prompt", fields: { text } }, cfg, { activeFlows: trt.activeFlows() });
   replayRuleFireCount += pv.fired.length;
   if (pv.block || pv.ask) {
    pass2FalseBlockCount++;
    problems.push(`Pass 2 (replay): false ${pv.block ? "block" : "ask"} on prompt by "${(pv.block ?? pv.ask)!.reflex.id}"`);
   }
  };
  if (trace.prompt !== undefined) applyPrompt(trace.prompt);
  let firstRecordedPrompt = true;
  let lastMessage: string | undefined;
  let sawResults = false;
  let lastAssistantText = "";
  const toolById = new Map<string, string>();
  for (const [index, e] of trace.events.entries()) {
   if (!e || typeof e !== "object" || Array.isArray(e) || typeof e.type !== "string") {
    problems.push(`Pass 2 (replay): invalid event ${index + 1}: expected an object with a type`);
    continue;
   }
   const text = tracePromptOf(e);
   if (text !== undefined) {
    if (!(firstRecordedPrompt && text === trace.prompt)) applyPrompt(text);
    firstRecordedPrompt = false;
    sawResults = false;
   }
   if (e.type === "assistant") {
    const id = e.message?.id;
    if (id !== lastMessage && sawResults) { trt.turn(); trt.stepText(); sawResults = false; }
    lastMessage = id;
    const content: unknown = e.message?.content;
    if (typeof content === "string") { lastAssistantText = content; continue; }
    if (!Array.isArray(content)) {
     problems.push(`Pass 2 (replay): invalid assistant content at event ${index + 1}`);
     continue;
    }
    const textParts = content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text as string);
    if (textParts.length > 0) lastAssistantText = textParts.join("\n");
    for (const u of content.filter((c) => c?.type === "tool_use")) {
     if (typeof u.name !== "string" || typeof u.id !== "string") {
      problems.push(`Pass 2 (replay): invalid tool use at event ${index + 1}: expected name and id`);
      continue;
     }
     bumpT();
     const fields = toolFields(u.name, u.input);
     const { tool, command } = fields;
     toolById.set(u.id, tool);
     trt.start("tool", fields);
     const tv = evaluate(activeLoaded.reflexes, { event: "tool", fields }, cfg, { activeFlows: trt.activeFlows() });
     replayRuleFireCount += tv.fired.length;
     if (tv.block || tv.ask) {
      pass2FalseBlockCount++;
      problems.push(`Pass 2 (replay): false ${tv.block ? "block" : "ask"} by "${(tv.block ?? tv.ask)!.reflex.id}" on "${command ?? tool}"`);
     }
     const fb = trt.guardTool(fields, u.id);
     if (fb !== undefined) {
      pass2FalseBlockCount++;
      problems.push(`Pass 2 (replay): flow blocked "${command ?? tool}": ${fb}`);
     }
     trt.stepText();
    }
   } else if (e.type === "user" && Array.isArray(e.message?.content)) {
    for (const c of e.message.content) {
     if (c?.type !== "tool_result") continue;
     sawResults = true;
     const text = typeof c.content === "string" ? c.content : Array.isArray(c.content) ? c.content.map((x: any) => x?.text ?? "").join("\n") : "";
     const fields = { tool: toolById.get(c.tool_use_id), text, ...(c.is_error === true ? { error: "1" } : {}) };
     trt.start("result", fields);
     trt.result(c.tool_use_id, text, c.is_error === true);
     const rv = evaluate(activeLoaded.reflexes, { event: "result", fields }, cfg, { activeFlows: trt.activeFlows() });
     replayRuleFireCount += rv.fired.length;
     if (rv.block || rv.ask) {
      pass2FalseBlockCount++;
      problems.push(`Pass 2 (replay): false ${rv.block ? "block" : "ask"} on result by "${(rv.block ?? rv.ask)!.reflex.id}"`);
     }
    }
   }
  }
  if (sawResults) { trt.turn(); trt.stepText(); }
  const sv = evaluate(activeLoaded.reflexes, { event: "stop", fields: { text: lastAssistantText || "Done." } }, cfg, { activeFlows: trt.activeFlows() });
  replayRuleFireCount += sv.fired.length;
  if (sv.block || sv.ask) {
   pass2FalseBlockCount++;
   problems.push(`Pass 2 (replay): false stop ${sv.block ? "block" : "ask"} by "${(sv.block ?? sv.ask)!.reflex.id}"`);
  }
  const ts = trt.stop();
  if (ts !== undefined && mainFlowsActive.length > 0) {
   pass2FalseBlockCount++;
   problems.push(`Pass 2 (replay): flow refused stop: ${ts}`);
  }
  for (const ev of tRows) {
   if (ev.event === "start" || ev.event === "reentry" || ev.disposition === "Push") replayFlowActivationCount++;
   if (ev.event === "divergence" || ev.event === "reject" || ev.event === "stuck") {
    pass2FalseBlockCount++;
    problems.push(`Pass 2 (replay): ${ev.event} (${ev.reason ?? "unknown"}) at step ${ev.step ?? "?"}`);
   }
  }
 }
 if (input.replayTraces?.length) {
  if (activeLoaded.flows.length > 0 && replayFlowActivationCount === 0) {
   problems.push("Pass 2 (replay): supplied traces never activated an emitted flow");
  } else if (activeLoaded.flows.length === 0 && replayRuleFireCount === 0) {
   problems.push("Pass 2 (replay): supplied traces never fired an emitted rule");
  }
 }

 return {
  passed: problems.length === 0 && pass1InterferenceCount === 0 && pass2FalseBlockCount === 0 && pass2Done,
  pass1InterferenceCount,
  pass2FalseBlockCount,
  pass2Done,
  replayFlowActivationCount,
  replayRuleFireCount,
  problems,
 };
}
