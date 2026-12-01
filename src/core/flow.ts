import { basename } from "node:path";
import type { Flow, FlowGuard, FlowMatcher, FlowOk, FlowStep, FlowTerminal, ReflexError, ReflexScope, ReflexState, RegexMatcher, WhenClause } from "../types.ts";
import { parseFlowMatcherExpr, parseMatcher, parseWhen, splitMultiMatcher, trailingCompiledFooter } from "./parse.ts";
import { evalFlowMatcher, evalWithUnless } from "./evaluate.ts";
import { sha256 } from "./project.ts";
import { literalArgv } from "./source.ts";

// Flows (SPEC §13): parse and check are pure; a bad flow becomes a ReflexError, never an exception.
const NAME = /^[a-z][a-z0-9_-]{0,47}$/;
const VALUE = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_STEPS = 32;
const MAX_FACTS = 16;
const MAX_VALUES = 16;
const MAX_SPACE = 262_144;
const MAX_TRANSITIONS = 4_194_304;
const MAX_BODY = 400;
const MAX_RECAP = 120;
const UNKNOWN = "?";
const TERMINALS: readonly FlowTerminal[] = ["done", "wait", "user"];
const START_FIELDS = { prompt: ["text"], tool: ["tool", "command", "path", "content", "outside"], result: ["tool", "text"] } as const;
const TOOL_FIELDS = START_FIELDS.tool;
/** Field a bare `start:` matcher runs against, per event. */
export const FLOW_DEFAULT_FIELD: Record<Flow["start"]["event"], string> = { prompt: "text", tool: "command", result: "text", parent: "text" };
const FACT_LINE = /^FACT ([a-z][a-z0-9_-]{0,47})=([A-Za-z0-9_-]{1,32})$/;
/** Producer ordering key (SPEC §13.4): a decimal integer without leading zeros, at most 15 digits. */
const SEQ = /^(0|[1-9][0-9]{0,14})$/;
/** omp's elapsed-time trailer appended after a tool's own output. */
export const TOOK_TRAILER = /^\[took \d+(\.\d+)?m?s\]$/;
/** `FACT @…` is a reserved namespace: a malformed or unknown reserved line voids the block rather than ending it. */
const RESERVED = "FACT @";

/** true when the frontmatter declares `flow:` — the loader routes such files here instead of parseReflex. */
export function isFlowFile(content: string): boolean {
 const lines = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
 if (lines[0]?.trim() !== "---") return false;
 for (let i = 1; i < lines.length; i++) {
  if (lines[i]!.trim() === "---") return false;
  if (/^flow\s*:/.test(lines[i]!)) return true;
 }
 return false;
}

function matcherFor(raw: string, fields: readonly string[], allowToolV11 = true, params?: readonly string[]): FlowMatcher | string {
 const expr = params?.length && raw.includes("{{") ? raw.replace(/\{\{[a-z][a-z0-9_-]{0,47}\}\}/g, "x") : raw;
 return parseFlowMatcherExpr(expr, fields, allowToolV11, "llm predicates are not allowed in flows");
}

/** Fields an `ok:` condition may match: recorded at the call's admission (`tool`, `command`, `path`) or the result output (`text`). */
const OK_FIELDS: Record<string, true> = { tool: true, command: true, path: true, text: true };

/**
 * One `ok:` (or `fail:`, `kind` names it in errors) line: `[<condition>, …] => <fact>=<value>[, …]` — comma-AND
 * conditions, each with a required OK_FIELDS prefix or v1.1 tool matcher; assignments apply together.
 */
function parseOkLine(step: string, raw: string, facts: Map<string, string[]>, kind: "ok" | "fail" = "ok", params?: readonly string[]): FlowOk | string {
 const arrow = raw.indexOf("=>");
 if (arrow < 0) return `step ${step}: ${kind}: needs "=>"`;
 const left = raw.slice(0, arrow).trim();
 const right = raw.slice(arrow + 2).trim();
 const when: RegexMatcher[] = [];
 const parts = !left ? [] : (splitMultiMatcher(left) ?? [left]);
 for (const part of parts) {
  const cond = part.trim();
  if (!cond) continue;
  const subCond = params?.length && cond.includes("{{") ? cond.replace(/\{\{[a-z][a-z0-9_-]{0,47}\}\}/g, "x") : cond;
  const m = parseMatcher(subCond);
  if (typeof m === "string") return `step ${step}: ${kind}: ${m}`;
  if (m.kind === "llm") return `step ${step}: llm predicates are not allowed in flows`;
  if (m.kind !== "regex" || m.field === undefined || OK_FIELDS[m.field] !== true) {
   return `step ${step}: ${kind} condition needs a tool~, command~, path~ or text~ prefix`;
  }
  when.push(m);
 }
 if (!right) return `step ${step}: ${kind} assigns nothing`;
 const assign: { fact: string; value: string }[] = [];
 const seen = new Set<string>();
 for (const part of right.split(",")) {
  const piece = part.trim();
  const m = /^([^=]+)=([^=]+)$/.exec(piece);
  if (!m) return `step ${step}: malformed ${kind} assignment "${piece}"`;
  const values = facts.get(m[1]!);
  if (!values) return `step ${step}: ${kind} assigns undeclared "${m[1]!}=${m[2]!}"`;
  if (!(params?.length && /\{\{[a-z][a-z0-9_-]{0,47}\}\}/.test(m[2]!)) && !values.includes(m[2]!)) {
   return `step ${step}: ${kind} assigns undeclared "${m[1]!}=${m[2]!}"`;
  }
  if (seen.has(m[1]!)) return `step ${step}: ${kind} repeats a fact`;
  seen.add(m[1]!);
  assign.push({ fact: m[1]!, value: m[2]! });
 }
 return { when, assign };
}

/** True when the matcher hits the signal fields/paths/args (same 20k input cap as evaluate). */
export function matcherHits(
 m: FlowMatcher,
 fields: Record<string, string | undefined>,
 defaultField: string,
 extra?: { paths?: readonly string[]; args?: Record<string, unknown> },
): boolean {
 return evalFlowMatcher(m, {
  event: "tool",
  fields,
  ...(extra?.paths ? { paths: extra.paths } : {}),
  ...(extra?.args ? { args: extra.args } : {}),
 }, defaultField);
}

/** True when a step's `act:`/`read:` matches and its `unless:` (if any) does not exclude it. */
export function stepActHits(
 step: FlowStep,
 fields: Record<string, string | undefined>,
 extra?: { paths?: readonly string[]; args?: Record<string, unknown> },
): boolean {
 if (!step.act) return false;
 return evalWithUnless(step.act, step.unless, {
  event: "tool",
  fields,
  ...(extra?.paths ? { paths: extra.paths } : {}),
  ...(extra?.args ? { args: extra.args } : {}),
 }, "command");
}

function parseGuard(raw: string, facts: Map<string, string[]>, params?: readonly string[]): FlowGuard[] | string {
 const out: FlowGuard[] = [];
 for (const part of raw.split(",")) {
  const atom = part.trim();
  const m = /^([a-z][a-z0-9_-]*)\s*(!=|=)\s*(.+)$/.exec(atom);
  if (!m) return `unparsable guard "${atom}"`;
  const declared = facts.get(m[1]!);
  if (!declared) return `guard names undeclared fact "${m[1]}"`;
  const values = m[3]!.split("|").map((v) => v.trim());
  for (const v of values) {
   if (params?.length && /\{\{[a-z][a-z0-9_-]{0,47}\}\}/.test(v)) continue;
   if (v !== UNKNOWN && !declared.includes(v)) return `guard value "${m[1]}=${v}" is not declared`;
  }
  out.push({ fact: m[1]!, negate: m[2] === "!=", values });
 }
 return out;
}

const RUN_TARGET = /^(project|user|pack)\/([a-z][a-z0-9_-]{0,47})$/;
const CTRL_CHAR = /[\r\n\u0000-\u001f\u007f]/;

/** Parse `run: <scope>/<id>` or `run: <scope>/<id>(k1=v1, k2="v2")`. */
function parseRunSpec(raw: string): { child: string; fact: string; runArgs?: Record<string, string> } | string {
 const trimmed = raw.trim();
 const open = trimmed.indexOf("(");
 if (open < 0) {
  const m = RUN_TARGET.exec(trimmed);
  if (!m) return "run: needs an exact <scope>/<id> identity";
  return { child: trimmed, fact: m[2]! };
 }
 const child = trimmed.slice(0, open).trim();
 const m = RUN_TARGET.exec(child);
 if (!m) return "run: needs an exact <scope>/<id> identity";
 const args: Record<string, string> = {};
 let count = 0;
 let i = open + 1;
 for (;;) {
  while (i < trimmed.length && (trimmed[i] === " " || trimmed[i] === "\t")) i++;
  if (i >= trimmed.length) return 'unclosed "(" in run:';
  if (trimmed[i] === ")") {
   return count === 0 ? "empty parameter list in run:" : "trailing comma in run:";
  }
  const eq = trimmed.indexOf("=", i);
  if (eq < 0) return "expected key=value in run:";
  const k = trimmed.slice(i, eq).trim();
  if (!NAME.test(k)) return `bad param name "${k}" in run:`;
  if (Object.hasOwn(args, k)) return `duplicate param "${k}" in run:`;
  i = eq + 1;
  while (i < trimmed.length && (trimmed[i] === " " || trimmed[i] === "\t")) i++;
  if (i >= trimmed.length) return `empty value for param "${k}" in run:`;
  if (trimmed[i] === '"' || trimmed[i] === "'") {
   const quote = trimmed[i++]!;
   let val = "";
   let closed = false;
   while (i < trimmed.length) {
    const ch = trimmed[i++]!;
    if (ch === "\\") {
     if (i >= trimmed.length) return "unclosed quote in run:";
     val += trimmed[i++]!;
    } else if (ch === quote) {
     closed = true;
     break;
    } else {
     val += ch;
    }
   }
   if (!closed) return "unclosed quote in run:";
   if (val === "" || CTRL_CHAR.test(val)) return `invalid value for param "${k}" in run:`;
   Object.defineProperty(args, k, { value: val, enumerable: true, writable: true, configurable: true });
   count++;
   while (i < trimmed.length && (trimmed[i] === " " || trimmed[i] === "\t")) i++;
  } else {
   const start = i;
   while (i < trimmed.length && trimmed[i] !== "," && trimmed[i] !== ")") {
    if (trimmed[i] === '"' || trimmed[i] === "'") return `unexpected quote in unquoted value for "${k}" in run:`;
    i++;
   }
   const val = trimmed.slice(start, i).trim();
   if (val === "" || CTRL_CHAR.test(val)) return `invalid value for param "${k}" in run:`;
   Object.defineProperty(args, k, { value: val, enumerable: true, writable: true, configurable: true });
   count++;
  }
  if (i >= trimmed.length) return 'unclosed "(" in run:';
  if (trimmed[i] === ",") {
   i++;
   continue;
  }
  if (trimmed[i] === ")") {
   i++;
   if (trimmed.slice(i).trim() !== "") return 'trailing text after ")" in run:';
   break;
  }
  return `unexpected character "${trimmed[i]}" in run:`;
 }
 if (count > 16) return "more than 16 run arguments";
 return { child, fact: m[2]!, runArgs: args };
}

function validateTemplatePlaceholders(text: string, params: readonly string[]): string | undefined {
 let idx = 0;
 for (;;) {
  const open = text.indexOf("{{", idx);
  if (open < 0) return undefined;
  const close = text.indexOf("}}", open + 2);
  if (close < 0) return 'unclosed "{{" template placeholder';
  const inner = text.slice(open + 2, close);
  if (inner.includes("\n") || inner.includes("{{")) return 'unclosed "{{" template placeholder';
  if (!NAME.test(inner)) return `bad template placeholder "{{${inner}}}"`;
  if (!params.includes(inner)) return `undeclared template parameter "{{${inner}}}"`;
  idx = close + 2;
 }
}

export function guardHolds(guard: FlowGuard[], read: (fact: string) => string): boolean {
 return guard.every((g) => g.values.includes(read(g.fact)) !== g.negate);
}

/** First step whose guard holds, or undefined (a deadlock the checker forbids at load). */
export function currentStep(flow: Flow, read: (fact: string) => string): FlowStep | undefined {
 return flow.steps.find((s) => guardHolds(s.when, read));
}

/** Split output into LF lines and drop trailing blank lines and `[took ...]` trailers. */
export function stripFactTrailers(text: string): string[] {
 const lines = text.replace(/\r\n/g, "\n").split("\n");
 let end = lines.length;
 // Skip trailing blank lines and omp's `[took N.NNs]` trailer, only below the block.
 while (end > 0 && (lines[end - 1]!.trim() === "" || TOOK_TRAILER.test(lines[end - 1]!.trim()))) end--;
 return lines.slice(0, end);
}

/**
 * The trailing contiguous `FACT name=value` block of a tool output (SPEC §13.4 rule 3).
 * A FACT line anywhere else is ignored; a repeated name voids the block. The reserved
 * `FACT @seq=<n>` line is the producer's ordering key, returned separately from facts;
 * any other or malformed `FACT @…` line voids the block, so a bad key can never be
 * silently dropped while the facts beside it are accepted.
 */
export function factBlock(text: string): { facts: Record<string, string>; seq?: number } | { invalid: string } | undefined {
 const lines = stripFactTrailers(text);
 const facts: Record<string, string> = {};
 let seq: number | undefined;
 let found = false;
 for (let i = lines.length - 1; i >= 0; i--) {
  const line = lines[i]!.trim();
  if (line.startsWith(RESERVED)) {
   const rest = line.slice(RESERVED.length);
   const eq = rest.indexOf("=");
   if ((eq < 0 ? rest : rest.slice(0, eq)) !== "seq") return { invalid: "reserved FACT line is not @seq" };
   if (seq !== undefined) return { invalid: 'fact "@seq" repeated' };
   if (eq < 0 || !SEQ.test(rest.slice(eq + 1))) return { invalid: "bad @seq" };
   seq = Number(rest.slice(eq + 1));
   continue;
  }
  const m = FACT_LINE.exec(line);
  if (!m) break;
  // Own-property check: a fact named like an Object.prototype member (e.g. `constructor`) is not a repeat.
  if (Object.hasOwn(facts, m[1]!)) return { invalid: `fact "${m[1]}" repeated` };
  facts[m[1]!] = m[2]!;
  found = true;
 }
 // An ordering key alone carries no fact: it is not a block, so it can neither advance a flow,
 // reset its stuck counter, nor move the run's @seq mark. That is safe: no facts were applied
 // from it, so nothing it could protect can regress.
 if (!found) return undefined;
 return seq === undefined ? { facts } : { facts, seq };
}

/** Structural parse plus the full check report, even when the check fails (for `/reflex check` and CI). */
export function inspectFlow(content: string, path: string, scope: ReflexScope, structuralOnly = false): { flow: Flow; check: FlowCheck } | ReflexError {
 const fail = (message: string): ReflexError => ({ path, message: `flow: ${message}` });
 const hash = sha256(content);
 const lines = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
 if (lines[0]?.trim() !== "---") return fail("missing opening --- fence");
 let close = -1;
 for (let i = 1; i < lines.length; i++) {
  if (lines[i]!.trim() === "---") {
   close = i;
   break;
  }
 }
 if (close === -1) return fail("missing closing --- fence");

 let version = false;
 let start: Flow["start"] | undefined;
 let ttl: Flow["ttl"];
 let flowKey: Flow["key"];
 let state: ReflexState = "active";
 let lifecycleEpoch: string | undefined;
 let when: WhenClause[] = [];
 let params: string[] | undefined;
 const seen = new Set<string>();
 for (let i = 1; i < close; i++) {
  const line = lines[i]!;
  if (line.trim() === "") continue;
  const colon = line.indexOf(":");
  if (colon <= 0) return fail(`malformed frontmatter line ${i + 1}`);
  const key = line.slice(0, colon).trim();
  const value = line.slice(colon + 1).trim();
  if (seen.has(key)) return fail(`duplicate frontmatter key "${key}"`);
  seen.add(key);
  if (key === "flow") {
   if (value !== "1") return fail(`unsupported flow format "${value}" (expected 1)`);
   version = true;
  } else if (key === "start") {
   if (value === "parent") {
    start = { event: "parent" };
   } else {
    const sp = value.indexOf(" ");
    const event = (sp > 0 ? value.slice(0, sp) : value) as keyof typeof START_FIELDS;
    if (!Object.hasOwn(START_FIELDS, event)) return fail(`start event must be prompt, tool, result or parent, got "${event}"`);
    const m = matcherFor(value.slice(sp + 1).trim(), START_FIELDS[event], event === "tool");
    if (sp <= 0 || typeof m === "string") return fail(`start: ${typeof m === "string" ? m : "missing matcher"}`);
    start = { event, match: m };
   }
  } else if (key === "params") {
   if (!value) return fail("params: is empty");
   const parts = value.split(",").map((p) => p.trim());
   if (parts.length > 16) return fail("more than 16 params");
   const outParams: string[] = [];
   for (const p of parts) {
    if (!NAME.test(p)) return fail(`bad param name "${p}"`);
    if (outParams.includes(p)) return fail(`duplicate param "${p}"`);
    outParams.push(p);
   }
   params = outParams;
  } else if (key === "key") {
   if (value !== "thread" && value !== "task") return fail(`bad key value "${value}" (expected thread or task)`);
   flowKey = value;
  } else if (key === "ttl") {
   const m = /^([1-9][0-9]{0,5})([smht])$/.exec(value);
   if (!m) return fail(`bad ttl "${value}"`);
   ttl = { n: Number(m[1]), unit: m[2] as "s" | "m" | "h" | "t" };
  } else if (key === "state") {
   if (value !== "active" && value !== "shadow") return fail(`bad state value "${value}"`);
   state = value;
  } else if (key === "lifecycle") {
   if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)) return fail("bad lifecycle epoch");
   lifecycleEpoch = value;
  } else if (key === "when") {
   const parsed = parseWhen(value);
   if (typeof parsed === "string") return fail(parsed);
   if (parsed.some((c) => c.kind === "failed")) return fail("when: failed does not apply to flows");
   if (parsed.some((c) => c.kind === "flow")) return fail("when: flow does not apply to flows");
   when = parsed;
  } else {
   return fail(`unknown frontmatter key "${key}"`);
  }
 }
 if (!version) return fail('missing required key "flow"');
 if (!start) return fail('missing required key "start"');
 if (params && start.event !== "parent") return fail("params: requires start: parent");
 if (params) {
  const placeholderErr = validateTemplatePlaceholders(lines.slice(close + 1).join("\n"), params);
  if (placeholderErr) return fail(placeholderErr);
 }
 const isSubFlow = when.some((c) => c.kind === "sub");
 if (isSubFlow) {
  if (start.event === "parent") return fail("when: sub flows cannot use start: parent");
  if (start.event === "prompt") return fail("when: sub flows must start on tool or result");
 }
 if (flowKey && start.event !== "tool") return fail("key: needs start: tool");
 if (flowKey && isSubFlow) return fail("when: sub flows cannot use key:");

 // ---- sections ----
 const footer = trailingCompiledFooter(lines.slice(close + 1).join("\n"));
 const sections: { name: string; line: number; lines: string[] }[] = [];
 for (let i = close + 1; i < lines.length; i++) {
  const h = /^##\s+(.+?)\s*$/.exec(lines[i]!);
  if (h) sections.push({ name: h[1]!, line: i + 1, lines: [] });
  else if (sections.length > 0) sections[sections.length - 1]!.lines.push(lines[i]!);
  else if (lines[i]!.trim() !== "") return fail(`text before the first section (line ${i + 1})`);
 }
 if (sections[0]?.name !== "facts") return fail("the first section must be ## facts");

 let from: FlowMatcher | undefined;
 let shared: FlowMatcher | undefined;
 const facts: { name: string; values: string[] }[] = [];
 const factMap = new Map<string, string[]>();
 for (const raw of sections[0].lines) {
  const line = raw.split("#")[0]!.trim();
  if (!line) continue;
  const colon = line.indexOf(":");
  if (colon <= 0) return fail(`malformed fact line "${line}"`);
  const name = line.slice(0, colon).trim();
  const rest = line.slice(colon + 1).trim();
  if (name === "from" || name === "shared") {
   if ((name === "from" ? from : shared) !== undefined) return fail(`duplicate ${name}:`);
   const m = matcherFor(rest, TOOL_FIELDS, true, params);
   if (typeof m === "string") return fail(`${name}: ${m}`);
   if (name === "from") from = m;
   else shared = m;
   continue;
  }
  if (!NAME.test(name)) return fail(`bad fact name "${name}"`);
  if (factMap.has(name)) return fail(`duplicate fact "${name}"`);
  const values = rest.split("|").map((v) => v.trim());
  if (values.length > MAX_VALUES) return fail(`fact "${name}" has more than ${MAX_VALUES} values`);
  for (const v of values) {
   if (v === UNKNOWN) return fail(`fact "${name}" declares "?", which is reserved for unknown`);
   if (!VALUE.test(v)) return fail(`fact "${name}" has bad value "${v}"`);
  }
  if (new Set(values).size !== values.length) return fail(`fact "${name}" repeats a value`);
  facts.push({ name, values });
  factMap.set(name, values);
 }
 // Return facts must exist before any guard is parsed, including guards preceding run:.
 const returns: NonNullable<Flow["returns"]> = [];
 for (const sec of sections.slice(1)) {
  for (const line of sec.lines) {
   if (!line.trim()) continue;
   const m = /^(when|act|read|unless|source|sets|ok|fail|recap|terminal|run|owner|force|silent)\s*:\s*(.*)$/.exec(line);
   if (!m) break;
   if (m[1] !== "run") continue;
   const spec = parseRunSpec(m[2]!);
   if (typeof spec === "string") return fail(`step ${sec.name}: ${spec}`);
   const { child, fact } = spec;
   if (returns.some(r => r.child === child)) continue;
   if (factMap.has(fact)) return fail(`step ${sec.name}: child return fact "${fact}" collides with another fact or child`);
   returns.push({ fact, child });
   const values = [...TERMINALS];
   facts.push({ name: fact, values });
   factMap.set(fact, values);
  }
 }
 // A shared: producer only means anything beside from: (its results carry the ordering key).
 if (shared && !from) return fail("shared: needs from:");
 if (facts.length === 0) return fail("## facts declares no facts");
 if (facts.length > MAX_FACTS) return fail(`more than ${MAX_FACTS} facts; split the flow`);
 const space = facts.reduce((n, f) => n * (f.values.length + 1), 1);
 if (space > MAX_SPACE) return fail(`state space ${space} exceeds ${MAX_SPACE}; split the flow`);

 const steps: FlowStep[] = [];
 const never: Flow["never"] = [];
 let neverSeen = false;
 for (const sec of sections.slice(1)) {
  if (neverSeen) return fail("## never must be the last section");
  if (sec.name === "facts") return fail("duplicate ## facts");
  if (sec.name === "never") {
   neverSeen = true;
   // Only the file's actual final footer occurrence is metadata; an intermediate
   // lookalike stays a never line and fails below (same rule as a final step's body).
   let text = sec.lines.join("\n").trim();
   if (footer !== undefined && sec === sections[sections.length - 1] && text.endsWith(`\n${footer}`)) text = text.slice(0, -(footer.length + 1));
   for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^([a-z][a-z0-9_-]*)\s+when\s+(.+)$/.exec(line);
    if (!m) return fail(`malformed never line "${line}"`);
    const g = parseGuard(m[2]!, factMap, params);
    if (typeof g === "string") return fail(`never ${m[1]}: ${g}`);
    never.push({ step: m[1]!, when: g });
   }
   continue;
  }
  if (!NAME.test(sec.name)) return fail(`bad step name "${sec.name}" (line ${sec.line})`);
  if (steps.some((s) => s.name === sec.name)) return fail(`duplicate step "${sec.name}"`);
  const keys = new Map<string, string>();
  const okRaws: string[] = []; // ok: may repeat; order is significant (first match wins)
  const failRaws: string[] = []; // fail: likewise, for error results of the act
  let i = 0;
  for (; i < sec.lines.length; i++) {
   const line = sec.lines[i]!;
   if (line.trim() === "") continue;
   const m = /^(when|act|read|unless|source|sets|ok|fail|recap|terminal|run|owner|force|silent)\s*:\s*(.*)$/.exec(line);
   if (!m) break;
   if (m[1] === "ok") {
    okRaws.push(m[2]!.trim());
    continue;
   }
   if (m[1] === "fail") {
    failRaws.push(m[2]!.trim());
    continue;
   }
   if (keys.has(m[1]!)) return fail(`step ${sec.name}: duplicate ${m[1]}:`);
   keys.set(m[1]!, m[2]!.trim());
  }
  let body = sec.lines.slice(i).join("\n").trim();
  // Only the file's actual final footer occurrence is metadata; an intermediate
  // duplicate ending an earlier step's body remains step text.
  if (footer !== undefined && sec === sections[sections.length - 1] && body.endsWith(`\n${footer}`)) {
   body = body.slice(0, -(footer.length + 1)).trim();
  }
  const name = sec.name;
  const whenRaw = keys.get("when");
  // A guardless step absorbs every unhandled state and hides gaps from the checker.
  if (!whenRaw) return fail(`step ${name}: when: is required`);
  const guard = parseGuard(whenRaw, factMap, params);
  if (typeof guard === "string") return fail(`step ${name}: ${guard}`);
  if (!body) return fail(`step ${name}: missing instruction body`);
  if ((!params || !body.includes("{{")) && body.length > MAX_BODY) return fail(`step ${name}: body longer than ${MAX_BODY} chars`);
  const recapRaw = keys.get("recap");
  if (recapRaw !== undefined && !recapRaw) return fail(`step ${name}: empty recap:`);
  // Code points (pinned by conformance); .length would count UTF-16 units.
  if (recapRaw !== undefined && (!params || !recapRaw.includes("{{")) && [...recapRaw].length > MAX_RECAP) return fail(`step ${name}: recap longer than ${MAX_RECAP} chars`);
  const recap = recapRaw ? { recap: recapRaw } : {};
  const silentRaw = keys.get("silent");
  if (silentRaw !== undefined && silentRaw !== "true") return fail(`step ${name}: silent: must be true`);
  const silent = silentRaw ? { silent: true as const } : {};
  const runRaw = keys.get("run");
  const owner = keys.get("owner");
  const forceTool = keys.get("force");
  if (owner !== undefined && !NAME.test(owner)) return fail(`step ${name}: bad owner "${owner}"`);
  if (forceTool !== undefined && !/^[A-Za-z0-9_.:-]{1,64}$/.test(forceTool)) return fail(`step ${name}: bad force tool "${forceTool}"`);
  if (runRaw !== undefined) {
   if (silentRaw !== undefined) return fail(`step ${name}: silent: does not apply to run: steps`);
   if (flowKey) return fail(`step ${name}: key: flows cannot use run:`);
   if (isSubFlow) return fail(`step ${name}: when: sub flows cannot use run:`);
   if (["act", "read", "unless", "source", "sets", "terminal", "owner", "force"].some(k => keys.has(k)) || okRaws.length || failRaws.length) return fail(`step ${name}: run: excludes act:, read:, unless:, source:, sets:, ok:, fail:, terminal:, owner: and force:`);
   const spec = parseRunSpec(runRaw);
   if (typeof spec === "string") return fail(`step ${name}: ${spec}`);
   const run = spec.child;
   const fact = returns.find(r => r.child === run)!.fact;
   if (!guard.some(g => g.fact === fact && !g.negate && g.values.length === 1 && g.values[0] === UNKNOWN)) return fail(`step ${name}: run: must guard on ${fact}=?`);
   steps.push({ name, when: guard, run, ...(spec.runArgs ? { runArgs: spec.runArgs } : {}), sets: [], ok: [], fail: [], body, ...recap });
   continue;
  }
  let source: { argv: string[] } | undefined;
  if (keys.has("source")) {
   if (!keys.has("read") || !keys.get("sets") || keys.has("act") || keys.has("terminal")) return fail(`step ${name}: source: needs read: and sets:`);
   const raw = keys.get("source")!;
   const argv = raw.length <= 256 ? literalArgv(raw) : undefined;
   if (!argv || argv.length > 8) return fail(`step ${name}: invalid source: literal direct-command prefix required (256 chars, 8 words maximum)`);
   source = { argv };
  }
  const terminal = keys.get("terminal");
  if (terminal !== undefined) {
   if (!TERMINALS.includes(terminal as FlowTerminal)) return fail(`step ${name}: bad terminal "${terminal}"`);
   if (isSubFlow && terminal !== "done") return fail(`step ${name}: when: sub flows only support terminal: done`);
   if (owner !== undefined && terminal === "done") return fail(`step ${name}: owner: is only legal on wait/user terminals`);
   if (forceTool !== undefined) return fail(`step ${name}: force: is only legal on act steps`);
   if (keys.has("act") || keys.has("sets") || okRaws.length > 0) return fail(`step ${name}: a terminal step has no act:, sets: or ok:`);
   if (keys.has("read")) return fail(`step ${name}: a terminal step has no read:`);
   if (keys.has("unless")) return fail(`step ${name}: a terminal step has no unless:`);
   if (failRaws.length > 0) return fail(`step ${name}: a terminal step has no fail:`);
   steps.push({ name, when: guard, sets: [], ok: [], fail: [], terminal: terminal as FlowTerminal, ...(owner ? { owner } : {}), body, ...recap, ...silent });
   continue;
  }
  if (owner !== undefined) return fail(`step ${name}: owner: is only legal on wait/user terminals`);
  if (forceTool !== undefined && keys.has("read")) return fail(`step ${name}: force: is only legal on act steps`);
  if (forceTool !== undefined && flowKey) return fail(`step ${name}: key: flows cannot use force:`);
  if (keys.has("act") && keys.has("read")) return fail(`step ${name}: use act: or read:, not both`);
  const read = keys.has("read");
  const actRaw = keys.get(read ? "read" : "act");
  const unlessRaw = keys.get("unless");
  const setsRaw = keys.get("sets");
  if (keys.has("sets") && okRaws.length > 0) return fail(`step ${name}: use sets: or ok:, not both`);
  // A read's result applies at other steps through the FACT path only (SPEC §13.4).
  if (read && okRaws.length > 0) return fail(`step ${name}: read: needs sets:, not ok:`);
  if (!actRaw || (!setsRaw && okRaws.length === 0)) return fail(`step ${name}: a non-terminal step needs act: and sets: or ok:`);
  if (failRaws.length > 0 && (read || setsRaw)) return fail(`step ${name}: fail: needs ok:, not sets: or read:`);
  const act = matcherFor(actRaw, TOOL_FIELDS, true, params);
  if (typeof act === "string") return fail(`step ${name}: ${read ? "read" : "act"}: ${act}`);
  let unless: FlowMatcher | undefined;
  if (unlessRaw !== undefined) {
   if (!unlessRaw) return fail(`step ${name}: unless: is empty`);
   const parsedUnless = matcherFor(unlessRaw, TOOL_FIELDS, true, params);
   if (typeof parsedUnless === "string") return fail(`step ${name}: unless: ${parsedUnless}`);
   unless = parsedUnless;
  }
  if (setsRaw) {
   const sets = setsRaw.split(",").map((s) => s.trim());
   for (const s of sets) if (!factMap.has(s)) return fail(`step ${name}: sets undeclared fact "${s}"`);
   if (new Set(sets).size !== sets.length) return fail(`step ${name}: sets repeats a fact`);
    steps.push({ name, when: guard, act, ...(unless ? { unless } : {}), ...(read ? { read: true as const } : {}), ...(source ? { source } : {}), ...(forceTool ? { forceTool } : {}), sets, ok: [], fail: [], body, ...recap, ...silent });
   continue;
  }
  const ok: FlowOk[] = [];
  for (const raw of okRaws) {
   const line = parseOkLine(name, raw, factMap, "ok", params);
   if (typeof line === "string") return fail(line);
   ok.push(line);
  }
  const failLines: FlowOk[] = [];
  for (const raw of failRaws) {
   const line = parseOkLine(name, raw, factMap, "fail", params);
   if (typeof line === "string") return fail(line);
   failLines.push(line);
  }
  steps.push({ name, when: guard, act, ...(unless ? { unless } : {}), ...(forceTool ? { forceTool } : {}), sets: [], ok, fail: failLines, body, ...recap, ...silent });
 }
 if (steps.length === 0) return fail("no steps");
 if (steps.length > MAX_STEPS) return fail(`more than ${MAX_STEPS} steps; split the flow`);
 for (const n of never) if (!steps.some((s) => s.name === n.step)) return fail(`never names unknown step "${n.step}"`);
 // sets: facts arrive only through from:-bound results; ok: steps read their own act's result.
 if (!from && steps.some((s) => s.sets.length > 0)) return fail("## facts needs a from: tool matcher");
 const returnNames = new Set(returns.map(r => r.fact));
 for (const s of steps) {
  if ([...s.sets, ...[...s.ok, ...s.fail].flatMap(o => o.assign.map(a => a.fact))].some(f => returnNames.has(f))) return fail(`step ${s.name}: child return facts cannot be assigned by sets:, ok: or fail:`);
 }

 const setAnywhere = new Set(steps.flatMap((s) => s.sets));
 const okAnywhere = new Set(steps.flatMap((s) => [...s.ok, ...s.fail].flatMap((o) => o.assign.map((a) => a.fact))));
 const flow: Flow = {
  id: basename(path).replace(/\.md$/i, ""),
  path,
  scope,
  state,
  ...(lifecycleEpoch ? { lifecycleEpoch } : {}),
  when,
  start,
  ...(flowKey ? { key: flowKey } : {}),
  ...(ttl ? { ttl } : {}),
  ...(from ? { from } : {}),
  ...(shared ? { shared } : {}),
  facts,
  free: facts.filter((f) => !returnNames.has(f.name) && !setAnywhere.has(f.name) && !okAnywhere.has(f.name)).map((f) => f.name),
  ...(returns.length ? { returns } : {}),
  steps,
  never,
  warnings: [],
  ...(params ? { params, template: content } : {}),
  hash,
 };
 const check = structuralOnly || params ? { space, reachable: 0, transitions: 0, perStep: {}, errors: [], warnings: [] } : returns.length || start.event === "parent" ? checkFlowInventory([flow]).get(`${scope}/${flow.id}`)! : checkFlow(flow);
 flow.warnings = check.warnings;
 return { flow, check };
}

/** Instantiate a parameterized `start: parent` flow template by single-pass `{{key}}` substitution. */
export function instantiateFlow(templateFlow: Flow, args: Readonly<Record<string, string>> | undefined): Flow | ReflexError {
 const fail = (message: string): ReflexError => ({ path: templateFlow.path, message });
 const params = templateFlow.params;
 if (!params || params.length === 0) {
  if (args && Object.keys(args).length > 0) {
   return fail(`flow: "${templateFlow.scope}/${templateFlow.id}" declares no params`);
  }
  return templateFlow;
 }
 if (!templateFlow.template) return fail(`flow: missing template for "${templateFlow.scope}/${templateFlow.id}"`);
 const providedKeys = args ? Object.keys(args) : [];
 for (const p of params) {
  if (!args || !Object.hasOwn(args, p)) return fail(`flow: missing required param "${p}" for "${templateFlow.scope}/${templateFlow.id}"`);
 }
 for (const k of providedKeys) {
  if (!params.includes(k)) return fail(`flow: unknown param "${k}" for "${templateFlow.scope}/${templateFlow.id}"`);
  if (CTRL_CHAR.test(args![k]!)) return fail(`flow: invalid control character in param "${k}"`);
 }
 const rawLines = templateFlow.template.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
 let close = -1;
 for (let i = 1; i < rawLines.length; i++) {
  if (rawLines[i]!.trim() === "---") {
   close = i;
   break;
  }
 }
 if (close === -1) return fail("flow: missing closing --- fence");
 const frontmatter = rawLines.slice(0, close + 1).filter((line, idx) => {
  if (idx === 0 || idx === close) return true;
  const colon = line.indexOf(":");
  return colon <= 0 || line.slice(0, colon).trim() !== "params";
 });
 const sections = rawLines.slice(close + 1).join("\n").replace(/\{\{([a-z][a-z0-9_-]{0,47})\}\}/g, (match, name: string) =>
  Object.hasOwn(args!, name) ? args![name]! : match,
 );
 const instantiated = inspectFlow(`${frontmatter.join("\n")}\n${sections}`, templateFlow.path, templateFlow.scope, true);
 if ("message" in instantiated) return instantiated;
 return { ...instantiated.flow, hash: templateFlow.hash };
}

/** A loadable flow: structurally valid AND free of check errors (SPEC §13.3: no unchecked flow runs). */
export function parseFlow(content: string, path: string, scope: ReflexScope): Flow | ReflexError {
 const r = inspectFlow(content, path, scope);
 if ("message" in r) return r;
 const { errors } = r.check;
 if (errors.length === 0) return r.flow;
 const more = errors.length > 1 ? ` (+${errors.length - 1} more; /reflex check)` : "";
 return { path, message: `flow: check failed: ${errors[0]!.code} ${errors[0]!.message}${more}` };
}

export interface FlowCheckError {
 code: "E1" | "E2" | "E3" | "E4" | "E5" | "E6" | "E7";
 message: string;
}

export interface FlowCheck {
 space: number;
 reachable: number;
 transitions: number;
 /** reachable states in which each step is current */
 perStep: Record<string, number>;
 errors: FlowCheckError[];
 warnings: string[];
}

/**
 * Exhaustive reachable-state check (SPEC §13.7). From the all-unknown state: a non-terminal
 * current step may set its `sets:` facts to any combination, or (an `ok:` step) apply any one
 * `ok:` line or none, and every read step's `sets:` may take any combination; while the flow is
 * active (anything but a `done` step) each free fact may take any value. E4 uses act edges only,
 * so neither an escape hatch nor a re-read can mask a dead end.
 */
export function checkFlow(flow: Flow): FlowCheck {
 if (flow.start.event === "parent" || flow.steps.some(s => s.run)) return checkFlowInventory([flow]).get(`${flow.scope}/${flow.id}`)!;
 const names = flow.facts.map((f) => f.name);
 const index = new Map(names.map((n, i) => [n, i]));
 const vals = flow.facts.map((f) => [UNKNOWN, ...f.values]);
 const space = vals.reduce((n, v) => n * v.length, 1);
 const read = (s: number[]) => (fact: string) => vals[index.get(fact)!]![s[index.get(fact)!]!]!;
 const stepAt = (s: number[]) => currentStep(flow, read(s));
 const show = (s: number[]) => names.map((n, i) => `${n}=${vals[i]![s[i]!]}`).join(" ");

 const states: number[][] = [];
 const ids = new Map<string, number>();
 const parent: { from: number; via: string }[] = [];
 const actEdges: number[][] = [];
 const current: (FlowStep | undefined)[] = [];
 const errors: FlowCheckError[] = [];
 const perStep: Record<string, number> = Object.fromEntries(flow.steps.map((s) => [s.name, 0]));
 errors.push(...sourceOwnerErrors(flow));
 let transitions = 0;
 // E1 at the bound (SPEC §13.7): every edge kind shares one budget, counted before the edge is
 // taken, so the 4,194,305th edge is never taken, recorded or counted — identical in both runtimes.
 const overBudget = (): FlowCheck => ({ space, reachable: states.length, transitions, perStep, errors: [{ code: "E1", message: `more than ${MAX_TRANSITIONS} transitions; flow too large to check, split it` }], warnings: [] });
 const path = (id: number): string => {
  const hops: string[] = [];
  for (let at = id; at !== 0; at = parent[at]!.from) hops.push(parent[at]!.via);
  return hops.length ? hops.reverse().join(" → ") : "(start)";
 };
 const visit = (s: number[], from: number, via: string): number => {
  const key = s.join(",");
  let id = ids.get(key);
  if (id === undefined) {
   id = states.length;
   ids.set(key, id);
   states.push(s);
   parent.push({ from, via });
  }
  return id;
 };
 // Every combination of declared values for `slots`, applied to `s` (budget-checked per edge).
 const setAll = (s: number[], slots: number[], take: (next: number[]) => void): boolean => {
  const combo = slots.map(() => 1);
  for (; ;) {
   if (transitions >= MAX_TRANSITIONS) return false;
   const next = [...s];
   slots.forEach((slot, k) => (next[slot] = combo[k]!));
   transitions++;
   take(next);
   let k = 0;
   while (k < combo.length && ++combo[k]! >= vals[slots[k]!]!.length) combo[k++] = 1;
   if (k === combo.length) return true;
  }
 };
 const reads = flow.steps.filter((s) => s.read);
 const readsDone = new Set<string>();
 visit(names.map(() => 0), 0, "");
 let deadlocks = 0;
 let firstDeadlock = -1;
 const violated = new Map<number, number>(); // never-line index → first violating state
 for (let id = 0; id < states.length; id++) {
  const s = states[id]!;
  const step = stepAt(s);
  current[id] = step;
  actEdges[id] = [];
  if (!step) {
   deadlocks++;
   if (firstDeadlock < 0) firstDeadlock = id;
   continue;
  }
  perStep[step.name]!++;
  flow.never.forEach((n, k) => {
   if (n.step === step.name && !violated.has(k) && guardHolds(n.when, read(s))) violated.set(k, id);
  });
  if (!step.terminal) {
   if (step.sets.length > 0) {
    if (!setAll(s, step.sets.map((f) => index.get(f)!), (next) => actEdges[id]!.push(visit(next, id, step.name)))) return overBudget();
   } else {
    // ok: step — one act edge per ok: line, then per fail: line (any line may match; its assignments apply
    // together), plus the no-effect edge.
    for (const line of [...step.ok, ...step.fail]) {
     if (transitions >= MAX_TRANSITIONS) return overBudget();
     const next = [...s];
     for (const a of line.assign) {
      const slot = index.get(a.fact)!;
      next[slot] = vals[slot]!.indexOf(a.value);
     }
     transitions++;
     actEdges[id]!.push(visit(next, id, step.name));
    }
    if (transitions >= MAX_TRANSITIONS) return overBudget();
    transitions++;
    actEdges[id]!.push(visit(s, id, step.name));
   }
   // Read edges: a read's targets depend only on the facts outside its sets:, so each
   // (sets:, outside assignment) pair is enumerated once. Not act edges: E4 ignores them.
   for (const r of reads) {
    const slots = r.sets.map((f) => index.get(f)!);
    const key = `${r.sets.join(",")}|${s.map((v, i) => (slots.includes(i) ? "" : v)).join(",")}`;
    if (readsDone.has(key)) continue;
    readsDone.add(key);
    if (!setAll(s, slots, (next) => visit(next, id, `${r.name} (read)`))) return overBudget();
   }
  }
  if (step.terminal !== "done") {
   for (const f of flow.free) {
    const slot = index.get(f)!;
    for (let v = 1; v < vals[slot]!.length; v++) {
     if (transitions >= MAX_TRANSITIONS) return overBudget();
     const next = [...s];
     next[slot] = v;
     transitions++;
     visit(next, id, `${f}=${vals[slot]![v]}`);
    }
   }
  }
 }
 if (deadlocks > 0) {
  errors.push({ code: "E2", message: `deadlock in ${deadlocks} state(s), e.g. {${show(states[firstDeadlock]!)}} via ${path(firstDeadlock)}` });
 }
 for (const step of flow.steps) if (perStep[step.name] === 0) errors.push({ code: "E3", message: `step "${step.name}" is never current` });
 // E4: least fixpoint of "can reach a terminal step over act edges".
 const good = current.map((c) => c?.terminal !== undefined);
 for (let changed = true; changed;) {
  changed = false;
  for (let id = 0; id < states.length; id++) {
   if (!good[id] && actEdges[id]!.some((t) => good[t])) {
    good[id] = true;
    changed = true;
   }
  }
 }
 const stuck = states.map((_, id) => id).filter((id) => !good[id] && current[id] !== undefined);
 if (stuck.length > 0) {
  errors.push({ code: "E4", message: `no terminal step reachable from ${stuck.length} state(s), e.g. {${show(states[stuck[0]!]!)}} via ${path(stuck[0]!)}` });
 }
 for (const [k, id] of violated) {
  errors.push({ code: "E5", message: `never line ${k + 1} (step "${flow.never[k]!.step}") violated at {${show(states[id]!)}} via ${path(id)}` });
 }
 const warnings: string[] = [];
 if (!flow.steps.some((s) => s.terminal === "user") && !flow.when.some((c) => c.kind === "sub")) warnings.push("no user terminal: unanticipated situations have no hand-back step");
 const read2 = new Set([...flow.steps.flatMap((s) => s.when.map((g) => g.fact)), ...flow.never.flatMap((n) => n.when.map((g) => g.fact))]);
 for (const f of names) if (!read2.has(f)) warnings.push(`fact "${f}" is read by no guard`);
 return { space, reachable: states.length, transitions, perStep, errors, warnings };
}


/** Human-readable check report shared by `/reflex check` and `pnpm flow:check`. */
export function flowReport(path: string, r: { flow: Flow; check: FlowCheck } | ReflexError): string[] {
 if ("message" in r) return [`${path}: invalid — ${r.message}`];
 const { check } = r;
 const status = check.errors.length === 0 ? "ok" : `${check.errors.length} error(s)`;
 return [
  `${path}: ${status} — state space ${check.space}, reachable ${check.reachable}, transitions ${check.transitions}`,
  `  steps: ${Object.entries(check.perStep).map(([s, n]) => `${s}=${n}`).join(" ")}`,
  ...check.errors.map((e) => `  ${e.code} ${e.message}`),
  ...check.warnings.map((w) => `  warning: ${w}`),
 ];
}

/** Pure inventory check: filesystem discovery and trust filtering belong to callers. */
export function checkFlowInventory(flows: readonly Flow[], roots?: readonly string[]): Map<string, FlowCheck> {
 const inventory = new Map<string, Flow>();
 const duplicates = new Set<string>();
 for (const flow of flows) {
  const key = `${flow.scope}/${flow.id}`;
  if (inventory.has(key)) duplicates.add(key);
  else inventory.set(key, flow);
 }
 const reports = new Map<string, FlowCheck>();
 const findShortestCycle = (nodes: Iterable<string>, adj: Map<string, { child: string; step: string }[]>): string[] | undefined => {
  let cycle: string[] | undefined;
  for (const key of [...nodes].sort()) {
   const queue = [{ key, hops: [] as string[] }];
   const visited = new Set([key]);
   for (let i = 0; i < queue.length; i++) {
    const at = queue[i]!;
    for (const edge of adj.get(at.key) ?? []) {
     const hops = [...at.hops, `${at.key}#${edge.step}`];
     if (edge.child === key) {
      if (!cycle || hops.length < cycle.length) cycle = hops;
     } else if (!visited.has(edge.child) && (!cycle || hops.length < cycle.length)) {
      visited.add(edge.child);
      queue.push({ key: edge.child, hops });
     }
    }
   }
  }
  return cycle;
 };

 for (const rootKey of [...new Set(roots ?? inventory.keys())].sort()) {
  const root = inventory.get(rootKey);
  const errors: FlowCheckError[] = [];
  const definitions = new Map<string, Flow>();
  const baseKeyOf = new Map<string, string>();
  const calls = new Map<string, { child: string; baseChild: string; step: string }[]>();
  const baseCalls = new Map<string, { child: string; step: string }[]>();
  const space = root?.facts.reduce((n, f) => n * (f.values.length + 1), 1) ?? 0;
  const empty = (): FlowCheck => ({ space, reachable: 0, transitions: 0, perStep: {}, errors, warnings: [] });
  if (!root) {
   errors.push({ code: "E1", message: `${rootKey}: missing root` });
   reports.set(rootKey, empty());
   continue;
  }

  // Parameterized templates cannot run concrete BFS standalone, but still validate run: signatures and E6 cycles.
  if (root.params?.length) {
   const seenBase = new Map<string, Flow>();
   const todoBase = [rootKey];
   while (todoBase.length) {
    const key = todoBase.shift()!;
    if (seenBase.has(key)) continue;
    const flow = inventory.get(key)!;
    if (duplicates.has(key)) errors.push({ code: "E1", message: `${rootKey}: duplicate flow identity "${key}"` });
    seenBase.set(key, flow);
    const edges = flow.steps.filter(s => s.run).map(s => ({ child: s.run!, step: s.name, runArgs: s.runArgs }));
    baseCalls.set(key, edges.map(e => ({ child: e.child, step: e.step })));
    for (const edge of edges) {
     const child = inventory.get(edge.child);
     if (!child) errors.push({ code: "E1", message: `${rootKey}: ${key}#${edge.step}: missing or invalid child "${edge.child}"` });
     else if (child.start.event !== "parent") errors.push({ code: "E1", message: `${rootKey}: ${key}#${edge.step}: child "${edge.child}" must start: parent` });
     else {
      if (child.params?.length) {
       const argKeys = edge.runArgs ? Object.keys(edge.runArgs) : [];
       const missing = child.params.filter(p => !argKeys.includes(p));
       const extra = argKeys.filter(k => !child.params!.includes(k));
       if (missing.length || extra.length) errors.push({ code: "E1", message: `${rootKey}: ${key}#${edge.step}: param mismatch for "${edge.child}"` });
      } else if (edge.runArgs && Object.keys(edge.runArgs).length > 0) {
       errors.push({ code: "E1", message: `${rootKey}: ${key}#${edge.step}: child "${edge.child}" declares no params` });
      }
      if (!seenBase.has(edge.child) && !todoBase.includes(edge.child)) todoBase.push(edge.child);
     }
    }
    todoBase.sort();
   }
   const cycle = findShortestCycle(seenBase.keys(), baseCalls);
   if (cycle) {
    reports.set(rootKey, { ...empty(), errors: [{ code: "E6", message: `${rootKey}: push cycle ${cycle.join(" → ")} → ${cycle[0]!.split("#")[0]}` }] });
   } else {
    reports.set(rootKey, errors.length ? empty() : { space: 0, reachable: 0, transitions: 0, perStep: {}, errors: [], warnings: [] });
   }
   continue;
  }

  // Resolve before checking depth: cycles are E6 even when also too deep.
  const todo: { instKey: string; baseKey: string; flow: Flow; ancestors: Set<string> }[] = [
   { instKey: rootKey, baseKey: rootKey, flow: root, ancestors: new Set([rootKey]) },
  ];
  while (todo.length) {
   const item = todo.shift()!;
   const key = item.instKey;
   if (definitions.has(key)) continue;
   const flow = item.flow;
   if (duplicates.has(item.baseKey)) errors.push({ code: "E1", message: `${rootKey}: duplicate flow identity "${item.baseKey}"` });
   if (definitions.size >= 32) {
    errors.push({ code: "E1", message: `${rootKey}: more than 32 resolved flow definitions (reachable 0, transitions 0)` });
    break;
   }
   definitions.set(key, flow);
   baseKeyOf.set(key, item.baseKey);
   const rawEdges = flow.steps.filter(s => s.run).map(s => ({ child: s.run!, step: s.name, runArgs: s.runArgs }));
   if (!baseCalls.has(item.baseKey)) baseCalls.set(item.baseKey, []);
   const instEdges: { child: string; baseChild: string; step: string }[] = [];
   calls.set(key, instEdges);
   for (const edge of rawEdges) {
    baseCalls.get(item.baseKey)!.push({ child: edge.child, step: edge.step });
    const baseChild = inventory.get(edge.child);
    if (!baseChild) {
     errors.push({ code: "E1", message: `${rootKey}: ${key}#${edge.step}: missing or invalid child "${edge.child}"` });
     continue;
    }
    if (baseChild.start.event !== "parent") {
     errors.push({ code: "E1", message: `${rootKey}: ${key}#${edge.step}: child "${edge.child}" must start: parent` });
     continue;
    }
    const inst = baseChild.params?.length || edge.runArgs ? instantiateFlow(baseChild, edge.runArgs) : baseChild;
    if ("message" in inst) {
     errors.push({ code: "E1", message: `${rootKey}: ${key}#${edge.step}: ${inst.message}` });
     continue;
    }
    const childInstKey = !baseChild.params?.length
     ? edge.child
     : `${edge.child}(${baseChild.params.map(p => `${p}=${JSON.stringify(edge.runArgs![p])}`).join(",")})`;
    instEdges.push({ child: childInstKey, baseChild: edge.child, step: edge.step });
    if (!definitions.has(childInstKey) && !item.ancestors.has(edge.child) && !todo.some(t => t.instKey === childInstKey)) {
     todo.push({ instKey: childInstKey, baseKey: edge.child, flow: inst, ancestors: new Set([...item.ancestors, edge.child]) });
    }
   }
   todo.sort((a, b) => (a.instKey < b.instKey ? -1 : a.instKey > b.instKey ? 1 : 0));
  }
  const cycle = findShortestCycle(baseCalls.keys(), baseCalls);
  if (cycle) {
   reports.set(rootKey, { ...empty(), errors: [{ code: "E6", message: `${rootKey}: push cycle ${cycle.join(" → ")} → ${cycle[0]!.split("#")[0]}` }] });
   continue;
  }
  for (const [key, flow] of definitions) {
   errors.push(...sourceOwnerErrors(flow).map(e => ({ ...e, message: `${rootKey}: ${key}: ${e.message}` })));
   if (key !== rootKey && calls.get(key)?.length) errors.push({ code: "E1", message: `${rootKey}: stack depth exceeds 2 at ${key}#${calls.get(key)![0]!.step} (reachable 0, transitions 0)` });
   if (definitions.size > 1 || flow.start.event === "parent" || flow.steps.some(s => s.run)) {
    for (const s of flow.steps) if ((s.terminal === "wait" || s.terminal === "user") && !s.owner) errors.push({ code: "E1", message: `${rootKey}: ${key}#${s.name}: owner: required on stack wait/user terminal` });
   }
  }
  if (errors.length) { reports.set(rootKey, empty()); continue; }
  if (!root.steps.some(s => s.run) && root.start.event !== "parent") { reports.set(rootKey, checkFlow(root)); continue; }
  type Frame = { key: string; values: string[]; parentStep?: string };
  const states: Frame[][] = [];
  const ids = new Map<string, number>();
  const parents: { from: number; via: string }[] = [];
  const actEdges: number[][] = [];
  const current: (FlowStep | undefined)[] = [];
  const perStep: Record<string, number> = Object.fromEntries([...definitions].flatMap(([key, f]) => f.steps.map(s => [`${key}#${s.name}`, 0])));
  const outcomes = new Map<string, Set<FlowTerminal>>();
  const violated = new Map<string, { id: number; line: number }>();
  let transitions = 0;
  let cap: string | undefined;
  const read = (frame: Frame) => (name: string) => frame.values[definitions.get(frame.key)!.facts.findIndex(f => f.name === name)]!;
  const visit = (frames: Frame[], from: number, via: string): number => {
   const key = JSON.stringify(frames);
   const prior = ids.get(key);
   if (prior !== undefined) return prior;
   if (states.length >= MAX_SPACE) { cap = `reachable stack states bound ${MAX_SPACE}`; return -1; }
   const id = states.length;
   ids.set(key, id);
   states.push(frames);
   parents.push({ from, via });
   return id;
  };
  const edge = (next: Frame[], from: number, via: string, act: boolean): void => {
   if (cap) return;
   if (transitions >= MAX_TRANSITIONS) { cap = `explored transitions bound ${MAX_TRANSITIONS}`; return; }
   transitions++;
   const to = visit(next, from, via);
   if (act && to >= 0) actEdges[from]!.push(to);
  };
  const fresh = (key: string, parentStep?: string): Frame => ({ key, values: definitions.get(key)!.facts.map(() => UNKNOWN), ...(parentStep ? { parentStep } : {}) });
  const readsDone = new Set<string>();
  const path = (id: number): string => {
   const hops: string[] = [];
   for (let at = id; at !== 0; at = parents[at]!.from) hops.push(parents[at]!.via);
   return hops.length ? hops.reverse().join(" → ") : "(start)";
  };
  const show = (id: number): string => states[id]!.map(f => `${f.key}{${definitions.get(f.key)!.facts.map((n, i) => `${n.name}=${f.values[i]}`).join(" ")}}`).join(" / ");
  const deadlocks: number[] = [];
  visit([fresh(rootKey)], 0, "");
  for (let id = 0; id < states.length && !cap; id++) {
   const frames = states[id]!;
   const leaf = frames[frames.length - 1]!;
   const flow = definitions.get(leaf.key)!;
   const step = currentStep(flow, read(leaf));
   current[id] = step;
   actEdges[id] = [];
   if (!step) { deadlocks.push(id); continue; }
   perStep[`${leaf.key}#${step.name}`]!++;
   flow.never.forEach((n, line) => {
    const key = `${leaf.key}#${line}`;
    if (n.step === step.name && !violated.has(key) && guardHolds(n.when, read(leaf))) violated.set(key, { id, line });
   });
   const changed = (values: string[]) => [...frames.slice(0, -1), { ...leaf, values }];
   if (step.run) {
    const targetKey = calls.get(leaf.key)?.find(c => c.step === step.name)?.child ?? step.run;
    edge([...frames, fresh(targetKey, step.name)], id, `${leaf.key}#${step.name} push ${targetKey}`, true);
   } else if (step.terminal && frames.length > 1) {
    let possible = outcomes.get(leaf.key);
    if (!possible) outcomes.set(leaf.key, possible = new Set());
    possible.add(step.terminal);
    const parent = frames[frames.length - 2]!;
    const def = definitions.get(parent.key)!;
    const childBase = baseKeyOf.get(leaf.key) ?? leaf.key;
    const fact = def.returns!.find(r => r.child === childBase)!.fact;
    const values = [...parent.values];
    values[def.facts.findIndex(f => f.name === fact)] = step.terminal;
    edge([...frames.slice(0, -2), { ...parent, values }], id, `${leaf.key}#${step.name} return ${step.terminal}`, true);
   } else if (!step.terminal) {
    const setAll = (s: FlowStep, act: boolean): void => {
     const slots = s.sets.map(name => flow.facts.findIndex(f => f.name === name));
     const combo = slots.map(() => 0);
     for (;;) {
      const values = [...leaf.values];
      slots.forEach((slot, k) => { values[slot] = flow.facts[slot]!.values[combo[k]!]!; });
      edge(changed(values), id, `${leaf.key}#${s.name}${act ? "" : " (read)"}`, act);
      if (cap) return;
      let k = 0;
      while (k < combo.length && ++combo[k]! >= flow.facts[slots[k]!]!.values.length) combo[k++] = 0;
      if (k === combo.length) return;
     }
    };
    if (step.sets.length) setAll(step, true);
    else {
     for (const line of [...step.ok, ...step.fail]) {
      const values = [...leaf.values];
      for (const a of line.assign) values[flow.facts.findIndex(f => f.name === a.fact)] = a.value;
      edge(changed(values), id, `${leaf.key}#${step.name}`, true);
      if (cap) break;
     }
     edge(frames, id, `${leaf.key}#${step.name} (no effect)`, true);
    }
    for (const r of flow.steps.filter(s => s.read)) {
     if (cap) break;
     const outside = leaf.values.map((value, i) => r.sets.includes(flow.facts[i]!.name) ? "" : value);
     const key = JSON.stringify([frames.slice(0, -1), leaf.key, leaf.parentStep, r.sets, outside]);
     if (readsDone.has(key)) continue;
     readsDone.add(key);
     setAll(r, false);
    }
   }
   if (!step.run && !(step.terminal && (frames.length > 1 || flow.start.event === "parent")) && step.terminal !== "done") {
    for (const fact of flow.free) {
     const slot = flow.facts.findIndex(f => f.name === fact);
     for (const v of flow.facts[slot]!.values) {
      const values = [...leaf.values];
      values[slot] = v;
      edge(changed(values), id, `${leaf.key} ${fact}=${v}`, false);
      if (cap) break;
     }
     if (cap) break;
    }
   }
   // Push/pop and root completion stabilize atomically; no expiry event can
   // interleave before them or reactivate an already completed root.
   if (step.run || step.terminal === "done" || (step.terminal && (frames.length > 1 || flow.start.event === "parent"))) continue;
   // Expiry can age suspended parent facts, but never proves an E4 escape.
   // Implicit return facts are control state, not expiring record facts.
   for (let i = 0; i < frames.length && !cap; i++) {
    const frame = frames[i]!;
    const def = definitions.get(frame.key)!;
    if (!def.ttl) continue;
    for (let slot = 0; slot < frame.values.length && !cap; slot++) {
     if (frame.values[slot] === UNKNOWN || def.returns?.some(r => r.fact === def.facts[slot]!.name)) continue;
     const values = [...frame.values];
     values[slot] = UNKNOWN;
     const next = [...frames];
     next[i] = { ...frame, values };
     edge(next, id, `${frame.key} expiry ${def.facts[slot]!.name}`, false);
    }
   }
  }
  if (cap) {
   reports.set(rootKey, { space, reachable: states.length, transitions, perStep, errors: [{ code: "E1", message: `${rootKey}: ${cap} exceeded (reachable ${states.length}, transitions ${transitions})` }], warnings: [] });
   continue;
  }
  if (deadlocks.length) errors.push({ code: "E2", message: `${rootKey}: deadlock in ${deadlocks.length} stack state(s), ${show(deadlocks[0]!)} via ${path(deadlocks[0]!)}` });
  for (const [key, flow] of definitions) {
   const keyBase = baseKeyOf.get(key) ?? key;
   for (const step of flow.steps) {
    if (perStep[`${key}#${step.name}`]) continue;
    const sites = flows.flatMap(f => f.steps.filter(s => s.run === keyBase).map(s => `${f.scope}/${f.id}#${s.name}`)).sort();
    const impossible = step.when.filter(g => flow.returns?.some(r => r.fact === g.fact)).filter(g => {
     const childBase = flow.returns!.find(r => r.fact === g.fact)!.child;
     const childInst = calls.get(key)?.find(c => c.baseChild === childBase)?.child ?? childBase;
     const allowed = TERMINALS.filter(value => g.values.includes(value) !== g.negate);
     return allowed.length > 0 && !allowed.some(value => outcomes.get(childInst)?.has(value));
    });
    if (flow.start.event === "parent" && step.terminal) errors.push({ code: "E7", message: `${rootKey}: ${key}#${step.name}: child terminal ${step.terminal} unreachable from fresh state; called at ${sites.join(", ") || "(parent-start definition)"}` });
    else if (impossible.length) {
     const details = impossible.map(g => {
      const childBase = flow.returns!.find(r => r.fact === g.fact)!.child;
      const childInst = calls.get(key)?.find(c => c.baseChild === childBase)?.child ?? childBase;
      const callSites = flow.steps.filter(s => s.run === childBase).map(s => `${key}#${s.name}`);
      return `${g.fact}${g.negate ? "!=" : "="}${g.values.join("|")} (returns ${[...(outcomes.get(childInst) ?? [])].join("|") || "none"}; called at ${callSites.join(", ")})`;
     });
     errors.push({ code: "E7", message: `${rootKey}: ${key}#${step.name}: impossible child outcomes ${details.join(", ")}` });
    } else errors.push({ code: "E3", message: `${rootKey}: ${key}#${step.name}: step is never current` });
   }
  }
  const good = current.map((s, id) => states[id]!.length === 1 && s?.terminal !== undefined);
  const reverse = Array.from({ length: states.length }, () => [] as number[]);
  for (let id = 0; id < actEdges.length; id++) for (const to of actEdges[id]!) reverse[to]!.push(id);
  const queue = good.flatMap((v, id) => v ? [id] : []);
  for (let i = 0; i < queue.length; i++) for (const from of reverse[queue[i]!]!) if (!good[from]) { good[from] = true; queue.push(from); }
  const stuck = states.flatMap((_, id) => !good[id] && current[id] ? [id] : []);
  if (stuck.length) errors.push({ code: "E4", message: `${rootKey}: no terminal step reachable from ${stuck.length} stack state(s), ${show(stuck[0]!)} via ${path(stuck[0]!)}` });
  for (const [key, v] of violated) errors.push({ code: "E5", message: `${rootKey}: ${key} never line ${v.line + 1} violated at ${show(v.id)} via ${path(v.id)}` });
  reports.set(rootKey, { space, reachable: states.length, transitions, perStep, errors, warnings: [] });
 }
 return reports;
}

/** A declared source owns its sets across all producer paths, not just overlapping matchers (SPEC §13.3). */
function sourceOwnerErrors(flow: Flow): FlowCheckError[] {
 const errors: FlowCheckError[] = [];
 for (const fact of flow.facts) {
  const producers = flow.steps.filter(s => s.sets.includes(fact.name) || [...s.ok, ...s.fail].some(o => o.assign.some(a => a.fact === fact.name)));
  const owner = producers.find(s => s.source)?.source;
  if (owner && producers.some(s => !s.source || s.source.argv.length !== owner.argv.length || s.source.argv.some((word, i) => word !== owner.argv[i]))) {
   errors.push({ code: "E1", message: `source-owned fact "${fact.name}" has an unrelated producer` });
  }
 }
 return errors;
}
