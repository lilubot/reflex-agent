import { dirname, resolve } from "node:path";
import { matchCmd, parseShellSegments, segmentMatchesCmd, type ShellToken } from "./cmd-match.ts";
import { matchGlob } from "./glob.ts";
import { isLearnedStopSource, isOffer } from "./offer.ts";
import { normalizeRoot, sha256 } from "./project.ts";
import { DEFAULT_FIELD, type ActiveFlowRef, type ArgsMatcher, type AtomMatcher, type Config, type Fired, type FlowMatcher, type LinesMatcher, type Reflex, type RegexMatcher, type Signal, type Verdict, type WhenClause } from "../types.ts";

// ponytail: fixed 20k cap on matched input; chunked/streaming matching if huge fields ever matter
export const INPUT_CAP = 20_000;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** An unescaped `$` outside a character class asserts the real end of the field. */
function hasEndAnchor(source: string): boolean {
 let inClass = false;
 for (let i = 0; i < source.length; i++) {
  const char = source[i];
  if (char === "\\") i++;
  else if (char === "]") inClass = false;
  else if (char === "[") inClass = true;
  else if (char === "$" && !inClass) return true;
 }
 return false;
}

/** Bounded matching shared by reflexes and flow transitions (including replay). */
export function testField(matcher: { regex: RegExp; source: string }, value: string): boolean {
 if (value.length <= INPUT_CAP) return matcher.regex.test(value);
 if (hasEndAnchor(matcher.source)) return false;
 return matcher.regex.test(value.slice(0, INPUT_CAP));
}

function matchArgsDotpath(matcher: ArgsMatcher, args: Record<string, unknown> | undefined): boolean {
 if (!args || typeof args !== "object" || Array.isArray(args)) return false;
 let cur: unknown = args;
 for (const seg of matcher.path) {
  if (FORBIDDEN_KEYS.has(seg)) return false;
  if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return false;
  if (!Object.hasOwn(cur, seg)) return false;
  cur = (cur as Record<string, unknown>)[seg];
 }
 const matchScalar = (v: unknown): boolean => {
  if (typeof v === "string") return testField(matcher, v);
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return testField(matcher, String(v));
  return false;
 };
 if (Array.isArray(cur)) return cur.some(matchScalar);
 return matchScalar(cur);
}

/** Single pass over the field's non-empty lines: O(lines + chars), each line tested alone (no cross-line backtracking). */
function matchLines(m: LinesMatcher, value: string): boolean {
 let text = value;
 if (value.length > INPUT_CAP) {
  const cut = value[INPUT_CAP] === "\n" ? INPUT_CAP : value.lastIndexOf("\n", INPUT_CAP - 1);
  if (cut <= 0) return false;
  text = value.slice(0, cut);
 }
 const seen = m.mode === "repeat" ? new Map<string, number>() : undefined;
 let hits = 0;
 for (let start = 0; start <= text.length;) {
  let end = text.indexOf("\n", start);
  if (end < 0) end = text.length;
  if (end > start) {
   const line = text.slice(start, end);
   if (m.regex.test(line)) {
    const n = seen ? (seen.get(line) ?? 0) + 1 : ++hits;
    if (seen) seen.set(line, n);
    if (n >= m.min) return true;
   }
  }
  start = end + 1;
 }
 return false;
}

/** Newline-join `lines`, keeping the NEWEST whole lines that fit in `cap` characters. Matchers only test the
 * first `cap` characters of a field, so an append-only list (the `session_tools` stop field) must drop its
 * oldest lines, not its newest. A single line longer than `cap` keeps its tail. */
export function joinTail(lines: readonly string[], cap = INPUT_CAP): string {
 let size = -1;
 let from = lines.length;
 while (from > 0 && size + 1 + lines[from - 1]!.length <= cap) size += 1 + lines[--from]!.length;
 if (from === lines.length && from > 0) return lines[from - 1]!.slice(-cap);
 return lines.slice(from).join("\n");
}

/** Resolution is external data: the pure evaluator never calls a model or reads a forecast. */
export interface MatcherResolution {
 decisions?: ReadonlyMap<string, boolean>;
 forecastDecisions?: ReadonlyMap<string, boolean>;
 activeFlows?: readonly ActiveFlowRef[];
 kind?: string;
 model?: string;
 env?: string;
 budgetSpent?: number;
 inputBudgetSpent?: number;
}

function flowClauseHolds(clause: Extract<WhenClause, { kind: "flow" }>, activeFlows?: readonly ActiveFlowRef[]): boolean {
 const target = `${clause.scope}/${clause.id}`;
 const matched = activeFlows?.some((ref) => ref.key === target && (clause.step === undefined || ref.step === clause.step)) ?? false;
 return clause.negated ? !matched : matched;
}

/** Runtime metadata check for `kind:`, `model~`, and `env:` `when:` clauses (shared by reflexes and flows). */
export function whenMetadataHolds(when: readonly WhenClause[], ctx: { kind?: string; model?: string; env?: string } = {}): boolean {
 for (const c of when) {
  if (c.kind === "kind") {
   if (!ctx.kind || c.role !== ctx.kind) return false;
  } else if (c.kind === "env") {
   if (!ctx.env || c.name !== ctx.env) return false;
  } else if (c.kind === "model") {
   if (!ctx.model || !testField({ regex: c.regex, source: c.regex.source }, ctx.model)) return false;
  }
 }
 return true;
}

export function eligible(reflex: Reflex, signal: Signal, resolution: MatcherResolution = {}): boolean {
 return reflex.on === signal.event &&
  (signal.fields.error === "1" || !reflex.when.some((c) => c.kind === "failed")) &&
  (signal.fields.sub === "1" || !reflex.when.some((c) => c.kind === "sub")) &&
  reflex.when.every((c) => c.kind !== "flow" || flowClauseHolds(c, resolution.activeFlows)) &&
  whenMetadataHolds(reflex.when, resolution);
}

function evalAtom(
 atom: AtomMatcher,
 signal: Signal,
 defaultField: string,
 reflex?: Reflex,
 seg?: readonly ShellToken[],
 singlePath?: string,
): boolean {
 if (atom.kind === "cmd") {
  if (seg !== undefined) return segmentMatchesCmd(seg, atom);
  return matchCmd(atom, signal.fields.command);
 }
 if (atom.kind === "glob") {
  if (singlePath !== undefined) return matchGlob(atom, singlePath);
  if (signal.paths !== undefined) return signal.paths.some((p) => matchGlob(atom, p));
  return signal.fields.path !== undefined && matchGlob(atom, signal.fields.path);
 }
 if (atom.kind === "args") {
  return matchArgsDotpath(atom, signal.args);
 }
 if (atom.kind === "lines") {
  const raw = signal.fields[atom.field];
  if (raw === undefined) return false;
  if (reflex?.learned && reflex.on === "stop" && raw.length > INPUT_CAP) return false;
  return matchLines(atom, raw);
 }
 const field = atom.field ?? defaultField;
 if (field === "path") {
  if (singlePath !== undefined) return testField(atom, singlePath);
  if (signal.paths !== undefined) return signal.paths.some((path) => testField(atom, path));
 }
 const value = signal.fields[field];
 if (value === undefined) return false;
 if (reflex?.learned && reflex.on === "stop" && value.length > INPUT_CAP) return false;
 if (reflex?.learned && reflex.on === "stop" && isLearnedStopSource(atom.source) && !isOffer(value)) return false;
 return testField(atom, value);
}

export function evalFlowMatcher(
 m: FlowMatcher,
 signal: Signal,
 defaultField = DEFAULT_FIELD[signal.event],
 reflex?: Reflex,
 seg?: readonly ShellToken[],
 singlePath?: string,
): boolean {
 if (m.kind === "and") return m.matchers.every((sub) => evalAtom(sub, signal, defaultField, reflex, seg, singlePath));
 if (m.kind === "or") return m.matchers.some((sub) => evalFlowMatcher(sub, signal, defaultField, reflex, seg, singlePath));
 return evalAtom(m, signal, defaultField, reflex, seg, singlePath);
}

function hasCmdMatcher(m: FlowMatcher | undefined): boolean {
 if (!m) return false;
 if (m.kind === "cmd") return true;
 if (m.kind === "and" || m.kind === "or") return m.matchers.some(hasCmdMatcher);
 return false;
}

function hasPathMatcher(m: FlowMatcher, defaultField: string): boolean {
 if (m.kind === "glob") return true;
 if (m.kind === "regex") return (m.field ?? defaultField) === "path";
 if (m.kind === "and" || m.kind === "or") return m.matchers.some((sub) => hasPathMatcher(sub, defaultField));
 return false;
}

export function evalWithUnless(
 match: FlowMatcher | undefined,
 unless: FlowMatcher | undefined,
 signal: Signal,
 defaultField = DEFAULT_FIELD[signal.event],
 reflex?: Reflex,
): boolean {
 if (unless === undefined) return match === undefined ? true : evalFlowMatcher(match, signal, defaultField, reflex);
 const perPath = signal.paths !== undefined && signal.paths.length > 0 && hasPathMatcher(unless, defaultField);
 const pathsToTest: readonly (string | undefined)[] = perPath ? signal.paths! : [undefined];
 if ((hasCmdMatcher(match) || hasCmdMatcher(unless)) && signal.fields.command !== undefined) {
  const parsed = parseShellSegments(signal.fields.command);
  if (parsed.segments.length > 0) {
   for (const singlePath of pathsToTest) {
    const segExempted = new Array<boolean | undefined>(parsed.segments.length);
    for (let i = 0; i < parsed.segments.length; i++) {
     const seg = parsed.segments[i]!;
     const segRaw = parsed.segmentTexts?.[i];
     const segSignal = segRaw !== undefined ? { ...signal, fields: { ...signal.fields, command: segRaw } } : signal;
     if (match === undefined || evalFlowMatcher(match, segSignal, defaultField, reflex, seg, singlePath)) {
      const uHit = evalFlowMatcher(unless, segSignal, defaultField, reflex, seg, singlePath);
      segExempted[i] = uHit;
      if (!uHit && !parsed.wrapperSegIndices?.has(i)) return true;
     }
    }
    for (let i = 0; i < parsed.segments.length; i++) {
     if (segExempted[i] !== undefined) continue;
     const seg = parsed.segments[i]!;
     const segRaw = parsed.segmentTexts?.[i];
     const segSignal = segRaw !== undefined ? { ...signal, fields: { ...signal.fields, command: segRaw } } : signal;
     segExempted[i] = evalFlowMatcher(unless, segSignal, defaultField, reflex, seg, singlePath);
    }
    const residual = parsed.buildResidual?.(segExempted as boolean[]);
    if (residual !== undefined && residual !== "") {
     const finalCmd = signal.fields.command.length > INPUT_CAP && !parsed.tailExempted?.(segExempted as boolean[])
      ? residual + signal.fields.command.slice(INPUT_CAP)
      : residual;
     const resSignal = { ...signal, fields: { ...signal.fields, command: finalCmd } };
     if (match === undefined || evalFlowMatcher(match, resSignal, defaultField, reflex, undefined, singlePath)) return true;
    }
   }
   return false;
  }
 }
 if (perPath) {
  return signal.paths!.some((p) =>
   (match === undefined || evalFlowMatcher(match, signal, defaultField, reflex, undefined, p)) &&
   !evalFlowMatcher(unless, signal, defaultField, reflex, undefined, p),
  );
 }
 return (match === undefined || evalFlowMatcher(match, signal, defaultField, reflex)) && !evalFlowMatcher(unless, signal, defaultField, reflex);
}

/** True when `rule`'s `unless:` (and optional `llm:` prefilter when `includePrefilter` is true) does not exclude `signal`. */
export function unlessAllowsRule(rule: Reflex, signal: Signal, includePrefilter = true): boolean {
 const def = DEFAULT_FIELD[signal.event];
 const match: FlowMatcher | undefined =
  rule.match.kind === "llm" ? (includePrefilter ? rule.match.prefilter : undefined) : rule.match;
 return evalWithUnless(match, rule.unless, signal, def, rule);
}

/** Deterministic match (or LLM prefilter) + `unless:` exclusion. */
export function regexMatches(reflex: Reflex, signal: Signal, resolution: MatcherResolution = {}): boolean {
 if (!eligible(reflex, signal, resolution)) return false;
 return unlessAllowsRule(reflex, signal, true);
}

export function evaluate(reflexes: Reflex[], signal: Signal, config: Config, resolution: MatcherResolution = {}): Verdict {
 const fired: Fired[] = [];
 const injects: Fired[] = [];
 let block: Fired | undefined;
 let ask: Fired | undefined;

 for (const reflex of reflexes) {
  if (!regexMatches(reflex, signal, resolution)) continue;
  if (reflex.forecast && resolution.forecastDecisions?.get(reflex.hash) !== true) continue;
  if (reflex.match.kind === "llm" && resolution.decisions?.get(reflex.hash) !== true) continue;

  const hit: Fired = { reflex, shadow: reflex.state === "shadow" };
  fired.push(hit);
  if (reflex.state === "shadow") continue; // logs "would have fired", never acts

  if (reflex.do === "block") block ??= hit;
  else if (reflex.do === "ask") ask ??= hit;
  else injects.push(hit);
 }

 if (block || ask) return { inject: [], block, ask: block ? undefined : ask, fired };

 // Budget is skip-and-continue: an oversized body is dropped, a later smaller one may still fit.
 // Selection carries identities; consumers never infer delivery from body text.
 const inject: Fired[] = [];
 let spent = resolution.inputBudgetSpent ?? resolution.budgetSpent ?? 0;
 // Deterministic injects reserve their bodies before any model candidate, regardless of file order.
 for (const kind of ["regex", "llm"] as const) {
  for (const f of injects) {
   if ((f.reflex.match.kind === "llm") !== (kind === "llm") || spent + f.reflex.body.length > config.injectBudget) continue;
   inject.push(f);
   spent += f.reflex.body.length;
  }
 }
 if (inject.some((f) => f.reflex.match.kind === "llm")) {
  const selected = new Set(inject);
  return { inject: injects.filter((f) => selected.has(f)), fired };
 }
 return { inject, fired };
}

/** Learned result hints see true failures; only project lessons are lane-bound. */
export function resultRules(list: Reflex[], lane: string, isError: boolean): Reflex[] {
 return list.filter((r) => !(r.learned && r.on === "result") ||
  (isError && (r.scope !== "project" || (lane !== "" && r.learnedLane === lane))));
}

/** Active learned injects and learned `on: stop` blocks, not user/pack rules, enter the deterministic session control arm. */
export function isHeldOut(r: Reflex, opts: { session: string; learnedDir: string; holdout: number }): boolean {
 return opts.holdout > 0 && r.state === "active" && (r.do === "inject" || (r.do === "block" && r.on === "stop")) &&
  (r.scope === "project" || r.scope === "harness") &&
  normalizeRoot(dirname(resolve(r.path))) === normalizeRoot(resolve(opts.learnedDir)) &&
  parseInt(sha256(`${opts.session}\u0000${r.hash}`).slice(0, 8), 16) / 0x1_0000_0000 < opts.holdout;
}
