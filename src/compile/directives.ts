import { parseWhen } from "../core/parse.ts";
import type {
 ReflexAction,
 ReflexEvent,
 SkillBrickKind,
 SkillDirectiveGuard,
 SkillDirectiveRule,
 SkillDirectiveStep,
 SkillFactStrategy,
 SkillFreshness,
 SkillPosture,
 SkillProfile,
 SkillSubagentPolicy,
} from "../types.ts";
import type { Unit } from "./ir-types.ts";

export interface ParsedDirectives {
 profile: SkillProfile;
 hasProfile: boolean;
 steps: SkillDirectiveStep[];
 guards: SkillDirectiveGuard[];
 rules: SkillDirectiveRule[];
 directiveLines: Set<number>;
 ignoredLines: Set<number>;
 endLines: Map<number, number>;
 honored: string[];
 errors: string[];
}

export const DEFAULT_PROFILE: SkillProfile = {
 posture: "shadow-guided",
 factStrategy: "ok-fail",
 freshness: "reentry",
 subagent: "none",
 pointerBudgetChars: 1200,
};

const VALID_POSTURES = new Set<SkillPosture>(["advisory", "shadow-guided", "strict"]);
const VALID_FACTS = new Set<SkillFactStrategy>(["ok-fail", "source"]);
const VALID_FRESHNESS = new Set<SkillFreshness>(["reentry", "ttl"]);
const VALID_SUBAGENT = new Set<SkillSubagentPolicy>(["none", "inherit", "verify-rail", "read-only"]);
const VALID_BRICKS = new Set<SkillBrickKind>(["flow", "when-flow", "comma-and", "ttl", "tdd-rail", "quarantine", "director", "subagent"]);
const VALID_EVENTS = new Set<ReflexEvent>(["prompt", "tool", "result", "stop"]);
const VALID_ACTIONS = new Set<ReflexAction>(["inject", "block", "ask"]);
const TTL_RE = /^[1-9]\d*[smht]$/;
const STEP_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;

function unquote(v: string): string {
 const t = v.trim();
 if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
  return t.slice(1, -1).replace(/\\(["'])/g, "$1");
 }
 if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
  return t.slice(1, -1).replace(/\\'/g, "'");
 }
 return t;
}

function splitSemicolonsOutsideQuotes(line: string): string[] {
 const out: string[] = [];
 let cur = "";
 let quote = "";
 for (let i = 0; i < line.length; i++) {
  const ch = line[i]!;
  if (quote) {
   if (ch === "\\" && i + 1 < line.length) {
    cur += ch + line[i + 1]!;
    i++;
    continue;
   }
   if (ch === quote) quote = "";
   cur += ch;
  } else if (ch === '"' || ch === "'") {
   quote = ch;
   cur += ch;
  } else if (ch === ";") {
   if (cur.trim()) out.push(cur.trim());
   cur = "";
  } else {
   cur += ch;
  }
 }
 if (cur.trim()) out.push(cur.trim());
 return out;
}

function parseEqualsTokens(seg: string): { pairs: [string, string][]; error?: string } {
 const pairs: [string, string][] = [];
 let i = 0;
 while (i < seg.length) {
  while (i < seg.length && /\s/.test(seg[i]!)) i++;
  if (i >= seg.length) break;
  const keyMatch = /^([a-zA-Z][a-zA-Z0-9_-]*)=/.exec(seg.slice(i));
  if (!keyMatch) return { pairs, error: `malformed token near "${seg.slice(i, i + 24)}"` };
  const key = keyMatch[1]!;
  i += keyMatch[0].length;
  let val = "";
  if (i < seg.length && (seg[i] === '"' || seg[i] === "'")) {
   const quote = seg[i]!;
   i++;
   let closed = false;
   while (i < seg.length) {
    const ch = seg[i]!;
    if (ch === "\\" && i + 1 < seg.length) {
     const next = seg[i + 1]!;
     val += (quote === "'" ? next === "'" : next === '"' || next === "'") ? next : `\\${next}`;
     i += 2;
     continue;
    }
    if (ch === quote) {
     closed = true;
     i++;
     break;
    }
    val += ch;
    i++;
   }
   if (!closed) return { pairs, error: `unclosed quoted value for "${key}"` };
   if (i < seg.length && !/\s/.test(seg[i]!)) return { pairs, error: `unexpected trailing character after "${key}"` };
  } else {
   const start = i;
   while (i < seg.length && !/\s/.test(seg[i]!)) i++;
   val = seg.slice(start, i);
   if (!val) return { pairs, error: `empty value for "${key}"` };
  }
  pairs.push([key, val]);
 }
 return { pairs };
}

function canonicalDirectiveKey(rawKey: string, kind?: string): string {
 const key = rawKey.trim().toLowerCase();
 if (kind === "profile") {
  if (key === "fact-strategy" || key === "factstrategy") return "fact";
  if (key === "subagent-policy" || key === "subagentpolicy") return "subagent";
  if (key === "pointerbudget") return "pointer-budget";
 } else if (kind === "step") {
  if (key === "mayfail") return "may-fail";
  if (key === "redgreen") return "red-green";
  if (key === "readonly") return "read-only";
 } else if (kind === "guard") {
  if (key === "do") return "action";
 }
 return key;
}

function parseDirectiveFields(raw: string, lineNum: number, kind?: string): { fields: Map<string, string>; error?: string } {
 const fields = new Map<string, string>();
 const add = (rawKey: string, value: string): string | undefined => {
  const key = canonicalDirectiveKey(rawKey, kind);
  if (fields.has(key)) return `line ${lineNum}: duplicate directive key "${key}"`;
  fields.set(key, value);
  return undefined;
 };
 for (const rawLine of raw.split("\n")) {
  const line = rawLine.trim();
  if (!line) continue;
  for (const seg of splitSemicolonsOutsideQuotes(line)) {
   const colon = /^([a-zA-Z][a-zA-Z0-9_-]*)\s*:\s*(.*)$/.exec(seg);
   const eqIdx = seg.indexOf("=");
   const colonIdx = seg.indexOf(":");
   if (colon && (eqIdx === -1 || colonIdx < eqIdx)) {
    const val = unquote(colon[2]!);
    if (!val) return { fields, error: `line ${lineNum}: empty value for "${colon[1]!.toLowerCase()}"` };
    const err = add(colon[1]!, val);
    if (err) return { fields, error: err };
   } else {
    const parsed = parseEqualsTokens(seg);
    if (parsed.error) return { fields, error: `line ${lineNum}: ${parsed.error}` };
    for (const [k, v] of parsed.pairs) {
     const err = add(k, v);
     if (err) return { fields, error: err };
    }
   }
  }
 }
 return { fields };
}

function parseBool(v: string): boolean | undefined {
 const t = v.trim().toLowerCase();
 if (t === "true" || t === "yes") return true;
 if (t === "false" || t === "no") return false;
 return undefined;
}

/**
 * Strip non-directive HTML comments (`<!-- ... -->`) outside fenced code blocks and inline backticks,
 * while preserving `<!-- reflex:... -->` directives and original source line numbers on remaining units.
 */
export function stripNonDirectiveHtmlComments(units: readonly Unit[]): Unit[] {
 const out: Unit[] = [];
 let fence: { char: string; length: number } | undefined;
 let commentDepth = 0;
 const commentTokens = /<!--|-->/g;
 let inDirective = false;

 for (const u of units) {
  const raw = u.text;
  if (!commentDepth && !inDirective) {
   if (!fence) {
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
    if (open && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
     fence = { char: open[1]![0]!, length: open[1]!.length };
     out.push(u);
     continue;
    }
   } else {
    const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(raw);
    if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
     fence = undefined;
    }
    out.push(u);
    continue;
   }
  }

  let cleaned = "";
  let i = 0;
  while (i < raw.length) {
   if (commentDepth) {
    commentTokens.lastIndex = i;
    const token = commentTokens.exec(raw);
    if (!token) break;
    commentDepth += token[0] === "<!--" ? 1 : -1;
    i = commentTokens.lastIndex;
   } else if (inDirective) {
    const end = raw.indexOf("-->", i);
    if (end < 0) {
     cleaned += raw.slice(i);
     i = raw.length;
     break;
    }
    cleaned += raw.slice(i, end + 3);
    inDirective = false;
    i = end + 3;
   } else if (raw[i] === "`") {
    let tickLen = 1;
    while (i + tickLen < raw.length && raw[i + tickLen] === "`") tickLen++;
    const closer = "`".repeat(tickLen);
    let closeIdx = -1;
    let search = i + tickLen;
    while (search < raw.length) {
     const pos = raw.indexOf(closer, search);
     if (pos < 0) break;
     const beforeOk = raw[pos - 1] !== "`";
     const afterOk = raw[pos + tickLen] !== "`";
     if (beforeOk && afterOk) {
      closeIdx = pos;
      break;
     }
     search = pos + 1;
    }
    if (closeIdx >= 0) {
     cleaned += raw.slice(i, closeIdx + tickLen);
     i = closeIdx + tickLen;
    } else {
     cleaned += raw.slice(i, i + tickLen);
     i += tickLen;
    }
   } else if (raw.startsWith("<!--", i)) {
    if (/^<!--\s*reflex:/i.test(raw.slice(i))) {
     const end = raw.indexOf("-->", i + 4);
     if (end < 0) {
      cleaned += raw.slice(i);
      inDirective = true;
      break;
     }
     cleaned += raw.slice(i, end + 3);
     i = end + 3;
    } else {
     commentDepth = 1;
     i += 4;
    }
   } else {
    cleaned += raw[i]!;
    i++;
   }
  }
  if (cleaned.trim() !== "") {
   out.push({ line: u.line, text: cleaned.trimEnd() });
  }
 }
 return out;
}

export function parseDirectives(skill: string): ParsedDirectives {
 const norm = skill.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
 const fm = /^---\n(?:([\s\S]*?)\n)??---(?:\n|$)/.exec(norm);
 const offset = fm ? fm[0].split("\n").length - (fm[0].endsWith("\n") ? 1 : 0) : 0;
 const bodyText = norm.slice(fm?.[0].length ?? 0);
 const lines = bodyText.split("\n");
 const visible = stripNonDirectiveHtmlComments(lines.map((text, i) => ({ text, line: i + 1 + offset })));
 lines.fill("");
 for (const { line, text } of visible) lines[line - 1 - offset] = text;

 const profile: SkillProfile = { ...DEFAULT_PROFILE };
 let hasProfile = false;
 const steps: SkillDirectiveStep[] = [];
 const guards: SkillDirectiveGuard[] = [];
 const rules: SkillDirectiveRule[] = [];
 const directiveLines = new Set<number>();
 const ignoredLines = new Set<number>();
 const endLines = new Map<number, number>();
 const honored: string[] = [];
 const errors: string[] = [];

 let fence: { char: string; length: number } | undefined;
 const ignoreNextQueue: number[] = [];
 let ignoreUntilFenceClose = false;

 for (let i = 0; i < lines.length; i++) {
  const lineNum = i + 1 + offset;
  const line = lines[i]!;
  if (!fence) {
   const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
   if (open && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
    fence = { char: open[1]![0]!, length: open[1]!.length };
    if (ignoreNextQueue.length > 0) {
     ignoreNextQueue.pop();
     ignoreUntilFenceClose = true;
     ignoredLines.add(lineNum);
    }
    continue;
   }
  } else {
   if (ignoreUntilFenceClose) ignoredLines.add(lineNum);
   const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
   if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
    fence = undefined;
    ignoreUntilFenceClose = false;
   }
   continue;
  }

  if (ignoreNextQueue.length > 0 && line.trim() !== "") {
   ignoredLines.add(lineNum);
   const rem = ignoreNextQueue.pop()! - 1;
   if (rem > 0) ignoreNextQueue.push(rem);
  }

  const trimmed = line.trim();
  if (!trimmed.startsWith("<!--")) continue;
  if (!/^<!--\s*reflex:/i.test(trimmed)) continue;
  if (/^<!--\s*reflex:\s*(?:compiled|learned)\b/.test(trimmed)) continue;

  const startLine = lineNum;
  let block = trimmed;
  let endIdx = i;
  while (!block.endsWith("-->") && !block.includes("-->")) {
   endIdx++;
   if (endIdx >= lines.length) {
    errors.push(`line ${startLine}: unclosed reflex directive`);
    break;
   }
   block += "\n" + lines[endIdx]!;
  }
  if (!block.includes("-->")) break;
  const closePos = block.indexOf("-->");
  const trailing = block.slice(closePos + 3).trim();
  const comment = block.slice(0, closePos + 3).trim();
  if (trailing) {
   errors.push(`line ${startLine}: unexpected trailing text after reflex directive`);
   i = endIdx;
   continue;
  }
  for (let l = startLine; l <= endIdx + 1 + offset; l++) directiveLines.add(l);
  endLines.set(startLine, endIdx + 1 + offset);
  i = endIdx;

  const tag = /^<!--\s*reflex:([a-zA-Z0-9_-]+)(?:\s+([\s\S]*?))?\s*-->$/.exec(comment);
  if (!tag) {
   errors.push(`line ${startLine}: malformed reflex directive`);
   continue;
  }
  const kind = tag[1]!.toLowerCase();
  const rawFields = tag[2] ?? "";

  if (kind === "ignore") {
   const parsed = rawFields.trim() ? parseDirectiveFields(rawFields, startLine, kind) : { fields: new Map<string, string>() };
   if (parsed.error) { errors.push(parsed.error); continue; }
   let count = 1;
   for (const [k, v] of parsed.fields) {
    if (k !== "lines") { errors.push(`line ${startLine}: unknown reflex:ignore key "${k}"`); count = 0; break; }
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n < 1 || n > 100) { errors.push(`line ${startLine}: invalid reflex:ignore lines "${v}"`); count = 0; break; }
    count = n;
   }
   if (count > 0) {
    ignoreNextQueue.push(count);
    honored.push(`ignore@${startLine}`);
   }
   continue;
  }

  const parsed = parseDirectiveFields(rawFields, startLine, kind);
  if (parsed.error) { errors.push(parsed.error); continue; }
  const { fields } = parsed;

  if (kind === "profile") {
   if (hasProfile) { errors.push(`line ${startLine}: duplicate reflex:profile block`); continue; }
   hasProfile = true;
   let explicitFreshness = false;
   for (const [k, v] of fields) {
    if (k === "posture") {
     if (!VALID_POSTURES.has(v as SkillPosture)) errors.push(`line ${startLine}: invalid posture "${v}"`);
     else profile.posture = v as SkillPosture;
    } else if (k === "fact" || k === "fact-strategy" || k === "factstrategy") {
     if (!VALID_FACTS.has(v as SkillFactStrategy)) errors.push(`line ${startLine}: invalid fact strategy "${v}"`);
     else profile.factStrategy = v as SkillFactStrategy;
    } else if (k === "freshness") {
     if (!VALID_FRESHNESS.has(v as SkillFreshness)) errors.push(`line ${startLine}: invalid freshness "${v}"`);
     else { profile.freshness = v as SkillFreshness; explicitFreshness = true; }
    } else if (k === "ttl") {
     if (!TTL_RE.test(v)) errors.push(`line ${startLine}: invalid ttl "${v}"`);
     else profile.ttl = v;
    } else if (k === "subagent" || k === "subagent-policy" || k === "subagentpolicy") {
     if (!VALID_SUBAGENT.has(v as SkillSubagentPolicy)) errors.push(`line ${startLine}: invalid subagent "${v}"`);
     else profile.subagent = v as SkillSubagentPolicy;
    } else if (k === "director") {
     const b = parseBool(v);
     if (b === undefined) errors.push(`line ${startLine}: invalid director boolean "${v}"`);
     else profile.director = b;
    } else if (k === "bricks") {
     const items = v.split(",").map((x) => x.trim()).filter(Boolean);
     if (items.length === 0) errors.push(`line ${startLine}: empty bricks list`);
     for (const item of items) {
      if (!VALID_BRICKS.has(item as SkillBrickKind)) errors.push(`line ${startLine}: invalid brick "${item}"`);
     }
     profile.bricks = items as SkillBrickKind[];
     if (items.includes("director") && profile.director === undefined) profile.director = true;
     if (items.includes("ttl") && !explicitFreshness) profile.freshness = "ttl";
    } else if (k === "triggers") {
     const trigs = v.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
     if (trigs.length === 0 || trigs.length > 6) errors.push(`line ${startLine}: triggers must have 1-6 items`);
     else profile.triggers = trigs;
    } else if (k === "scope") {
     if (v !== "project" && v !== "user" && v !== "pack") errors.push(`line ${startLine}: invalid scope "${v}"`);
     else profile.scope = v;
    } else if (k === "pointer-budget" || k === "pointerbudget") {
     const n = Number(v);
     if (!Number.isSafeInteger(n) || n < 200 || n > 10_000) errors.push(`line ${startLine}: invalid pointer-budget "${v}"`);
     else profile.pointerBudgetChars = n;
    } else {
     errors.push(`line ${startLine}: unknown reflex:profile key "${k}"`);
    }
   }
   if (profile.ttl && !explicitFreshness) profile.freshness = "ttl";
   if (profile.freshness === "reentry" && profile.ttl) errors.push(`line ${startLine}: ttl cannot be combined with freshness=reentry`);
   if (profile.freshness === "ttl" && !profile.ttl) profile.ttl = "4t";
   honored.push(`profile@${startLine}`);
  } else if (kind === "step") {
   const allowed = new Set(["name", "command", "tool", "path", "success", "fail", "requires", "idempotent", "may-fail", "mayfail", "red-green", "redgreen", "read-only", "readonly", "body"]);
   for (const k of fields.keys()) if (!allowed.has(k)) errors.push(`line ${startLine}: unknown reflex:step key "${k}"`);
   const name = fields.get("name");
   if (!name || !STEP_NAME_RE.test(name)) {
    errors.push(`line ${startLine}: reflex:step requires kebab-case name`);
    continue;
   }
   const command = fields.get("command");
   const tool = fields.get("tool");
   const path = fields.get("path");
   if (!command && !tool && !path) {
    errors.push(`line ${startLine}: reflex:step "${name}" requires command, tool, or path`);
    continue;
   }
   const boolField = (k1: string): boolean | undefined => {
    const raw = fields.get(k1);
    if (raw === undefined) return undefined;
    const b = parseBool(raw);
    if (b === undefined) errors.push(`line ${startLine}: invalid boolean for "${k1}"`);
    return b;
   };
   const idempotent = boolField("idempotent");
   const mayFail = boolField("may-fail");
   const redGreen = boolField("red-green");
   const readOnly = boolField("read-only");
   if (readOnly && redGreen) {
    errors.push(`line ${startLine}: reflex:step cannot combine read-only=true with red-green=true`);
    continue;
   }
   const step: SkillDirectiveStep = {
    line: startLine,
    name,
    ...(command ? { command } : {}),
    ...(tool ? { tool } : {}),
    ...(path ? { path } : {}),
    ...(fields.get("success") ? { success: fields.get("success") } : {}),
    ...(fields.get("fail") ? { fail: fields.get("fail") } : {}),
    ...(fields.get("requires") ? { requires: fields.get("requires") } : {}),
    ...(idempotent !== undefined ? { idempotent } : {}),
    ...(mayFail !== undefined ? { mayFail } : {}),
    ...(redGreen !== undefined ? { redGreen } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(fields.get("body") ? { body: fields.get("body") } : {}),
   };
   steps.push(step);
   honored.push(`step:${name}@${startLine}`);
  } else if (kind === "guard") {
   const allowed = new Set(["command", "tool", "path", "unless", "when", "action", "do", "body"]);
   for (const k of fields.keys()) if (!allowed.has(k)) errors.push(`line ${startLine}: unknown reflex:guard key "${k}"`);
   const command = fields.get("command");
   const tool = fields.get("tool");
   const path = fields.get("path");
   if (!command && !tool && !path) {
    errors.push(`line ${startLine}: reflex:guard requires command, tool, or path`);
    continue;
   }
   const act = (fields.get("action") ?? fields.get("do") ?? "block").toLowerCase();
   if (act !== "block" && act !== "ask") {
    errors.push(`line ${startLine}: reflex:guard action must be block or ask`);
    continue;
   }
   const when = fields.get("when");
   if (when) {
    const pw = parseWhen(when);
    if (typeof pw === "string") {
     errors.push(`line ${startLine}: invalid guard when "${pw}"`);
     continue;
    }
   }
   const body = fields.get("body");
   if (!body) {
    errors.push(`line ${startLine}: reflex:guard requires body`);
    continue;
   }
   guards.push({
    line: startLine,
    ...(command ? { command } : {}),
    ...(tool ? { tool } : {}),
    ...(path ? { path } : {}),
    ...(fields.get("unless") ? { unless: fields.get("unless") } : {}),
    ...(when ? { when } : {}),
    action: act,
    body,
   });
   honored.push(`guard@${startLine}`);
  } else if (kind === "rule") {
   const allowed = new Set(["on", "match", "do", "when", "once", "body"]);
   for (const k of fields.keys()) if (!allowed.has(k)) errors.push(`line ${startLine}: unknown reflex:rule key "${k}"`);
   const on = fields.get("on")?.toLowerCase() as ReflexEvent | undefined;
   const match = fields.get("match");
   const action = (fields.get("do") ?? "inject").toLowerCase() as ReflexAction;
   const when = fields.get("when");
   const once = fields.get("once")?.toLowerCase() as "turn" | "session" | undefined;
   const body = fields.get("body");
   if (!on || !VALID_EVENTS.has(on)) { errors.push(`line ${startLine}: reflex:rule requires valid on`); continue; }
   if (!match) { errors.push(`line ${startLine}: reflex:rule requires match`); continue; }
   if (!VALID_ACTIONS.has(action)) { errors.push(`line ${startLine}: invalid reflex:rule do "${action}"`); continue; }
   if (once && once !== "turn" && once !== "session") { errors.push(`line ${startLine}: invalid reflex:rule once "${once}"`); continue; }
   if (when) {
    const pw = parseWhen(when);
    if (typeof pw === "string") { errors.push(`line ${startLine}: invalid rule when "${pw}"`); continue; }
   }
   if (!body) { errors.push(`line ${startLine}: reflex:rule requires body`); continue; }
   rules.push({ line: startLine, on, match, do: action, ...(when ? { when } : {}), ...(once ? { once } : {}), body });
   honored.push(`rule:${on}@${startLine}`);
  } else {
   errors.push(`line ${startLine}: unknown reflex directive "reflex:${kind}"`);
  }
 }

 return { profile, hasProfile, steps, guards, rules, directiveLines, ignoredLines, endLines, honored, errors };
}
