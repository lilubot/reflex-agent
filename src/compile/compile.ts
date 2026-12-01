// Skill-to-Flow Compiler (D1 Phase 2, SPEC §15) — pure deterministic + IR runtime (zero LLM calls).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkFlowInventory, inspectFlow, isFlowFile, machinePathProblem, parseReflex } from "../core/index.ts";
import { compiledProvenance } from "../loop/dashboard.ts";
import { scrub } from "../loop/scrub.ts";
import type {
 Flow,
 Reflex,
 ReflexState,
 SkillCompileReport,
 SkillDirectiveRule,
 SkillProfile,
 SkillShadowSafetySummary,
 SkillThinPointerSummary,
 SkillUpgradeDiagnostics,
} from "../types.ts";
import { analyzeSkillDeterministic } from "./deterministic.ts";
import { DEFAULT_PROFILE, parseDirectives, stripNonDirectiveHtmlComments } from "./directives.ts";
import {
 clip,
 cmdRe,
 esc,
 slug,
 splitCommand,
 splitSegments,
 STATE_CHANGING,
 stepKeys,
 THIN_POINTER_FRONTMATTER,
 tokenizeCommandWords,
 type IR,
 type Unit,
 VERB_COMMANDS,
} from "./ir-types.ts";
import { lintText } from "./lint.ts";
import { runShadowSafety, type ReplayTraceEvent } from "./shadow-safety.ts";

export { cmdRe, splitCommand, STATE_CHANGING, stepKeys, VERB_COMMANDS, type IR, type Unit };

// --- 1. segment -------------------------------------------------------------------------------
/** Numbered lines of the skill body (frontmatter excluded), blank lines dropped. CRLF/BOM-tolerant. */
export function segment(skill: string): { name: string; description: string; units: Unit[] } {
 const norm = skill.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
 const fm = /^---\n(?:([\s\S]*?)\n)??---(?:\n|$)/.exec(norm);
 const name = /^name:\s*(.+)$/m.exec(fm?.[1] ?? "")?.[1]?.trim() ?? "skill";
 const description = /^description:\s*(.+)$/m.exec(fm?.[1] ?? "")?.[1]?.trim() ?? "";
 const offset = fm ? fm[0].split("\n").length - (fm[0].endsWith("\n") ? 1 : 0) : 0;
 const body = norm.slice(fm?.[0].length ?? 0);
 const units = body.split("\n").map((text, i) => ({ line: i + 1 + offset, text })).filter((u) => u.text.trim() !== "");
 return { name, description, units };
}

// --- 2. IR schema validation & prompt builder -------------------------------------------------
export const IR_SCHEMA = {
 type: "object", additionalProperties: false,
 required: ["trigger", "steps", "done", "blocks", "moments", "residual"],
 properties: {
  trigger: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 6 },
  steps: { type: "array", maxItems: 12, items: { type: "object", additionalProperties: false, required: ["name", "command", "idempotent", "body", "cites"], properties: {
   name: { type: "string" }, command: { type: "string" }, success: { type: "string" }, requires: { type: "string" }, idempotent: { type: "boolean" }, mayFail: { type: "boolean" }, body: { type: "string" }, cites: { type: "array", items: { type: "integer" } } } } },
  done: { type: "object", additionalProperties: false, required: ["body", "cites"], properties: { body: { type: "string" }, cites: { type: "array", items: { type: "integer" } } } },
  blocks: { type: "array", items: { type: "object", additionalProperties: false, required: ["command", "body", "cites"], properties: { command: { type: "string" }, unless: { type: "string" }, body: { type: "string" }, cites: { type: "array", items: { type: "integer" } } } } },
  moments: { type: "array", items: { type: "object", additionalProperties: false, required: ["output", "body", "cites"], properties: { output: { type: "string" }, body: { type: "string" }, cites: { type: "array", items: { type: "integer" } } } } },
  residual: { type: "array", items: { type: "string" } },
  loop: { type: "object", additionalProperties: false, required: ["from", "to", "until"], properties: { from: { type: "string" }, to: { type: "string" }, until: { type: "string" } } },
 },
};

type IRSchema = {
 type: string;
 properties?: Record<string, IRSchema>;
 required?: string[];
 items?: IRSchema;
 minItems?: number;
 maxItems?: number;
};

const STR = { type: "string" };
const BOOL = { type: "boolean" };
export const HAND_IR_SCHEMA: IRSchema = {
 ...IR_SCHEMA,
 properties: {
  ...IR_SCHEMA.properties,
  trigger: { type: "array", items: STR },
  steps: {
   type: "array", items: {
    ...IR_SCHEMA.properties.steps.items,
    properties: {
     ...IR_SCHEMA.properties.steps.items.properties,
     tool: STR, path: STR, fail: STR, source: STR, redGreen: BOOL, readOnly: BOOL, enforce: BOOL,
     admit: { type: "array", items: STR },
    },
   },
  },
  blocks: {
   type: "array", items: {
    ...IR_SCHEMA.properties.blocks.items,
    properties: { ...IR_SCHEMA.properties.blocks.items.properties, tool: STR, path: STR, when: STR, action: STR, enabled: BOOL },
   },
  },
  profile: {
   type: "object", required: ["posture", "factStrategy", "freshness", "subagent"],
   properties: {
    posture: STR, factStrategy: STR, freshness: STR, ttl: STR, subagent: STR, director: BOOL, scope: STR,
    bricks: { type: "array", items: STR }, triggers: { type: "array", items: STR }, pointerBudgetChars: { type: "integer" },
   },
  },
  directiveRules: {
   type: "array", items: {
    type: "object", required: ["line", "on", "match", "do", "body"],
    properties: { line: { type: "integer" }, on: STR, match: STR, do: STR, when: STR, once: STR, body: STR },
   },
  },
 },
};

export function readIRFields(value: unknown, schema: IRSchema, kind: "IR" | "model output", path = "IR"): unknown {
 if (schema.type === "object" && value && typeof value === "object" && !Array.isArray(value)) {
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> | undefined = kind === "model output" ? {} : undefined;
  for (const [key, field] of Object.entries(schema.properties!)) {
   if (Object.hasOwn(source, key) && source[key] !== undefined) {
    const checked = readIRFields(source[key], field, kind, `${path}.${key}`);
    if (result) result[key] = checked;
   } else if (schema.required!.includes(key)) throw new Error(`missing ${kind} field ${path}.${key}`);
  }
  return result ?? value;
 }
 if (schema.type === "array" && Array.isArray(value) &&
  value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? Infinity)) {
  if (kind === "model output") return value.map((item, index) => readIRFields(item, schema.items!, kind, `${path}[${index}]`));
  value.forEach((item, index) => readIRFields(item, schema.items!, kind, `${path}[${index}]`));
  return value;
 }
 if ((schema.type === "integer" && Number.isSafeInteger(value)) || typeof value === schema.type && schema.type !== "object") return value;
 throw new Error(`invalid ${kind} field ${path}: expected ${schema.type}`);
}

export function classifyPrompt(name: string, description: string, units: Unit[]): string {
 return `You decompile an agent skill into a step path that a runtime enforces with hooks. Return only JSON matching the schema.

Rules:
- steps: the skill's procedure in execution order. Each step ends with ONE shell command the agent runs (copy it from the skill: the command words only, no placeholders, e.g. "npm test", "git push", "node scripts/gen.mjs"). Edits that must happen before that command go in the step's body. Merge prose-only steps into the next step that has a command. Every command must appear verbatim in the cited lines.
- success: only if the skill names an output marker the command was explicitly asked to print in a machine format (e.g. \`# fail 0\` from \`node --test --test-reporter=tap\`); never a tool's default human-readable summary, which changes between versions. Otherwise omit. requires: a literal flag or text the skill demands on that command line (e.g. "--draft", "-a", "fix: "), else omit.
- idempotent: true for checks/tests that are safe to rerun; false for commands that change state (commit, push, tag, create).
- mayFail: true when the skill expects the command to fail at that point (reproducing a failure, a check that may report a problem the next step fixes).
- body: imperative, at most 380 characters, keep exact commands and formats from the skill, no placeholders the agent cannot fill.
- done: what to report at the end.
- blocks: only explicit prohibitions of a command ("never merge", "never mark ready", "never a lightweight tag"); command = the forbidden command words; unless = literal that makes the same command allowed (e.g. "--draft"), else omit.
- moments: only when the skill says "if <output> then <action>"; output = the literal text that would appear in tool output.
- cites: the line numbers below that support the element. Never invent a command, flag or rule the lines don't state.
- loop: only when the skill repeats a run of steps per item until a check says nothing is left. from = name of the step whose command reports the next item (it must be the first step of the run), to = name of the last repeated step, until = the literal output of from's command that means no item is left. Steps after the loop run once.
- trigger: up to 6 lowercase words a user request for this skill would contain (from the name and description).

Skill name: ${name}
Description: ${description}
Lines:
${units.map((u) => `${u.line}: ${u.text}`).join("\n")}`;
}

// --- 3. lower (deterministic) -----------------------------------------------------------------
/** Command position: start of the command line or after a shell separator. */
const AT = "(?:^|[\\n;&|(]\\s*)";
const escCond = (v: string) => esc(v).replace(/,/g, "\\,").replace(/\n/g, "\\n").replace(/\r/g, "\\r");
const cmdStartBnd = (cmd: string) => (/^\w/.test(cmd.trim()) ? "\\b" : "(?:^|(?<=[\\s;&|(]))");
const cmdEndBnd = (cmd: string, compact = false) =>
 (/\w$/.test(cmd.trim()) ? (compact ? "\\b" : "(?![\\w-])") : "(?=$|[\\s;&|)])");

function quotedSegGap(
 cmd: string,
 allowLParen = cmd.includes("("),
 allowEscQuotes = /\\["']/.test(cmd),
 usedQuotesOnly = false,
 quoteAware = true,
 extraLit = "",
): string {
 if (!quoteAware) {
  const cls = allowLParen ? "[^\\n;&|]" : "[^\\n;&|(]";
  return extraLit ? `(?:${cls}|${extraLit})*` : `${cls}*`;
 }
 const useDbl = !usedQuotesOnly || cmd.includes('"');
 const useSgl = !usedQuotesOnly || cmd.includes("'");
 const dbl = allowEscQuotes ? '"(?:[^"\\\\\\n]|\\\\.)*"' : '"[^"\\n]*"';
 const qChars = `${useDbl ? '"' : ""}${useSgl ? "'" : ""}`;
 const cls = allowLParen ? `[^\\n;&|${qChars}]` : `[^\\n;&|(${qChars}]`;
 const alts = [cls, ...(useDbl ? [dbl] : []), ...(useSgl ? ["'[^'\\n]*'"] : []), ...(extraLit ? [extraLit] : [])];
 return alts.length === 1 ? `${alts[0]}*` : `(?:${alts.join("|")})*`;
}

function splitSegForMatch(cmd: string): { base: string; flags: string[] } {
 const { base, flags } = splitCommand(cmd);
 const m = /^(\S+)\s+(--[A-Za-z][\w-]*)$/.exec(base);
 if (m && base.toLowerCase() !== "node --test" && (flags.length > 0 || /['"]/.test(cmd) || /--[A-Za-z][\w-]*=/.test(cmd))) {
  return { base: m[1]!, flags: [m[2]!, ...flags] };
 }
 return { base, flags };
}

function hasQuotedSep(s: string): boolean {
 let quote = "";
 for (let i = 0; i < s.length; i++) {
  const ch = s[i]!;
  if (quote) {
   if (ch === "\\" && quote === '"' && i + 1 < s.length) {
    i++;
    continue;
   }
   if (ch === quote) quote = "";
   else if (ch === "\n" || ch === ";" || ch === "&" || ch === "|" || ch === "(") return true;
  } else if (ch === '"' || ch === "'") {
   quote = ch;
  }
 }
 return false;
}

const invokesBase = (cmd: string, compactEndBnd = false) => {
 const { base } = splitSegForMatch(cmd);
 const t = base.trim();
 return `${cmdStartBnd(t)}${cmdRe(base)}${cmdEndBnd(t, compactEndBnd)}`;
};

type CompactFlagsMode = "none" | "no-sep-seg" | "prefix" | "chain" | "all";

interface InvokesOpts {
 noLParenGap?: boolean;
 compactFlags?: CompactFlagsMode;
 allowEscQuotes?: boolean;
 usedQuotesOnly?: boolean;
 quoteAware?: boolean;
 compactEndBnd?: boolean;
}

const invokes = (cmd: string, opts: InvokesOpts = {}) => {
 const noLParenGap = opts.noLParenGap ?? true;
 const compactFlags = opts.compactFlags ?? "none";
 const quoteAware = opts.quoteAware ?? true;
 const usedQuotesOnly = opts.usedQuotesOnly ?? false;
 const compactEndBnd = opts.compactEndBnd ?? false;
 const { base, flags } = splitSegForMatch(cmd);
 const t = base.trim();
 const baseIdx = cmd.toLowerCase().indexOf(base.toLowerCase());
 const afterBase = baseIdx >= 0 ? cmd.slice(baseIdx + base.length) : cmd;
 const unquotedGap = noLParenGap && !cmd.includes("(") ? "[^\\n;&|(]*" : "[^\\n;&|]*";
 const escQ = opts.allowEscQuotes ?? true;
 const quotedGap = quotedSegGap(cmd, !noLParenGap || cmd.includes("("), escQ, usedQuotesOnly, quoteAware);
 const segHasQuotedSep = hasQuotedSep(cmd);
 const endBnd = (f: string) => `${esc(f)}${compactEndBnd ? "\\b" : "(?![\\w-])"}`;
 const flagLookaheads = compactFlags === "chain" && quoteAware && flags.length >= 2
  ? Array.from({ length: Math.ceil(flags.length / 3) }, (_, k) =>
     `(?=${quotedGap}\\s${flags.slice(k * 3, k * 3 + 3).map(endBnd).join(`${unquotedGap}\\s`)})`,
    ).join("")
  : flags.map((f) => {
   const fIdx = afterBase.indexOf(f);
   let useQ = quoteAware;
   if (useQ) {
    if (compactFlags === "all") useQ = false;
    else if (compactFlags === "no-sep-seg") useQ = segHasQuotedSep;
    else if (compactFlags === "prefix") useQ = fIdx >= 0 ? /['"]/.test(afterBase.slice(0, fIdx)) : true;
   }
   return `(?=${useQ ? quotedGap : unquotedGap}\\s${endBnd(f)})`;
  }).join("");
 return `${cmdStartBnd(t)}${cmdRe(base)}${cmdEndBnd(t, compactEndBnd)}${flagLookaheads}`;
};

function isShellStep(x: { tool?: string; path?: string }): boolean {
 if (x.path) return false;
 if (!x.tool) return true;
 try {
  return new RegExp(`^(?:${x.tool})$`, "i").test("bash");
 } catch {
  return false;
 }
}

function leadingCommandWords(cmd: string): string[] {
 const { segs } = splitSegments(cmd);
 const words = tokenizeCommandWords(segs.find((x) => STATE_CHANGING.test(x)) ?? segs[0] ?? "");
 const out: string[] = [];
 for (const w of words) {
  if (w.startsWith("-") || out.length === 3) break;
  out.push(w.toLowerCase());
 }
 return out;
}

function nonFlagWords(cmd: string): string[] {
 const { segs } = splitSegments(cmd);
 const words = tokenizeCommandWords(segs.find((x) => STATE_CHANGING.test(x)) ?? segs[0] ?? "");
 return words.filter((w) => !w.startsWith("-")).map((w) => w.toLowerCase());
}

function hasTailPrefixOverlap(aWords: string[], bLeading: string[]): boolean {
 for (let start = 0; start < aWords.length; start++) {
  const n = Math.min(aWords.length - start, bLeading.length);
  if (n > 0 && aWords.slice(start, start + n).every((w, idx) => w === bLeading[idx])) return true;
 }
 return false;
}

function reqEnforcedByInvokes(cmd: string, req: string): boolean {
 const { base, flags } = splitSegForMatch(cmd);
 const baseTrim = base.trim().toLowerCase();
 const reqLower = req.toLowerCase();
 if (baseTrim === reqLower) return true;
 const baseWords = baseTrim.split(/\s+/).filter(Boolean);
 return baseWords.includes(reqLower) || flags.some((f) => f.toLowerCase() === reqLower);
}

function isQuotedIn(cmd: string, sub: string): boolean {
 const target = sub.trim().toLowerCase();
 if (!target) return false;
 let quote = "";
 let inQ = "";
 for (let i = 0; i < cmd.length; i++) {
  const ch = cmd[i]!;
  if (quote) {
   if (ch === "\\" && quote === '"' && i + 1 < cmd.length) {
    inQ += ch + cmd[i + 1]!;
    i++;
    continue;
   }
   if (ch === quote) {
    if (inQ.toLowerCase().includes(target)) return true;
    quote = "";
    inQ = "";
   } else {
    inQ += ch;
   }
  } else if (ch === '"' || ch === "'") {
   quote = ch;
   inQ = "";
  }
 }
 return quote !== "" && inQ.toLowerCase().includes(target);
}

function stripQuoted(cmd: string, stripDbl = true, stripSgl = true): string {
 let quote = "";
 let unquoted = "";
 for (let i = 0; i < cmd.length; i++) {
  const ch = cmd[i]!;
  if (quote) {
   if (ch === "\\" && quote === '"' && i + 1 < cmd.length) {
    i++;
    continue;
   }
   if (ch === quote) {
    quote = "";
    unquoted += "\0";
   }
  } else if ((ch === '"' && stripDbl) || (ch === "'" && stripSgl)) {
   quote = ch;
   unquoted += "\0";
  } else {
   unquoted += ch;
  }
 }
 return unquoted;
}

function isUnquotedIn(cmd: string, sub: string): boolean {
 const target = sub.trim().toLowerCase();
 if (!target) return false;
 return stripQuoted(cmd).toLowerCase().includes(target);
}

const SINGLE_PIPE_OP = /(?:^|\s)\|(?!\|)|(?<!\|)\|(?:\s|$)/;
const SINGLE_AMP_OP = /(?:^|\s)&(?!&)|(?<!&)&(?:\s|$)/;

interface SegWildOpts {
 quoteAware?: boolean;
 allowEscQuotes?: boolean;
 stopAtCore?: string;
 stopLParenCore?: string;
 cmdHasLParen?: boolean;
 openQuoteTail?: boolean;
 extraLit?: string;
}

function segWildFor(cond: string, opts: SegWildOpts = {}): string {
 const quoteAware = opts.quoteAware ?? false;
 const allowEscQuotes = opts.allowEscQuotes ?? true;
 const stopAtCore = opts.stopAtCore;
 const stopLParen = opts.stopLParenCore ?? stopAtCore;
 const allowLParen = Boolean(opts.cmdHasLParen || cond.includes("("));

 const hasNl = cond.includes("\n");
 const hasSemi = cond.includes(";");
 const hasOr = cond.includes("||");
 const hasPipe = SINGLE_PIPE_OP.test(cond);
 const hasAnd = cond.includes("&&");
 const hasAmp = SINGLE_AMP_OP.test(cond);
 const hasAnySep = hasNl || hasSemi || hasOr || hasPipe || hasAnd || hasAmp;
 const openDbl = '"[^"\\n]*?';
 const openTail = quoteAware && opts.openQuoteTail
  ? `(?:${openDbl}|'[^'\\n]*?)?`
  : "";

 if (!hasAnySep && !quoteAware) {
  if (!allowLParen) return "[^\\n;&|(]*?";
  if (stopLParen) return `(?:[^\\n;&|(]|\\((?!\\s*${stopLParen}))*?`;
  return "[^\\n;&|]*?";
 }

 let excl = "";
 if (!hasNl || stopAtCore) excl += "\\n";
 if (!hasSemi || stopAtCore) excl += ";";
 if (!(hasAmp && hasAnd) || stopAtCore) excl += "&";
 if (!(hasPipe && hasOr) || stopAtCore) excl += "|";
 if (quoteAware) excl += "\"'";
 if (stopLParen || !allowLParen) excl += "(";

 if (!excl) return "[\\s\\S]*?";

 const alts = [`[^${excl}]`];
 if (quoteAware) {
  alts.push(allowEscQuotes ? '"(?:[^"\\\\\\n]|\\\\.)*"' : '"[^"\\n]*"', "'[^'\\n]*'");
 }
 const sc = stopAtCore ? `\\s*${stopAtCore}` : "";
 if (hasPipe && hasOr) {
  if (stopAtCore) alts.push(`(?:\\|\\||(?<!\\|)\\|(?!\\|))(?!${sc})`);
 } else if (hasPipe) {
  alts.push(stopAtCore ? `(?<!\\|)\\|(?!\\||${sc})` : "(?<!\\|)\\|(?!\\|)");
 } else if (hasOr) {
  alts.push(stopAtCore ? `\\|\\|(?!${sc})` : "\\|\\|");
 }
 if (hasAmp && hasAnd) {
  if (stopAtCore) alts.push(`(?:&&|(?<!&)&(?!&))(?!${sc})`);
 } else if (hasAmp) {
  alts.push(stopAtCore ? `(?<!&)&(?!&|${sc})` : "(?<!&)&(?!&)");
 } else if (hasAnd) {
  alts.push(stopAtCore ? `&&(?!${sc})` : "&&");
 }
 if (hasSemi && stopAtCore) alts.push(`;(?!${sc})`);
 if (hasNl && stopAtCore) alts.push(`\\n(?!${sc})`);
 if (stopLParen && allowLParen) alts.push(`\\((?!\\s*${stopLParen})`);
 if (opts.extraLit) alts.push(opts.extraLit);

 const loop = alts.length === 1 ? `${alts[0]}*?` : `(?:${alts.join("|")})*?`;
 return `${loop}${openTail}`;
}

function unlessStopSeps(cond: string): string {
 const seps: string[] = [];
 if (cond.includes("\n")) seps.push("\\n");
 if (cond.includes(";")) seps.push(";");
 const hasOr = cond.includes("||");
 const hasPipe = SINGLE_PIPE_OP.test(cond);
 if (hasPipe && hasOr) seps.push("\\|\\|?");
 else if (hasPipe) seps.push("(?<!\\|)\\|(?!\\|)");
 else if (hasOr) seps.push("\\|\\|");
 const hasAnd = cond.includes("&&");
 const hasAmp = SINGLE_AMP_OP.test(cond);
 if (hasAmp && hasAnd) seps.push("&&?");
 else if (hasAmp) seps.push("(?<!&)&(?!&)");
 else if (hasAnd) seps.push("&&");
 if (seps.length === 0) return "";
 return seps.length === 1 ? seps[0]! : `(?:${seps.join("|")})`;
}

function sepRe(sep: string): string {
 if (sep === "|") return "\\|(?!\\|)";
 if (sep === "||") return "\\|\\|";
 if (sep === "\n") return "\\n";
 return esc(sep);
}

function alignReqToSegs(
 segs: string[],
 seps: string[],
 req: string,
): { start: number; reqSegs: string[] } | undefined {
 if (/^\s*[\n;&|]|[\n;&|]\s*$/.test(req)) return undefined;
 const { segs: reqSegs, seps: reqSeps } = splitSegments(req);
 if (reqSegs.length < 2 || reqSeps.length !== reqSegs.length - 1 || reqSegs.length > segs.length) return undefined;
 for (let start = 0; start <= segs.length - reqSegs.length; start++) {
  let ok = true;
  for (let k = 0; k < reqSeps.length; k++) {
   if (seps[start + k] !== reqSeps[k]) {
    ok = false;
    break;
   }
  }
  if (!ok) continue;
  for (let k = 0; k < reqSegs.length; k++) {
   if (!segs[start + k]!.toLowerCase().includes(reqSegs[k]!.toLowerCase())) {
    ok = false;
    break;
   }
  }
  if (ok) return { start, reqSegs };
 }
 return undefined;
}

function hasShellSepOp(s: string): boolean {
 return /[\n;]|&&|\|\||(?:^|\s)[|&]|[|&](?:\s|$)/.test(s);
}

function ownCmdSource(x: { command: string; requires?: string }): string {
 const req = x.requires?.trim();
 const cmdHasLParen = x.command.includes("(");
 const { segs, seps, segStarts } = splitSegments(x.command);
 const hasEscQ = /\\["']/.test(x.command) || /\\["']/.test(req ?? "");

 const tierList = (): InvokesOpts[] => [
  { noLParenGap: true, compactFlags: "none", allowEscQuotes: true, usedQuotesOnly: false, quoteAware: true, compactEndBnd: false },
  ...(!hasEscQ
   ? [{ noLParenGap: true, compactFlags: "none", allowEscQuotes: false, usedQuotesOnly: false, quoteAware: true, compactEndBnd: false } satisfies InvokesOpts]
   : []),
  { noLParenGap: true, compactFlags: "none", allowEscQuotes: hasEscQ, usedQuotesOnly: true, quoteAware: true, compactEndBnd: false },
  { noLParenGap: false, compactFlags: "none", allowEscQuotes: hasEscQ, usedQuotesOnly: true, quoteAware: true, compactEndBnd: false },
  { noLParenGap: true, compactFlags: "no-sep-seg", allowEscQuotes: hasEscQ, usedQuotesOnly: true, quoteAware: true, compactEndBnd: false },
  { noLParenGap: false, compactFlags: "no-sep-seg", allowEscQuotes: hasEscQ, usedQuotesOnly: true, quoteAware: true, compactEndBnd: false },
  { noLParenGap: true, compactFlags: "prefix", allowEscQuotes: hasEscQ, usedQuotesOnly: true, quoteAware: true, compactEndBnd: false },
  { noLParenGap: false, compactFlags: "prefix", allowEscQuotes: hasEscQ, usedQuotesOnly: true, quoteAware: true, compactEndBnd: false },
  { noLParenGap: true, compactFlags: "none", allowEscQuotes: hasEscQ, usedQuotesOnly: true, quoteAware: true, compactEndBnd: true },
  { noLParenGap: false, compactFlags: "none", allowEscQuotes: hasEscQ, usedQuotesOnly: true, quoteAware: true, compactEndBnd: true },
  { noLParenGap: true, compactFlags: "all", allowEscQuotes: hasEscQ, usedQuotesOnly: true, quoteAware: true, compactEndBnd: false },
  { noLParenGap: false, compactFlags: "all", allowEscQuotes: hasEscQ, usedQuotesOnly: true, quoteAware: true, compactEndBnd: false },
  { noLParenGap: true, compactFlags: "all", allowEscQuotes: hasEscQ, usedQuotesOnly: true, quoteAware: true, compactEndBnd: true },
  { noLParenGap: false, compactFlags: "all", allowEscQuotes: hasEscQ, usedQuotesOnly: true, quoteAware: true, compactEndBnd: true },
  { noLParenGap: false, compactFlags: "all", allowEscQuotes: hasEscQ, usedQuotesOnly: false, quoteAware: false, compactEndBnd: false },
  { noLParenGap: false, compactFlags: "all", allowEscQuotes: hasEscQ, usedQuotesOnly: false, quoteAware: false, compactEndBnd: true },
 ];

 const reqWildInfo = (seg: string, activeReq: string, opts: InvokesOpts, segBase: string) => {
  const quoteAware = opts.quoteAware ?? true;
  const quotedInSeg = isQuotedIn(seg, activeReq);
  const unquotedInSeg = isUnquotedIn(seg, activeReq);
  const strictlyQuoted = quotedInSeg && !unquotedInSeg;
  const inSeg = seg.toLowerCase().includes(activeReq.toLowerCase());
  const unquotedReq = /['"]/.test(activeReq) ? stripQuoted(activeReq) : activeReq;
  const hasSepOp = !strictlyQuoted && hasShellSepOp(unquotedReq);
  const wildCond = hasSepOp ? unquotedReq : "";
  const reqHasLParen = !strictlyQuoted && unquotedReq.includes("(");
  const openQuoteTail = quoteAware && (quotedInSeg || (!inSeg && !/^\s*-/.test(activeReq) && !hasSepOp));
  const wild = segWildFor(wildCond, {
   quoteAware,
   allowEscQuotes: (opts.allowEscQuotes ?? true) || /\\["']/.test(seg) || /\\["']/.test(activeReq),
   stopAtCore: segBase,
   cmdHasLParen: cmdHasLParen || reqHasLParen,
   openQuoteTail,
  });
  return { wild, wildCond, hasSepOp, reqHasLParen, unquotedReq };
 };

 if (segs.length <= 1) {
  const buildSingle = (opts: InvokesOpts) => {
   const core = invokes(x.command, opts);
   if (!req || reqEnforcedByInvokes(x.command, req)) return `${AT}${core}`;
   const baseCore = invokesBase(x.command, opts.compactEndBnd ?? false);
   const { wild } = reqWildInfo(x.command, req, opts, baseCore);
   return `${AT}(?=${core})(?=${wild}${escCond(req)})`;
  };
  const tiers = tierList();
  let pat = buildSingle(tiers[0]!);
  for (let t = 1; t < tiers.length && pat.length > 300; t++) {
   pat = buildSingle(tiers[t]!);
  }
  return pat;
 }

 const perSegReq = new Map<number, string>();
 let fallbackReqSegIdx = -1;
 let isFallback = false;
 if (req) {
  const reqUnq = /['"]/.test(req) ? stripQuoted(req) : req;
  const reqHasSep = hasShellSepOp(reqUnq);
  const aligned = reqHasSep && !isQuotedIn(x.command, req)
   ? alignReqToSegs(segs, seps, req)
   : undefined;
  if (aligned) {
   for (let k = 0; k < aligned.reqSegs.length; k++) {
    const segIdx = aligned.start + k;
    const rs = aligned.reqSegs[k]!;
    if (!reqEnforcedByInvokes(segs[segIdx]!, rs)) {
     perSegReq.set(segIdx, rs);
    }
   }
  } else {
   const reqLower = req.toLowerCase();
   const hitPos = x.command.toLowerCase().indexOf(reqLower);
   const firstSeg = segs.findIndex((s) => s.toLowerCase().includes(reqLower));
   if (firstSeg >= 0) {
    if (!reqEnforcedByInvokes(segs[firstSeg]!, req)) {
     perSegReq.set(firstSeg, req);
    }
   } else if (reqHasSep) {
    isFallback = true;
    if (hitPos >= 0) {
     fallbackReqSegIdx = 0;
     for (let j = 0; j < segStarts.length; j++) {
      if (segStarts[j]! <= hitPos) fallbackReqSegIdx = j;
     }
    } else if (/^\s*(?:&&|\|\||[\n;&|])/.test(req)) {
     fallbackReqSegIdx = segs.length - 1;
    } else {
     const scIdx = segs.findIndex((s) => STATE_CHANGING.test(s));
     fallbackReqSegIdx = scIdx >= 0 ? scIdx : segs.length - 1;
    }
   } else {
    isFallback = true;
    const scIdx = segs.findIndex((s) => STATE_CHANGING.test(s));
    fallbackReqSegIdx = scIdx >= 0 ? scIdx : segs.length - 1;
   }
  }
 }

 const buildMulti = (opts: InvokesOpts): string => {
  const noLParenGap = opts.noLParenGap ?? true;
  const allowEscQuotes = opts.allowEscQuotes ?? true;
  const usedQuotesOnly = opts.usedQuotesOnly ?? false;
  const quoteAware = opts.quoteAware ?? true;
  const compactEndBnd = opts.compactEndBnd ?? false;
  const gapUnq = noLParenGap && !cmdHasLParen ? "[^\\n;&|(]*" : "[^\\n;&|]*";
  const parts: string[] = [];
  let prevInfo: { activeReq: string; unquotedReq: string; wildCond: string; hasSepOp: boolean; reqHasLParen: boolean; segBase: string } | undefined;

  for (let j = 0; j < segs.length; j++) {
   const seg = segs[j]!;
   const segEscQ = allowEscQuotes || /\\["']/.test(seg);
   const segCore = invokes(seg, { ...opts, allowEscQuotes: segEscQ });
   const segBase = invokesBase(seg, compactEndBnd);
   const activeReq = perSegReq.get(j) ?? (isFallback && j === fallbackReqSegIdx ? req : undefined);

   let segPat = segCore;
   let curInfo: { activeReq: string; unquotedReq: string; wildCond: string; hasSepOp: boolean; reqHasLParen: boolean; segBase: string } | undefined;
   if (activeReq) {
    const info = reqWildInfo(seg, activeReq, opts, segBase);
    curInfo = { activeReq, unquotedReq: info.unquotedReq, wildCond: info.wildCond, hasSepOp: info.hasSepOp, reqHasLParen: info.reqHasLParen, segBase };
    if (j === segs.length - 1) {
     segPat = `(?=${segCore})(?=${info.wild}${escCond(activeReq)})`;
    } else if (info.hasSepOp || cmdHasLParen || info.reqHasLParen) {
     segPat = `(?=${segBase})(?=${info.wild}${escCond(activeReq)})${segCore}`;
    } else {
     segPat = `(?=${info.wild}${escCond(activeReq)})${segCore}`;
    }
   }

   if (j === 0) {
    parts.push(segPat);
   } else {
    const prev = segs[j - 1]!;
    const prevEscQ = allowEscQuotes || /\\["']/.test(prev);
    let gap: string;
    if (prevInfo?.hasSepOp) {
     const testReq = quoteAware ? prevInfo.unquotedReq : prevInfo.activeReq;
     const needNlLit = !prevInfo.wildCond.includes("\n") && testReq.includes("\n");
     const needSemiLit = !prevInfo.wildCond.includes(";") && testReq.includes(";");
     const needOrLit = !prevInfo.wildCond.includes("||") && testReq.includes("||");
     const needPipeLit = !SINGLE_PIPE_OP.test(prevInfo.wildCond) && /(?<!\|)\|(?!\|)/.test(testReq);
     const needAndLit = !prevInfo.wildCond.includes("&&") && testReq.includes("&&");
     const needAmpLit = !SINGLE_AMP_OP.test(prevInfo.wildCond) && /(?<!&)&(?!&)/.test(testReq);
     const needLParenLit = !(cmdHasLParen || prevInfo.reqHasLParen) && testReq.includes("(");
     const extraLit = needNlLit || needSemiLit || needOrLit || needPipeLit || needAndLit || needAmpLit || needLParenLit
      ? escCond(prevInfo.activeReq)
      : "";
     gap = segWildFor(prevInfo.wildCond, {
      quoteAware,
      allowEscQuotes: prevEscQ,
      stopAtCore: prevInfo.segBase,
      cmdHasLParen: cmdHasLParen || prevInfo.reqHasLParen,
      extraLit,
     });
    } else {
     const handlesDbl = quoteAware && (!usedQuotesOnly || prev.includes('"'));
     const handlesSgl = quoteAware && (!usedQuotesOnly || prev.includes("'"));
     const allowGapLParen = !noLParenGap || cmdHasLParen;
     const remReq = prevInfo
      ? (handlesDbl && handlesSgl
       ? prevInfo.unquotedReq
       : !handlesDbl && !handlesSgl
        ? prevInfo.activeReq
        : stripQuoted(prevInfo.activeReq, handlesDbl, handlesSgl))
      : "";
     const blockedRe = allowGapLParen ? /[\n;&|]/ : /[\n;&|(]/;
     const extraLit = prevInfo && !prevInfo.hasSepOp && blockedRe.test(remReq)
      ? escCond(prevInfo.activeReq)
      : "";
     gap = quoteAware
      ? (usedQuotesOnly && !/['"]/.test(prev) && !extraLit
       ? gapUnq
       : quotedSegGap(prev, allowGapLParen, prevEscQ, usedQuotesOnly, true, extraLit))
      : (extraLit ? quotedSegGap(prev, allowGapLParen, prevEscQ, usedQuotesOnly, false, extraLit) : gapUnq);
    }
    const joiner = `${gap}${sepRe(seps[j - 1]!)}\\s*`;
    parts.push(`${joiner}${segPat}`);
   }
   prevInfo = curInfo;
  }
  return `${AT}${parts.join("")}`;
 };

 const tiers = tierList();
 let pat = buildMulti(tiers[0]!);
 for (let t = 1; t < tiers.length && pat.length > 300; t++) {
  pat = buildMulti(tiers[t]!);
 }
 return pat;
}

function canonicalCmd(x: { command: string; requires?: string }): string {
 const req = x.requires?.trim();
 return req && !x.command.includes(req) ? `${x.command} ${req}`.trim() : x.command;
}

function commandsOverlap(
 a: { command: string; requires?: string },
 b: { command: string; requires?: string },
): boolean {
 const wa = leadingCommandWords(a.command);
 const wb = leadingCommandWords(b.command);
 if (wa.length === 0 || wb.length === 0) return true;
 const n = Math.min(wa.length, wb.length);
 if (wa.slice(0, n).every((w, idx) => w === wb[idx])) return true;
 const nfa = nonFlagWords(a.command);
 const nfb = nonFlagWords(b.command);
 if (hasTailPrefixOverlap(nfa, wb) || hasTailPrefixOverlap(nfb, wa)) return true;
 try {
  const canA = canonicalCmd(a);
  const canB = canonicalCmd(b);
  const reWa = new RegExp(`\\b${wa.map(esc).join("\\s+")}\\b`, "i");
  const reWb = new RegExp(`\\b${wb.map(esc).join("\\s+")}\\b`, "i");
  const reInvA = new RegExp(invokes(a.command), "i");
  const reInvB = new RegExp(invokes(b.command), "i");
  const reA = new RegExp(ownCmdSource(a), "i");
  const reB = new RegExp(ownCmdSource(b), "i");
  return (
   reWa.test(canB) ||
   reWb.test(canA) ||
   reInvA.test(canB) ||
   reInvB.test(canA) ||
   reA.test(canB) ||
   reB.test(canA)
  );
 } catch {
  return true;
 }
}

const footer = (name: string, sha: string, bodyTokens: number) =>
 `<!-- reflex: compiled skill=${name.replace(/[^A-Za-z0-9._-]/g, "-")} sha256=${sha} body-tokens=${bodyTokens} -->`;

export interface LowerOptions {
 bodyTokens?: number;
 profile?: SkillProfile;
 description?: string;
 emitThinPointer?: boolean;
 pointerBudgetChars?: number;
}

export interface Lowered {
 files: Record<string, string>;
 thinPointer?: string;
 sourceLines?: Record<string, Record<string, [number, number]>>;
}

function citeSpan(cites: number[], fallback: [number, number] = [1, 1]): [number, number] {
 if (cites.length === 0) return fallback;
 return [Math.min(...cites), Math.max(...cites)];
}

function estimateBodyTokens(ir: IR, options?: LowerOptions): number {
 if (options?.bodyTokens !== undefined && Number.isSafeInteger(options.bodyTokens) && options.bodyTokens >= 0) {
  return options.bodyTokens;
 }
 const chars = ir.steps.map((s) => s.body).join(" ").length + ir.done.body.length + ir.blocks.map((b) => b.body).join(" ").length + ir.residual.join(" ").length;
 return Math.max(1, Math.ceil(chars / 4));
}

function renderThinPointer(
 name: string,
 description: string,
 sha: string,
 bodyTokens: number,
 state: ReflexState,
 scope: "project" | "user" | "pack",
 id: string,
 hasFlow: boolean,
 ir: IR,
 budgetChars: number,
): string {
 const desc = description || `${name} workflow.`;
 const fm = ["---", `name: ${name}`, `description: ${desc}`, "---"].join("\n");
 const header = `# ${name}\n\nCompiled Reflex ${hasFlow ? `pack \`${scope}/${id}\`` : `rules for \`${name}\``} (state: \`${state}\`).`;
 const prov = footer(name, sha, bodyTokens);
 const residualLines = ir.residual
  .filter((l) => !machinePathProblem(l) && scrub(l) === l)
  .map((l) => `- ${l}`);
 const selected: string[] = [];
 const renderWith = (items: string[]) => {
  const sec = items.length > 0 ? `\n\n## Residual\n${items.join("\n")}` : "";
  return `${fm}\n\n${header}${sec}\n\n${prov}\n`;
 };
 for (const item of residualLines) {
  const cand = renderWith([...selected, item]);
  const bodyLen = cand.slice(fm.length + 2).length;
  if (bodyLen <= budgetChars) selected.push(item);
 }
 return renderWith(selected);
}

function buildFlowFile(
 steps: (IR["steps"][number] & { extra: string[]; key: string; fact: string })[],
 ir: IR,
 startLine: string,
 state: ReflexState,
 profile: SkillProfile,
 name: string,
 sha: string,
 bodyTokens: number,
 _scope: "project" | "user" | "pack",
 runChild?: string,
): { text: string; stepLines: Record<string, [number, number]> } {
 const stepLines: Record<string, [number, number]> = {};
 const lines: string[] = ["---", "flow: 1", startLine];
 if (profile.freshness === "ttl") lines.push(`ttl: ${profile.ttl ?? "4t"}`);
 if (state === "shadow") lines.push("state: shadow");

 const lf = ir.loop ? steps.findIndex((x) => x.name === ir.loop!.from) : -1;
 const lt = ir.loop ? steps.findIndex((x) => x.name === ir.loop!.to) : -1;
 const looped = lf >= 0 && lt > lf;
 const inLoop = (i: number) => looped && i >= lf && i <= lt;
 const hasSourceStep = profile.factStrategy === "source" && steps.some((s) => s.readOnly && s.source && !s.redGreen);

 lines.push("---", "## facts");
 if (hasSourceStep) lines.push("from: tool~^bash$");
 for (let i = 0; i < steps.length; i++) {
  const s = steps[i]!;
  if (s.redGreen) lines.push(`${s.fact}: red | green`);
  else if (profile.factStrategy === "source" && s.readOnly && s.source && !s.redGreen) lines.push(`${s.fact}: ok`);
  else lines.push(`${s.fact}: ${inLoop(i) ? "yes | no" : "yes"}`);
 }
 if (looped) lines.push("exit: yes");
 lines.push("");

 const last = steps.at(-1)!;
 const doneFactVal = last.redGreen ? "green" : (profile.factStrategy === "source" && last.readOnly && last.source && !last.redGreen) ? "ok" : "yes";
 const doneSpan = citeSpan(ir.done.cites, citeSpan(last.cites));
 stepLines["done"] = doneSpan;
 lines.push("## done", `when: ${looped && lt === steps.length - 1 ? "exit=yes" : `${last.fact}=${doneFactVal}`}`, "terminal: done", clip(ir.done.body, 400), "");

 const childFact = runChild ? runChild.split("/").pop()! : undefined;

 for (let i = steps.length - 1; i >= 0; i--) {
  const s = steps[i]!;
  const isSourceRead = profile.factStrategy === "source" && Boolean(s.readOnly && s.source && !s.redGreen);
  const prev = i === 0 ? undefined : steps[i - 1]!;
  const prevDoneVal = prev?.redGreen ? "green" : (prev && profile.factStrategy === "source" && prev.readOnly && prev.source && !prev.redGreen) ? "ok" : "yes";

  const whenParts: string[] = [];
  if (i === 0 && childFact) whenParts.push(`${childFact}=done`);
  if (looped && i === lf) {
   if (prev) whenParts.push(`${prev.fact}=${prevDoneVal}`);
   whenParts.push("exit=?");
  } else if (looped && i === lt + 1) {
   whenParts.push("exit=yes");
  } else if (i === 0) {
   whenParts.push(s.redGreen ? `${s.fact}=?|red` : `${s.fact}=?`);
  } else {
   whenParts.push(`${prev!.fact}=${prevDoneVal}`);
   if (s.redGreen) whenParts.push(`${s.fact}=?|red`);
  }
  const when = whenParts.join(", ");

  let actLine: string;
  if (s.tool && s.path) {
   actLine = `tool~^(?:${s.tool})$,path~${s.path}`;
  } else if (s.path) {
   actLine = `tool~^(?:edit|write|ast_edit|Edit|Write)$,path~${s.path}`;
  } else if (s.tool && (!s.command.trim() || !isShellStep(s))) {
   actLine = `tool~^(?:${s.tool})$`;
  } else {
   const earlierChecks = [
    ...steps.slice(0, i + 1).flatMap((e) => e.extra),
    ...steps.filter((e) => e.idempotent && e !== s && isShellStep(e)).map((e) => e.command),
   ]
    .filter((c) => c.trim() !== "")
    .map((c) => splitSegForMatch(c).base)
    .filter(Boolean);
   const baseCmd = splitSegForMatch(s.command).base;
   const admitCmds = (s.admit ?? []).filter((c) => c.trim() !== "").map((c) => splitSegForMatch(c).base).filter(Boolean);
   const alts = [baseCmd, ...earlierChecks, ...admitCmds].filter(Boolean);
   const exitCheck = looped && inLoop(i) && steps[lt + 1]?.idempotent && isShellStep(steps[lt + 1]!) && steps[lt + 1]!.command.trim() !== "" ? steps[lt + 1] : undefined;
   if (exitCheck) {
    const exitCmd = splitSegForMatch(exitCheck.command).base;
    if (exitCmd) alts.push(exitCmd);
   }
   const uniqueAlts = [...new Set(alts)];
   const allWordEnd = uniqueAlts.every((a) => /\w$/.test(a.trim()));
   const buildAct = (compactBnd: boolean) => {
    const bnd = compactBnd ? "\\b" : "(?![\\w-])";
    return allWordEnd
     ? `command~${AT}(?:${uniqueAlts.map(cmdRe).join("|")})${bnd}`
     : uniqueAlts.length === 1
      ? `command~${AT}(?:${cmdRe(uniqueAlts[0]!)})${cmdEndBnd(uniqueAlts[0]!, compactBnd)}`
      : `command~${AT}(?:${uniqueAlts.map((a) => `${cmdRe(a)}${cmdEndBnd(a, compactBnd)}`).join("|")})`;
   };
   let cmdPart = buildAct(false);
   if (cmdPart.length - "command~".length > 300) cmdPart = buildAct(true);
   actLine = s.tool ? `tool~^(?:${s.tool})$,${cmdPart}` : cmdPart;
  }

  const base = splitCommand(s.command).base;
  const body = (s.body.includes(base) || s.tool || s.path) ? s.body : `${s.body.trim()} (Command: \`${s.command}\` with the arguments above.)`;
  stepLines[s.key] = citeSpan(s.cites, doneSpan);

  if (isSourceRead) {
   lines.push(
    `## ${s.key}`,
    `when: ${when}`,
    `read: ${actLine}`,
    `source: ${s.source}`,
    `sets: ${s.fact}`,
    ...(profile.freshness === "ttl" ? [`recap: ${clip(body, 115)}`] : []),
    clip(body, 400),
    "",
   );
   continue;
  }

  const own = (x: typeof s) => {
   if (x.tool && x.path) return `tool~^(?:${x.tool})$,path~${x.path}`;
   if (x.path) return `tool~^(?:edit|write|ast_edit|Edit|Write)$,path~${x.path}`;
   if (x.tool && (!x.command.trim() || !isShellStep(x))) return `tool~^(?:${x.tool})$`;
   const cmdMatcher = `command~${ownCmdSource(x)}`;
   return x.tool ? `tool~^(?:${x.tool})$,${cmdMatcher}` : cmdMatcher;
  };
  const conds = [own(s)];
  if (s.success) conds.push(`text~${escCond(s.success)}`);

  const oks: string[] = [];
  const fails: string[] = [];
  const isSourceStep = (x: typeof s) => profile.factStrategy === "source" && Boolean(x.readOnly && x.source && !x.redGreen);
  const exitCheck = looped && inLoop(i) && steps[lt + 1]?.idempotent && isShellStep(steps[lt + 1]!) && steps[lt + 1]!.command.trim() !== "" ? steps[lt + 1] : undefined;
  const canStartChain = !s.redGreen && isShellStep(s) && s.command.trim() !== "";
  const maxChainEnd = !canStartChain ? i : !looped ? steps.length - 1 : i < lf ? lf - 1 : inLoop(i) ? lt - 1 : steps.length - 1;
  let chainEnd = i;
  for (let k = i + 1; k <= maxChainEnd; k++) {
   const next = steps[k]!;
   if (next.redGreen || isSourceStep(next) || next.success || !isShellStep(next) || !next.command.trim()) break;
   if (steps.slice(i, k).some((prev) => commandsOverlap(prev, next))) break;
   chainEnd = k;
  }
  if (looped && i === lf) oks.push(`ok: ${[...conds, `text~${escCond(ir.loop!.until)}`].join(", ")} => exit=yes`);
  if (exitCheck) oks.push(`ok: ${[own(exitCheck), ...(exitCheck.success ? [`text~${escCond(exitCheck.success)}`] : [])].join(", ")} => exit=yes, ${exitCheck.fact}=yes`);
  for (let k = chainEnd; k > i; k--) {
   const chain = steps.slice(i + 1, k + 1);
   oks.push(`ok: ${[...conds, ...chain.map(own)].join(", ")} => ${[s, ...chain].map((x) => `${x.fact}=yes`).join(", ")}`);
  }
  if (looped && i === lt) {
   oks.push(`ok: ${conds.join(", ")} => ${steps.slice(lf, lt + 1).map((x) => `${x.fact}=no`).join(", ")}`);
  } else if (s.redGreen) {
   oks.push(`ok: ${conds.join(", ")} => ${s.fact}=green`);
   const failConds = [own(s), ...(s.fail ? [`text~${escCond(s.fail)}`] : [])];
   fails.push(`fail: ${failConds.join(", ")} => ${s.fact}=red`);
  } else {
   oks.push(`ok: ${conds.join(", ")} => ${s.fact}=yes`);
  }

  lines.push(
   `## ${s.key}`,
   `when: ${when}`,
   `act: ${actLine}`,
   ...oks,
   ...fails,
   ...(profile.freshness === "ttl" ? [`recap: ${clip(body, 115)}`] : []),
   clip(body, 400),
   "",
  );
 }

 if (runChild) {
  const childStepName = "run-prep";
  stepLines[childStepName] = doneSpan;
  lines.push(`## ${childStepName}`, `when: ${childFact}=?`, `run: ${runChild}`, clip(`Run subroutine ${runChild}.`, 400), "");
 }

 lines.push(footer(name, sha, bodyTokens));
 return { text: lines.join("\n") + "\n", stepLines };
}

function loweredFlowId(normalizedName: string): string {
 return (/^[a-z]/.test(normalizedName) ? normalizedName : `s-${normalizedName}`).slice(0, 42).replace(/-+$/, "") || "skill";
}

const loweredStepKey = (name: string, position: number) => `s${position + 1}-${slug(name)}`.slice(0, 40);

function hasDirector(ir: IR, profile: SkillProfile, stepCount: number): boolean {
 return (profile.director === true || profile.bricks?.includes("director") === true) && stepCount >= 2 && !ir.loop;
}

function generatedFlowScopes(ir: IR, name: string, scope: string, profile: SkillProfile): Set<string> {
 const refs = new Set<string>();
 const keys = [...stepKeys(ir)];
 if (keys.length === 0 || profile.posture === "advisory") return refs;
 const root = `flow:${scope}/${loweredFlowId(slug(name))}`;
 refs.add(root);
 if (!hasDirector(ir, profile, keys.length)) {
  for (const [step] of keys) refs.add(`${root}#${step}`);
  return refs;
 }
 const splitAt = Math.floor(keys.length / 2);
 refs.add(`${root}-child`);
 refs.add(`${root}#run-prep`);
 keys.forEach(([step, index], i) => {
  if (i < splitAt) refs.add(`${root}-child#${step}`);
  else refs.add(`${root}#${loweredStepKey(ir.steps[index]!.name, i - splitAt)}`);
 });
 return refs;
}

export function lower(ir: IR, name: string, sha: string, state: "active" | "shadow", options?: LowerOptions): Lowered {
 const rawId = slug(name);
 const id = loweredFlowId(rawId);
 const profile: SkillProfile = { ...DEFAULT_PROFILE, ...(ir.profile ?? {}), ...(options?.profile ?? {}) };
 const scope = profile.scope ?? "pack";
 const posture = profile.posture ?? "shadow-guided";
 const bodyTokens = estimateBodyTokens(ir, options);
 const budgetChars = options?.pointerBudgetChars ?? profile.pointerBudgetChars ?? 1200;
 const prov = footer(name, sha, bodyTokens);

 const folded: (IR["steps"][number] & { extra: string[] })[] = [];
 let carry: { body: string; cmds: string[] } = { body: "", cmds: [] };
 for (const s of ir.steps) {
  if (((s.mayFail && !s.redGreen) || s.enforce === false) && s !== ir.steps.at(-1)) {
   carry = { body: `${carry.body}${s.body} `, cmds: [...carry.cmds, ...(s.command.trim() ? [s.command] : [])] };
   continue;
  }
  folded.push({ ...s, body: carry.body + s.body, extra: carry.cmds });
  carry = { body: "", cmds: [] };
 }
 const steps = folded.map((s, i) => ({ ...s, idempotent: s.idempotent, key: loweredStepKey(s.name, i), fact: `s${i + 1}` }));
 const trig = ir.trigger.map((w) => w.trim().toLowerCase()).filter(Boolean).map((w) => cmdRe(w));
 const triggerRegex = `text~\\b(?:${trig.length > 0 ? trig.join("|") : cmdRe(rawId)})\\b`;

 const files: Record<string, string> = {};
 const sourceLines: Record<string, Record<string, [number, number]>> = {};
 const fm = (k: string[]) => ["---", ...k, ...(state === "shadow" ? ["state: shadow"] : []), "---"].join("\n");

 const emitFlow = steps.length > 0 && posture !== "advisory";
 const useDirector = emitFlow && hasDirector(ir, profile, steps.length);

 let primaryFlowId = id;
 let firstStepKey = steps[0]?.key;

 if (emitFlow) {
  if (useDirector) {
   const splitAt = Math.max(1, Math.floor(steps.length / 2));
   const childRaw = steps.slice(0, splitAt).map((s, i) => ({ ...s, fact: `c${i + 1}` }));
   const rootRaw = steps.slice(splitAt).map((s, i) => ({ ...s, fact: `s${i + 1}`, key: loweredStepKey(s.name, i) }));
   const childId = `${id}-child`;
   const childBuilt = buildFlowFile(childRaw, { ...ir, loop: undefined }, "start: parent", state, profile, name, sha, bodyTokens, scope);
   const rootBuilt = buildFlowFile(rootRaw, { ...ir, loop: undefined }, `start: prompt ${triggerRegex}`, state, profile, name, sha, bodyTokens, scope, `${scope}/${childId}`);
   files[`${childId}.md`] = childBuilt.text;
   files[`${id}.md`] = rootBuilt.text;
   sourceLines[`${childId}.md`] = childBuilt.stepLines;
   sourceLines[`${id}.md`] = rootBuilt.stepLines;
   primaryFlowId = id;
   firstStepKey = rootRaw[0]?.key;
  } else {
   const built = buildFlowFile(steps, ir, `start: prompt ${triggerRegex}`, state, profile, name, sha, bodyTokens, scope);
   files[`${id}.md`] = built.text;
   sourceLines[`${id}.md`] = built.stepLines;
  }
 } else {
  const summaryParts = [ir.done.body, ...ir.residual.slice(0, 2)].filter(Boolean).join(" ");
  const ruleFile = `prompt-01-${id}.md`;
  files[ruleFile] = `${fm(["on: prompt", `match: ${triggerRegex}`, "do: inject", "once: session"])}\n${clip(summaryParts || `Follow ${name} guidelines.`, 400)}\n${prov}\n`;
  sourceLines[ruleFile] = { rule: citeSpan(ir.done.cites) };
 }

 // Blocks / guards
 if (posture !== "advisory") {
  const scopeFlowWhen = (explicitWhen?: string) => {
   if (explicitWhen) return explicitWhen;
   if (emitFlow && (posture === "strict" || profile.bricks?.includes("when-flow"))) {
    return `flow:${scope}/${primaryFlowId}`;
   }
   return undefined;
  };

  ir.blocks.forEach((b, i) => {
   if (b.enabled === false) return;
   let m = "";
   if (b.path) {
    const pathPat = b.unless && !b.command
     ? (b.path.startsWith("^") && !b.path.includes("|")
      ? `^(?!.*${escCond(b.unless)})(?:${b.path})`
      : `^(?!.*${escCond(b.unless)})[\\s\\S]*?(?:${b.path})`)
     : b.path;
    const toolPat = b.tool ?? "edit|write|ast_edit|Edit|Write";
    m = `tool~^(?:${toolPat})$,path~${pathPat}`;
   } else if (!b.command && b.tool) {
    m = b.unless
     ? `tool~^(?!.*${escCond(b.unless)})(?:${b.tool})$`
     : `tool~^(?:${b.tool})$`;
   }
   if (b.command || (!b.path && !b.tool)) {
    const bCmd = b.command.trim();
    const core = `${cmdStartBnd(bCmd)}${cmdRe(bCmd)}${cmdEndBnd(bCmd)}`;
    let cmdM: string;
    if (b.unless) {
     const unquotedUnless = /['"]/.test(b.unless) ? stripQuoted(b.unless) : b.unless;
     const unlessCond = hasShellSepOp(unquotedUnless) ? unquotedUnless : "";
     const stopSeps = unlessStopSeps(unlessCond);
     const makeUnless = (allowEscQuotes: boolean, quoteAware = true, compactEndBnd = false) => {
      const c = `${cmdStartBnd(bCmd)}${cmdRe(bCmd)}${cmdEndBnd(bCmd, compactEndBnd)}`;
      const wild = segWildFor(unlessCond, {
       quoteAware,
       allowEscQuotes,
       stopLParenCore: c,
       cmdHasLParen: bCmd.includes("(") || unquotedUnless.includes("("),
       openQuoteTail: !/^\s*-/.test(b.unless!) && !unlessCond,
      });
      const stopC = stopSeps.includes("\\n") ? c.replace(/\\s\+/g, "[ \\t]+") : c;
      const stopClause = stopSeps ? `(?:${escCond(b.unless!)}|${stopSeps.includes("\\n") ? `${stopSeps}[ \\t]*` : `${stopSeps}\\s*`}${stopC})` : escCond(b.unless!);
      return `command~${AT}(?=${c})(?!${wild}${stopClause})`;
     };
     cmdM = makeUnless(true, true, false);
     if (cmdM.length - "command~".length > 300) cmdM = makeUnless(false, true, false);
     if (cmdM.length - "command~".length > 300) cmdM = makeUnless(false, true, true);
     if (cmdM.length - "command~".length > 300) cmdM = makeUnless(false, false, true);
    } else {
     cmdM = `command~${AT}${core}`;
    }
    m = m ? `${m},${cmdM}` : (b.tool ? `tool~^(?:${b.tool})$,${cmdM}` : cmdM);
   }
   const whenClause = scopeFlowWhen(b.when);
   const header = ["on: tool", `match: ${m}`, ...(whenClause ? [`when: ${whenClause}`] : []), `do: ${b.action ?? "block"}`];
   const fName = `block-${String(i + 1).padStart(2, "0")}-${slug(b.command || b.path || b.tool || "guard")}.md`;
   files[fName] = `${fm(header)}\n${clip(b.body, 400)}\n${prov}\n`;
   sourceLines[fName] = { rule: citeSpan(b.cites) };
  });

  const strictGateStep = useDirector ? "run-prep" : firstStepKey;
  if (emitFlow && posture === "strict" && steps.length >= 2 && strictGateStep) {
   const finalStep = steps.at(-1)!;
   const finalBase = splitCommand(finalStep.command).base;
   const hasUnconditionalFinalBlock = ir.blocks.some(
    (b) =>
     b.enabled !== false &&
     (b.action ?? "block") === "block" &&
     !b.unless &&
     !b.when &&
     !b.path &&
     isShellStep(b) &&
     (b.command === finalStep.command || (finalBase !== "" && b.command.trim() === finalBase)),
   );
   if (STATE_CHANGING.test(finalStep.command) && !hasUnconditionalFinalBlock) {
    const fName = `block-strict-${slug(finalBase)}.md`;
    const body = clip(`Complete prior steps before running \`${finalBase}\`.`, 400);
    files[fName] = `${fm(["on: tool", `match: tool~^(?:bash|Bash)$,command~${AT}${cmdRe(finalBase)}${cmdEndBnd(finalBase)}`, `when: flow:${scope}/${primaryFlowId}#${strictGateStep}`, "do: block"])}\n${body}\n${prov}\n`;
    sourceLines[fName] = { rule: citeSpan(finalStep.cites) };
   }
  }
 }

 // Moments -> result-NN inject rules
 ir.moments.forEach((m, i) => {
  const fName = `result-${String(i + 1).padStart(2, "0")}-${slug(m.output)}.md`;
  files[fName] = `${fm(["on: result", `match: text~${escCond(m.output)}`, "do: inject", "once: session"])}\n${clip(m.body, 400)}\n${prov}\n`;
  sourceLines[fName] = { rule: citeSpan(m.cites) };
 });

 // Explicit <!-- reflex:rule ... --> directives
 (ir.directiveRules ?? []).forEach((r: SkillDirectiveRule, i: number) => {
  const fName = `rule-${String(i + 1).padStart(2, "0")}-${r.on}.md`;
  const header = [
   `on: ${r.on}`,
   `match: ${r.match}`,
   ...(r.when ? [`when: ${r.when}`] : []),
   `do: ${r.do}`,
   ...(r.once ? [`once: ${r.once}`] : []),
  ];
  files[fName] = `${fm(header)}\n${clip(r.body, 400)}\n${prov}\n`;
  sourceLines[fName] = { rule: [r.line, r.line] };
 });

 // Subagent policy bricks
 if (posture !== "advisory" && profile.subagent !== "none") {
  let subTargetFlow = emitFlow ? (useDirector ? `${scope}/${primaryFlowId}-child` : `${scope}/${primaryFlowId}`) : undefined;
  if (profile.subagent === "verify-rail") {
   const subId = `${id}-sub`;
   subTargetFlow = `${scope}/${subId}`;
   const subFlow = [
    "---",
    "flow: 1",
    "start: tool tool~^(?:edit|write|ast_edit|Edit|Write)$",
    "when: sub",
    ...(state === "shadow" ? ["state: shadow"] : []),
    "---",
    "## facts",
    "checked: ok | bad",
    "",
    "## fin",
    "when: checked=ok",
    "terminal: done",
    "Subagent verification rail satisfied.",
    "",
    "## check",
    "when: checked=?|bad",
    "act: tool~^(?:bash|Bash)$,command~(?:^|[\\n;&|(]\\s*)(?:(?:pnpm|npm|bun)\\s+(?:test|typecheck|check)|pytest|vitest|cargo\\s+test|go\\s+test)\\b",
    "ok: => checked=ok",
    "fail: => checked=bad",
    "recap: Run targeted tests or typecheck after subagent edits.",
    "Subagent verification rail: run tests or typecheck and pass before finishing.",
    "",
    prov,
    "",
   ].join("\n");
   files[`${subId}.md`] = subFlow;
   sourceLines[`${subId}.md`] = { fin: [1, 1], check: [1, 1] };
  } else if (profile.subagent === "read-only") {
   const roRule = "subagent-read-only.md";
   files[roRule] = `${fm(["on: tool", "match: tool~^(?:edit|write|ast_edit|Edit|Write|bash|Bash)$", "when: sub", "do: block"])}\nSubagent is read-only under this skill policy. Use read tools instead of Bash.\n${prov}\n`;
   sourceLines[roRule] = { rule: [1, 1] };
  }

  if (profile.subagent !== "inherit" || subTargetFlow !== undefined) {
   const bindLine = profile.subagent === "read-only"
    ? "reflex-bind: write=none"
    : `reflex-bind: flow=${subTargetFlow}`;
   const injName = "inject-subagent-bind.md";
   const injHeader = [
    "on: tool",
    "match: tool~^(?:task|Task|agent|Agent)$",
    ...(emitFlow ? [`when: flow:${scope}/${primaryFlowId}`] : []),
    "do: inject",
    "once: session",
   ];
   files[injName] = `${fm(injHeader)}\nInclude \`${bindLine}\` in subagent dispatches.\n${prov}\n`;
   sourceLines[injName] = { rule: [1, 1] };
  }
 }

 const emitPointer = options?.emitThinPointer ?? (options?.description !== undefined || options?.profile !== undefined || ir.profile !== undefined);
 const thinPointer = emitPointer
  ? renderThinPointer(name, options?.description ?? `${name} skill.`, sha, bodyTokens, state, scope, id, emitFlow, ir, budgetChars)
  : undefined;

 return { files, ...(thinPointer !== undefined ? { thinPointer } : {}), sourceLines };
}

// --- 4. gate (deterministic) ------------------------------------------------------------------
export interface GateResult {
 admitted: boolean;
 problems: string[];
 coverage: { lines: number; cited: number; residual: number };
}

export interface GateOptions {
 thinPointer?: string;
 skillText?: string;
 directiveLines?: Set<number>;
 expectedState?: ReflexState;
 scope?: "project" | "user" | "pack";
 pointerBudgetChars?: number;
}

/** Admission: files parse and check, bodies fit, no machine paths/secrets, lintText clean, and every literal is cited verbatim. */
export function gate(ir: IR, units: Unit[], files: Record<string, string>, options?: GateOptions): GateResult {
 const problems: string[] = [];
 const effectiveUnits = stripNonDirectiveHtmlComments(units);
 if (effectiveUnits.length === 0) {
  problems.push("skill body is empty");
 }
 const scope = options?.scope ?? ir.profile?.scope ?? "pack";
 const parsedDirectives = parseDirectives(options?.skillText ?? units.map((u) => u.text).join("\n"));
 const skillText = options?.skillText ?? units.map((u) => u.text).join("\n");
 const directiveLines = options?.directiveLines ?? (options?.skillText ? parsedDirectives.directiveLines : new Set<number>());
 const byLine = new Map(effectiveUnits.map((u) => [u.line, u.text]));
 const cited = new Set<number>();
 const generatedWhen = options?.skillText && (ir.blocks.some((b) => b.when) || ir.directiveRules?.some((r) => r.when))
  ? generatedFlowScopes(ir, segment(skillText).name, scope, ir.profile ?? parsedDirectives.profile)
  : undefined;

 const citesHold = (what: string, lits: (string | undefined)[], cites: number[], verbCommand?: string) => {
  for (const c of cites) if (!byLine.has(c)) problems.push(`${what}: cites line ${c}, which is not a skill line`);
  cites.forEach((c) => cited.add(c));
  const rawText = cites.map((c) => byLine.get(c) ?? "").join("\n").toLowerCase();
  const unescText = cites
   .map((c) => {
    const line = byLine.get(c) ?? "";
    return directiveLines.has(c) || /^\s*<!--\s*reflex:/i.test(line) ? line.replace(/\\(["'])/g, "$1") : line;
   })
   .join("\n")
   .toLowerCase();
  for (const l of lits) {
   const needle = l?.trim().toLowerCase() ?? "";
   if (l !== undefined && needle && !rawText.includes(needle) && !unescText.includes(needle) &&
    !(l === verbCommand && VERB_COMMANDS[needle.replace(/\s+/g, " ")]?.test(rawText))) {
    problems.push(`${what}: "${l}" is not in its cited lines`);
   }
  }
 };

 ir.steps.forEach((s) => citesHold(`step ${s.name}`, [s.command, s.success, s.requires, s.fail, s.tool, s.path, s.source, ...(s.admit ?? [])], s.cites, s.command));
 citesHold("done", [], ir.done.cites);
 ir.blocks.forEach((b) => {
  const when = b.when && !generatedWhen?.has(b.when) ? b.when : undefined;
  citesHold(`block ${b.command || b.path || b.tool || "guard"}`, [b.command, b.unless, b.tool, b.path, when], b.cites, b.command);
 });
 ir.moments.forEach((m) => citesHold(`moment ${m.output}`, [m.output], m.cites));
 for (const r of ir.directiveRules ?? []) {
  const source = parsedDirectives.rules.find((candidate) => candidate.line === r.line);
  const whenMatches = source?.when === r.when || (source?.when === undefined && r.when !== undefined && generatedWhen?.has(r.when));
  if (!source || !byLine.has(r.line) || source.on !== r.on || source.match !== r.match ||
   source.do !== r.do || !whenMatches || source.once !== r.once || source.body !== r.body) {
   problems.push(`rule ${r.on}: does not match a reflex:rule directive at cited line ${r.line}`);
  } else {
   const end = parsedDirectives.endLines.get(r.line) ?? r.line;
   for (let line = r.line; line <= end; line++) if (byLine.has(line)) cited.add(line);
  }
 }

 for (const s of ir.steps) if (s.body.length > 400) problems.push(`step ${s.name}: body over 400 chars`);
 if (ir.done.body.length > 400) problems.push("done: body over 400 chars");
 for (const b of ir.blocks) if (b.body.length > 400) problems.push(`block ${b.command || b.path || b.tool || "guard"}: body over 400 chars`);
 for (const m of ir.moments) if (m.body.length > 400) problems.push(`moment ${m.output}: body over 400 chars`);
 for (const r of ir.directiveRules ?? []) if (r.body.length > 400) problems.push(`rule ${r.on}: body over 400 chars`);

 const parsedFlows: Flow[] = [];
 const parsedRules: Reflex[] = [];

 for (const [f, content] of Object.entries(files)) {
  const pathProb = machinePathProblem(content);
  if (pathProb) problems.push(`${f}: ${pathProb}`);
  if (scrub(content) !== content) problems.push(`${f}: contains unredacted secret or home path`);
  for (const lp of lintText(content, skillText)) problems.push(`${f}: ${lp}`);

  if (isFlowFile(content)) {
   const r = inspectFlow(content, f, scope, true);
   if ("message" in r) problems.push(`${f}: ${r.message}`);
   else {
    if (options?.expectedState && r.flow.state !== options.expectedState) {
     problems.push(`${f}: state is "${r.flow.state}", expected "${options.expectedState}"`);
    }
    parsedFlows.push(r.flow);
   }
  } else {
   const r = parseReflex(content, f, scope);
   if ("message" in r) problems.push(`${f}: ${r.message}`);
   else {
    if (options?.expectedState && r.state !== options.expectedState) {
     problems.push(`${f}: state is "${r.state}", expected "${options.expectedState}"`);
    }
    parsedRules.push(r);
   }
  }
 }

 if (parsedFlows.length > 0) {
  const reports = checkFlowInventory(parsedFlows);
  for (const [key, check] of reports) {
   for (const e of check.errors) problems.push(`${key}: ${e.code} ${e.message}`);
  }
 }

 // Check for dangling when: flow: targets against emitted flow inventory
 const flowByKey = new Map(parsedFlows.map((f) => [`${f.scope}/${f.id}`, f]));
 for (const r of parsedRules) {
  for (const w of r.when) {
   if (w.kind !== "flow") continue;
   const targetKey = `${w.scope}/${w.id}`;
   const target = flowByKey.get(targetKey);
   if (!target) {
    problems.push(`${r.id}: dangling flow reference "${targetKey}"`);
   } else if (w.step !== undefined && !target.steps.some((s) => s.name === w.step)) {
    problems.push(`${r.id}: dangling flow step reference "${targetKey}#${w.step}"`);
   }
  }
 }

 // Validate thin pointer SKILL.md if present
 if (options?.thinPointer !== undefined) {
  const ptr = options.thinPointer;
  const pathProb = machinePathProblem(ptr);
  if (pathProb) problems.push(`SKILL.md: ${pathProb}`);
  if (scrub(ptr) !== ptr) problems.push("SKILL.md: contains unredacted secret or home path");
  for (const lp of lintText(ptr, skillText)) problems.push(`SKILL.md: ${lp}`);
  const prov = compiledProvenance(ptr);
  if (!prov || prov.bodyTokens === undefined) problems.push("SKILL.md: missing compiled provenance footer with body-tokens");
  const normPtr = ptr.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const fm = THIN_POINTER_FRONTMATTER.exec(normPtr);
  if (!fm || !/^name:\s*\S/m.test(fm[1]!) || !/^description:\s*\S/m.test(fm[1]!)) {
   problems.push("SKILL.md: thin pointer missing name or description frontmatter");
  }
  const bodyOnly = normPtr.slice(fm?.[0].length ?? 0);
  const budget = options.pointerBudgetChars ?? ir.profile?.pointerBudgetChars ?? 1200;
  if (bodyOnly.length > budget) {
   problems.push(`SKILL.md: thin pointer exceeds budget (${bodyOnly.length} > ${budget} chars)`);
  }
 }

 return { admitted: problems.length === 0, problems, coverage: { lines: units.length, cited: cited.size, residual: ir.residual.length } };
}

// --- High-level compile API -------------------------------------------------------------------
export interface CompileOptions {
 mode?: "deterministic" | "ir" | "model";
 model?: string;
 ir?: IR;
 state?: ReflexState;
 attempts?: number;
 pointerBudgetChars?: number;
 skipShadowSafety?: boolean;
 replayTraces?: ReplayTraceEvent[];
 /** Optional classifier hook injected by standalone script wrappers when --model is used; never used in core CLI. */
 classifier?: (prompt: string, model: string) => IR;
}

export interface CompileOutput {
 ir: IR;
 files: Record<string, string>;
 thinPointer: string;
 report: SkillCompileReport;
}

function scrubDiagnostics(diag: SkillUpgradeDiagnostics): SkillUpgradeDiagnostics {
 return {
  ...diag,
  unobservableSteps: diag.unobservableSteps.map((s) => ({ ...s, text: scrub(s.text), reason: scrub(s.reason) })),
  inlineConditionalRisks: diag.inlineConditionalRisks.map((r) => ({ ...r, text: scrub(r.text), reason: scrub(r.reason) })),
  recommendations: diag.recommendations.map((rec) => scrub(rec)),
 };
}

export function serializeScrubbedIr(ir: IR): string {
 return JSON.stringify(ir, (_key, value: unknown) => (typeof value === "string" ? scrub(value) : value), 2) + "\n";
}

export function compileSkill(rawBytes: Buffer | string, srcLabel: string, options?: CompileOptions): CompileOutput {
 const buf = typeof rawBytes === "string" ? Buffer.from(rawBytes, "utf8") : rawBytes;
 const sha = createHash("sha256").update(buf).digest("hex");
 const skillText = buf.toString("utf8");
 const { name, description, units } = segment(skillText);
 const directives = parseDirectives(skillText);
 const state: ReflexState = options?.state ?? "shadow";
 const mode: SkillCompileReport["mode"] = options?.ir !== undefined ? "ir" : options?.mode ?? (options?.model ? "model" : "deterministic");
 const model = mode === "model" ? (options?.model ?? "claude-sonnet-5-5") : null;
 const normSkill = skillText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
 const fm = /^---\n(?:([\s\S]*?)\n)??---(?:\n|$)/.exec(normSkill);
 const rawBodyChars = normSkill.slice(fm?.[0].length ?? 0).length;
 const bodyTokens = Math.max(1, Math.ceil(rawBodyChars / 4));
 const budgetChars = options?.pointerBudgetChars ?? directives.profile.pointerBudgetChars ?? 1200;
 const effectiveUnits = stripNonDirectiveHtmlComments(units);

 let irProblem: string | undefined;
 if (mode === "ir") {
  try { readIRFields(options?.ir, HAND_IR_SCHEMA, "IR"); }
  catch (err) { irProblem = (err as Error).message; }
 }

 const advisoryProblems: string[] = [];
 if (!irProblem && (options?.ir?.profile ?? directives.profile).posture === "advisory") {
  for (const step of directives.steps) advisoryProblems.push(`line ${step.line}: advisory posture does not support reflex:step`);
  for (const guard of directives.guards) advisoryProblems.push(`line ${guard.line}: advisory posture does not support reflex:guard`);
  if (options?.ir && (options.ir.steps.length > 0 || options.ir.blocks.length > 0)) {
   advisoryProblems.push("advisory posture does not support IR steps or blocks");
  }
  for (const rule of [...directives.rules, ...(options?.ir?.directiveRules ?? [])]) {
   if (rule.do !== "inject") advisoryProblems.push(`line ${rule.line}: advisory posture only supports inject rules`);
  }
 }
 if (irProblem || effectiveUnits.length === 0 || directives.errors.length > 0 || advisoryProblems.length > 0) {
  const problems = [
   ...(irProblem ? [irProblem] : []),
   ...(effectiveUnits.length === 0 ? ["skill body is empty"] : []),
   ...directives.errors.map((e) => scrub(e)),
   ...new Set(advisoryProblems),
  ];
  const emptyDiag: SkillUpgradeDiagnostics = {
   coveragePct: 0, lineCoveragePct: 0, observableStepCount: 0, totalStepCount: 0,
   unobservableSteps: [], inlineConditionalRisks: [], residualRatio: 0,
   originalTokensEst: bodyTokens, pointerTokensEst: bodyTokens, tokenSavingsEstPct: 0,
   directivesHonored: [], recommendations: [],
  };
  const emptyIr: IR = { trigger: [slug(name)], steps: [], done: { body: description || name, cites: [] }, blocks: [], moments: [], residual: [] };
  const report: SkillCompileReport = {
   skill: srcLabel, sha256: sha, mode, model, attempts: 1, state,
   admitted: false, problems,
   coverage: { lines: units.length, cited: 0, residual: 0 },
   profile: directives.profile, diagnostics: emptyDiag, files: [],
  };
  return { ir: emptyIr, files: {}, thinPointer: "", report };
 }

 const det = analyzeSkillDeterministic(skillText, name, description, units, directives);
 let ir: IR = det.ir;
 let files: Record<string, string> = {};
 let thinPointer = "";
 let sourceLines: Record<string, Record<string, [number, number]>> | undefined;
 let g: GateResult = { admitted: false, problems: [], coverage: { lines: units.length, cited: 0, residual: 0 } };
 let tries = 0;

 if (mode === "ir") {
  tries = 1;
  ir = { ...options!.ir!, ...(directives.hasProfile && !options!.ir!.profile ? { profile: directives.profile } : {}) };
  const lowered = lower(ir, name, sha, state, { bodyTokens, profile: ir.profile ?? directives.profile, description, emitThinPointer: true, pointerBudgetChars: budgetChars });
  files = lowered.files;
  thinPointer = lowered.thinPointer ?? "";
  sourceLines = lowered.sourceLines;
  g = gate(ir, units, files, { thinPointer, skillText, directiveLines: directives.directiveLines, expectedState: state, scope: (ir.profile ?? directives.profile).scope ?? "pack", pointerBudgetChars: budgetChars });
 } else if (mode === "model") {
  if (!options?.classifier) {
   throw new Error("model classification is not supported in zero-LLM compile runtime");
  }
  const maxAttempts = options?.attempts ?? 3;
  const advisory = directives.profile.posture === "advisory";
  const posturePrompt = advisory ? "\nAdvisory posture: return empty steps and blocks arrays; keep guidance in residual or moments." : "";
  let feedback = "";
  for (; tries < maxAttempts; ) {
   tries++;
   try {
    ir = options.classifier(classifyPrompt(name, description, units) + posturePrompt + feedback, model!);
    if (directives.hasProfile) ir.profile = directives.profile;
   } catch (e) {
    if (tries >= maxAttempts) throw e;
    continue;
   }
   if (advisory && (ir.steps.length > 0 || ir.blocks.length > 0)) {
    const problem = "advisory posture does not support IR steps or blocks";
    g = { admitted: false, problems: [problem], coverage: { lines: units.length, cited: 0, residual: 0 } };
    files = {};
    thinPointer = "";
    sourceLines = undefined;
    feedback = `\nPrevious draft refused: ${problem}.`;
    continue;
   }
   const lowered = lower(ir, name, sha, state, { bodyTokens, profile: ir.profile ?? directives.profile, description, emitThinPointer: true, pointerBudgetChars: budgetChars });
   files = lowered.files;
   thinPointer = lowered.thinPointer ?? "";
   sourceLines = lowered.sourceLines;
   g = gate(ir, units, files, { thinPointer, skillText, directiveLines: directives.directiveLines, expectedState: state, scope: (ir.profile ?? directives.profile).scope ?? "pack", pointerBudgetChars: budgetChars });
   if (g.admitted) break;
   feedback = `\n\nA previous draft was refused by the admission gate:\n${g.problems.map((p) => `- ${p}`).join("\n")}\nFix these: use only command words that appear verbatim in the cited lines (no placeholders or added arguments).`;
  }
 } else {
  tries = 1;
  const lowered = lower(ir, name, sha, state, { bodyTokens, profile: directives.profile, description, emitThinPointer: true, pointerBudgetChars: budgetChars });
  files = lowered.files;
  thinPointer = lowered.thinPointer ?? "";
  sourceLines = lowered.sourceLines;
  g = gate(ir, units, files, { thinPointer, skillText, directiveLines: directives.directiveLines, expectedState: state, scope: directives.profile.scope ?? "pack", pointerBudgetChars: budgetChars });
  const pointerLines = new Set(thinPointer.split("\n"));
  if (det.requiredResidual.some((line) => !pointerLines.has(`- ${line}`))) {
   g.admitted = false;
   g.problems.push("SKILL.md: required residual guidance could not fit or pass safety checks");
  }
 }

 let shadowSafety: SkillShadowSafetySummary | undefined;
 if (g.admitted && !options?.skipShadowSafety) {
  shadowSafety = runShadowSafety({
   files,
   ir,
   expectedState: state,
   scope: (ir.profile ?? directives.profile).scope ?? "pack",
   replayTraces: options?.replayTraces,
  });
  if (!shadowSafety.passed) {
   g.admitted = false;
   g.problems.push(...shadowSafety.problems.map((p) => `shadow-safety: ${p}`));
  }
 }

 const normPtr = thinPointer.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
 const ptrFm = THIN_POINTER_FRONTMATTER.exec(normPtr);
 const ptrBodyLen = normPtr.slice(ptrFm?.[0].length ?? 0).length;
 const pointerTokensEst = Math.max(1, Math.ceil(ptrBodyLen / 4));
 const tokenSavingsEstPct = Math.max(0, Math.round(((det.diagnostics.originalTokensEst - pointerTokensEst) / det.diagnostics.originalTokensEst) * 100));
 const diagnostics = scrubDiagnostics({
  ...det.diagnostics,
  ...(mode === "deterministic" ? {} : {
   directivesHonored: directives.honored.filter((entry) => entry.startsWith("profile@") && !options?.ir?.profile),
  }),
  pointerTokensEst,
  tokenSavingsEstPct,
 });

 const thinPointerSummary: SkillThinPointerSummary = {
  file: "SKILL.md",
  chars: ptrBodyLen,
  tokensEst: pointerTokensEst,
  budgetChars,
  withinBudget: ptrBodyLen <= budgetChars,
 };

 const report: SkillCompileReport = {
  skill: srcLabel,
  sha256: sha,
  mode,
  model,
  attempts: tries,
  state,
  admitted: g.admitted,
  problems: g.problems.map((p) => scrub(p)),
  coverage: g.coverage,
  ...(sourceLines ? { sourceLines } : {}),
  profile: ir.profile ?? directives.profile,
  diagnostics,
  ...(shadowSafety ? { shadowSafety } : {}),
  thinPointer: thinPointerSummary,
  files: [...Object.keys(files), ...(thinPointer ? ["SKILL.md"] : [])],
 };

 return { ir, files, thinPointer, report };
}

/** Write an admitted pack and remove stale Markdown owned by this compiler source. */
export function writeCompiledMarkdown(out: string, compiled: CompileOutput): void {
 if (!compiled.report.admitted) return;
 for (const [file, content] of Object.entries(compiled.files)) writeFileSync(join(out, file), content);
 if (compiled.thinPointer) writeFileSync(join(out, "SKILL.md"), compiled.thinPointer);
 const owner = compiledProvenance(compiled.thinPointer)?.skill;
 if (owner === undefined) return;
 const emitted = new Set(compiled.report.files);
 for (const entry of readdirSync(out, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".md") || emitted.has(entry.name)) continue;
  const path = join(out, entry.name);
  if (compiledProvenance(readFileSync(path, "utf8"))?.skill === owner) unlinkSync(path);
 }
}
