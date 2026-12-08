import { homedir, userInfo } from "node:os";
import { basename, isAbsolute } from "node:path";
import { MATCH_FIELDS } from "../types.ts";
import type { AtomMatcher, FlowMatcher, ForecastGate, LinesMatcher, Matcher, RegexMatcher, Reflex, ReflexAction, ReflexError, ReflexEvent, ReflexScope, ReflexState, WhenClause } from "../types.ts";
import { parseCmdMatcher } from "./cmd-match.ts";
import { compileGlob } from "./glob.ts";
import { parseStrictJSON } from "./json.ts";
import { canonicalUnit, hasCatastrophicAmbiguity } from "./nfa.ts";
import { sha256 } from "./project.ts";

// Validation lives here so a bad file becomes data, never an exception in the host.
const EVENTS: readonly ReflexEvent[] = ["prompt", "tool", "result", "stop"];
const ACTIONS: readonly ReflexAction[] = ["inject", "block", "ask"];
const STATES: readonly ReflexState[] = ["shadow", "active"];
const MAX_REGEX = 300;
const REPEAT_FOREVER = 1 << 30;
const ANALYSIS_STEPS = 10_000;
const QUANT_AT = /^(\{\d+(?:,\d*)?\}|[*+?])(\?)?/;

interface Frame {
 open: number;
 close: number;
 kind: "cap" | "non" | "neg" | "lookbehind";
 parent: Frame | undefined;
 bars: number[];
 min: number;
 max: number;
 index: number;
 negative: boolean;
}

function skipClass(s: string, i: number): number {
 let j = i + 1;
 if (s[j] === "^") j += 1;
 while (j < s.length && s[j] !== "]") j += s[j] === "\\" ? 2 : 1;
 return j + 1;
}

function closeOfGroup(s: string, open: number): number {
 let depth = 0;
 for (let j = open; j < s.length; j++) {
  const d = s[j]!;
  if (d === "\\") j++;
  else if (d === "[") j = skipClass(s, j) - 1;
  else if (d === "(") depth++;
  else if (d === ")" && --depth === 0) return j + 1;
 }
 return -1;
}

function headLength(s: string, open: number): number {
 const named = /^\(\?<[A-Za-z_$][\w$]*>/.exec(s.slice(open));
 if (named) return named[0].length;
 if (s.startsWith("(?<=", open) || s.startsWith("(?<!", open)) return 4;
 return s.startsWith("(?:", open) || s.startsWith("(?=", open) || s.startsWith("(?!", open) ? 3 : 1;
}

function splitAlternatives(body: string): string[] {
 const parts: string[] = [];
 let depth = 0, start = 0;
 for (let i = 0; i < body.length; i++) {
  const c = body[i]!;
  if (c === "\\") i += 1;
  else if (c === "[") i = skipClass(body, i) - 1;
  else if (c === "(") depth += 1;
  else if (c === ")") depth -= 1;
  else if (c === "|" && depth === 0) {
   parts.push(body.slice(start, i));
   start = i + 1;
  }
 }
 parts.push(body.slice(start));
 return parts;
}

function atomEnd(s: string, i: number): number {
 const c = s[i]!;
 if (c === "\\") {
  const m = /^\\(?:u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|c[A-Za-z]|k<[A-Za-z_$][\w$]*>|[1-9]\d*)/.exec(s.slice(i));
  return m ? i + m[0].length : Math.min(i + 2, s.length);
 }
 if (c === "[") return Math.min(skipClass(s, i), s.length);
 if (c === "(") {
  const close = closeOfGroup(s, i);
  return close > 0 ? close : s.length;
 }
 return i + 1;
}

function repeatsVariably(quant: string): boolean {
 if (quant === "*" || quant === "+" || quant === "?") return true;
 const m = /^\{(\d+)(?:(,)(\d*))?\}$/.exec(quant);
 if (!m) return false;
 const min = Number(m[1]);
 if (m[2] === undefined) return min > 1;
 if (m[3] === "") return true;
 const max = Number(m[3]);
 return max > 1 || (min === 0 && max === 1);
}

/** Normalize `\k` when no named groups exist and decimal escapes > total captures to octal/literal form. */
function normalizeEscapes(source: string): { scan: string; hasBadGroupName: boolean } {
 let total = 0, hasNamed = false, hasBadGroupName = false;
 for (let i = 0; i < source.length; i++) {
  const c = source[i]!;
  if (c === "\\") { i += 1; continue; }
  if (c === "[") { i = skipClass(source, i) - 1; continue; }
  if (c === "(") {
   if (source.startsWith("(?<", i) && !source.startsWith("(?<=", i) && !source.startsWith("(?<!", i)) {
    if (!/^\(\?<[A-Za-z_][A-Za-z0-9_]*>/.test(source.slice(i))) hasBadGroupName = true;
    hasNamed = true;
    total += 1;
   } else if (source[i + 1] !== "?") {
    total += 1;
   }
  }
 }
 if (hasBadGroupName) return { scan: source, hasBadGroupName: true };
 let out = "";
 let inClass = false;
 for (let i = 0; i < source.length; ) {
  const c = source[i]!;
  if (c === "\\" && i + 1 < source.length) {
   const next = source[i + 1]!;
   if (next === "k" && !hasNamed) {
    out += "k";
    i += 2;
   } else if (next >= "0" && next <= "9") {
    const digits = /^\d+/.exec(source.slice(i + 1))![0];
    if (!inClass && next !== "0" && Number(digits) <= total) {
     out += "\\" + digits;
     i += 1 + digits.length;
    } else if (next === "8" || next === "9") {
     out += next;
     i += 2;
    } else {
     const octal = /^(?:[0-3][0-7]{0,2}|[4-7][0-7]?)/.exec(digits)![0];
     out += "\\x" + parseInt(octal, 8).toString(16).padStart(2, "0");
     i += 1 + octal.length;
    }
   } else {
    out += source.slice(i, i + 2);
    i += 2;
   }
   continue;
  }
  if (c === "[" && !inClass) inClass = true;
  else if (c === "]" && inClass) inClass = false;
  out += c;
  i += 1;
 }
 return { scan: out, hasBadGroupName: false };
}

function oversizedFoldRange(source: string): boolean {
 const unitOf = (atom: string): number => {
  let value: number | undefined;
  if (!atom.startsWith("\\")) value = atom.codePointAt(0);
  else {
   const m = /^\\(?:u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2})|c([A-Za-z]))/.exec(atom);
   if (m) value = m[3] !== undefined ? (m[3]!.toUpperCase().codePointAt(0)! % 32) : parseInt(m[1] ?? m[2]!, 16);
   else if (/^\\[nrtfv0b]$/.test(atom)) value = ({ n: 10, r: 13, t: 9, f: 12, v: 11, b: 8, "0": 0 } as Record<string, number>)[atom[1]!];
   else if (atom.length === 2) value = atom[1]!.codePointAt(0);
  }
  if (value === undefined) return -1;
  return value > 0xffff ? 0xd800 + ((value - 0x10000) >> 10) : value;
 };
 for (let i = 0; i < source.length; ) {
  const c = source[i]!;
  if (c === "\\") { i += 2; continue; }
  if (c !== "[") { i += 1; continue; }
  let j = i + 1;
  if (source[j] === "^") j += 1;
  while (j < source.length && source[j] !== "]") {
   const a = /^\\(?:u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|c[A-Za-z]|[^])/.exec(source.slice(j))?.[0]
    ?? String.fromCodePoint(source.codePointAt(j)!);
   j += a.length;
   if (source[j] !== "-" || j + 1 >= source.length || source[j + 1] === "]" || /^\\[dDsSwW]$/.test(a)) continue;
   const b = /^\\(?:u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|c[A-Za-z]|[^])/.exec(source.slice(j + 1))?.[0]
    ?? String.fromCodePoint(source.codePointAt(j + 1)!);
   j += 1 + b.length;
   if (/^\\[dDsSwW]$/.test(b)) continue;
   const lo = unitOf(a), hi = unitOf(b);
   if (lo >= 0 && hi >= 0 && hi - lo > 4096 && hi > 0xdfff) {
    for (let u = lo; u <= hi; u++) {
     const folded = canonicalUnit(u);
     if (folded < lo || folded > hi) return true;
    }
   }
  }
  i = j + 1;
 }
 return false;
}

/** Pinned JS/legacy-dialect checks for lookbehind width/capture/reset boundaries, bounded by ANALYSIS_STEPS (#180). */
function violatesPinnedDialect(source: string): boolean {
 const { scan, hasBadGroupName } = normalizeEscapes(source);
 if (hasBadGroupName || oversizedFoldRange(source)) return true;

 const captures = new Map<number, Frame>();
 const names = new Map<string, number>();
 const refs: { pos: number; target: number; name?: string }[] = [];
 const lookbehinds: { open: number; close: number; body: string; repeatedCaptures: Set<number> }[] = [];
 const root: Frame = { open: -1, close: scan.length, kind: "non", parent: undefined, bars: [], min: 1, max: 1, index: 0, negative: false };
 const stack: Frame[] = [root];
 const heldCaptures: number[][] = [[]];
 let total = 0;

 for (let i = 0; i < scan.length; i++) {
  const c = scan[i]!;
  if (c === "\\") {
   const k = /^\\k<([A-Za-z_][A-Za-z0-9_]*)>/.exec(scan.slice(i));
   if (k) { refs.push({ pos: i, target: names.get(k[1]!) ?? -1, name: k[1]! }); i += k[0].length - 1; continue; }
   const d = /^\\([1-9]\d*)/.exec(scan.slice(i));
   if (d) { refs.push({ pos: i, target: Number(d[1]) }); i += d[0].length - 1; continue; }
   i += 1;
  } else if (c === "[") {
   i = skipClass(scan, i) - 1;
  } else if (c === "(") {
   const group = /^\(\?<([A-Za-z_][A-Za-z0-9_]*)>/.exec(scan.slice(i));
   const isLb = scan.startsWith("(?<=", i) || scan.startsWith("(?<!", i);
   const kind: Frame["kind"] = isLb ? "lookbehind" : scan.startsWith("(?!", i) ? "neg" : group || scan[i + 1] !== "?" ? "cap" : "non";
   const frame: Frame = {
    open: i, close: scan.length, kind, parent: stack[stack.length - 1], bars: [],
    min: 1, max: 1, index: 0, negative: scan.startsWith("(?!", i) || scan.startsWith("(?<!", i),
   };
   if (kind === "cap") {
    frame.index = ++total;
    captures.set(total, frame);
    if (group) names.set(group[1]!, total);
   }
   stack.push(frame);
   heldCaptures.push([]);
  } else if (c === "|" && stack.length > 0) {
   stack[stack.length - 1]!.bars.push(i);
  } else if (c === ")" && stack.length > 1) {
   const frame = stack.pop()!;
   const innerCaps = heldCaptures.pop()!;
   frame.close = i;
   const q = /^(?:(\*)|(\+)|(\?)|\{(\d+)(?:(,)(\d*))?\})/.exec(scan.slice(i + 1));
   if (q) {
    if (q[1]) [frame.min, frame.max] = [0, REPEAT_FOREVER];
    else if (q[2]) [frame.min, frame.max] = [1, REPEAT_FOREVER];
    else if (q[3]) [frame.min, frame.max] = [0, 1];
    else { frame.min = Number(q[4]); frame.max = q[6] ? Number(q[6]) : q[5] ? REPEAT_FOREVER : frame.min; }
   }
   const contained = frame.index > 0 ? [frame.index, ...innerCaps] : innerCaps;
   if (frame.kind === "lookbehind") {
    const repeatedCaptures = new Set<number>();
    const varScan = (sub: string, baseIdx: number) => {
     const own: number[] = [];
     const grp: number[][] = [];
     let idx = baseIdx;
     for (let k = 0; k < sub.length; k++) {
      const ch = sub[k]!;
      if (ch === "\\") k += 1;
      else if (ch === "[") k = skipClass(sub, k) - 1;
      else if (ch === "(") {
       const isCap = /^\(\?<[A-Za-z_][A-Za-z0-9_]*>/.test(sub.slice(k)) || sub[k + 1] !== "?";
       own.push(isCap ? ++idx : 0);
       grp.push([]);
      } else if (ch === ")" && grp.length > 0) {
       const g = grp.pop()!, self = own.pop()!;
       const all = self ? [self, ...g] : g;
       const mq = /^(?:[+*?]|\{\d+(?:,\d*)?\})/.exec(sub.slice(k + 1));
       if (mq && repeatsVariably(mq[0])) for (const id of all) repeatedCaptures.add(id);
       if (grp.length > 0) grp[grp.length - 1]!.push(...all);
      }
     }
    };
    const prevCaps = total - contained.length;
    varScan(scan.slice(frame.open + 4, i), prevCaps);
    lookbehinds.push({ open: frame.open, close: i, body: scan.slice(frame.open + 4, i), repeatedCaptures });
   } else if (heldCaptures.length > 0) {
    heldCaptures[heldCaptures.length - 1]!.push(...contained);
   }
  }
 }

 const validRefs = refs
  .map((r) => ({ pos: r.pos, target: r.name !== undefined ? (names.get(r.name) ?? -1) : r.target }))
  .filter((r) => r.target >= 1 && r.target <= total);
 for (const lb of lookbehinds) {
  if (validRefs.some((r) => lb.repeatedCaptures.has(r.target))) return true;
 }

 const branchOf = (frame: Frame, pos: number) => frame.bars.filter((bar) => bar < pos).length;
 const mayBeUnset = (frame: Frame, pos: number): boolean => {
  if (frame.min === 0) return true;
  for (let outer = frame.parent; outer !== undefined; outer = outer.parent) {
   if (outer.negative) return true;
   if (outer.open < pos && pos < outer.close) {
    if (outer.bars.length > 0 && branchOf(outer, frame.open) !== branchOf(outer, pos)) return true;
   } else if (outer.bars.length > 0 || outer.min === 0) return true;
  }
  return false;
 };
 const unsetByReset = (frame: Frame, pos: number): boolean => {
  const chain: Frame[] = [];
  for (let outer = frame.parent; outer !== undefined; outer = outer.parent) {
   if (outer.max > 1) {
    const inside = outer.open < pos && pos < outer.close;
    if (outer.bars.length > 0 && (!inside || branchOf(outer, frame.open) !== branchOf(outer, pos))) return true;
    for (const inner of chain) {
     if (inner.open < pos && pos < inner.close) {
      if (inner.bars.length > 0 && branchOf(inner, frame.open) !== branchOf(inner, pos)) return true;
     } else if (inner.bars.length > 0 || inner.min === 0 || inner.negative) return true;
    }
    if (frame.min === 0) return true;
   }
   chain.push(outer);
  }
  return false;
 };

 const activeWidth = new Set<number>();
 const widths = new Map<number, number | undefined>();
 let widthSteps = 0;
 let nullSteps = 0;
 let exhausted = false;

 const resolveWidth = (esc: string, pos?: number): number | undefined => {
  if (++widthSteps > ANALYSIS_STEPS) { exhausted = true; return undefined; }
  const named = /^\\k<([^>]*)>/.exec(esc);
  const index = named ? names.get(named[1]!) : Number(esc.slice(1));
  if (index === undefined) return undefined;
  if (!named && index > total) return 1;
  const frame = captures.get(index)!;
  if (pos !== undefined && pos < frame.close) return 0;
  if (activeWidth.has(index)) return undefined;
  const start = frame.open + headLength(scan, frame.open);
  let width: number | undefined;
  if (!activeWidth.size && widths.has(index)) width = widths.get(index);
  else {
   activeWidth.add(index);
   width = fixedWidth(scan.slice(start, frame.close), start);
   activeWidth.delete(index);
   if (!activeWidth.size) widths.set(index, width);
  }
  if (pos !== undefined && width !== undefined && width !== 0 &&
   !lookbehinds.some((l) => l.open < pos && pos < l.close) &&
   (mayBeUnset(frame, pos) || unsetByReset(frame, pos))) return undefined;
  return width;
 };

 const fixedWidth = (s: string, base?: number): number | undefined => {
  const alts = splitAlternatives(s);
  if (alts.length > 1) {
   let offset = 0;
   const set = new Set(alts.map((alt) => {
    const w = fixedWidth(alt, base === undefined ? undefined : base + offset);
    offset += alt.length + 1;
    return w;
   }));
   const [only] = [...set];
   return set.size === 1 && only !== undefined ? only : undefined;
  }
  let sum = 0;
  for (let i = 0; i < s.length; ) {
   const c = s[i]!;
   let w: number | undefined = 1;
   if (c === "\\") {
    const ref = /^\\(?:k<[A-Za-z_$][\w$]*>|[1-9]\d*)/.exec(s.slice(i));
    if (ref) { w = resolveWidth(ref[0], base === undefined ? undefined : base + i); i += ref[0].length; }
    else {
     const m = /^\\(?:u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|c[A-Za-z])/.exec(s.slice(i));
     if (m) i += m[0].length;
     else { w = s[i + 1] === "b" || s[i + 1] === "B" ? 0 : 1; i += 2; }
    }
   } else if (c === "[") i = skipClass(s, i);
   else if (c === "(") {
    const close = closeOfGroup(s, i);
    if (close < 0) return undefined;
    const look = /^\((?:\?<=|\?<!|\?=|\?!)/.exec(s.slice(i));
    const head = look ? look[0].length : headLength(s, i);
    w = look ? 0 : fixedWidth(s.slice(i + head, close - 1), base === undefined ? undefined : base + i + head);
    i = close;
   } else if (c === "^" || c === "$") { w = 0; i += 1; }
   else i += 1;
   const q = /^(?:\{([0-9]+)\}|\{([0-9]+),([0-9]*)\}|[*+?])\??/.exec(s.slice(i));
   if (q) {
    i += q[0].length;
    const never = q[1] !== undefined ? Number(q[1]) === 0 : q[2] !== undefined && q[3] !== "" && Number(q[3]) === 0;
    if (never) w = 0;
    else if (w) {
     if (q[1] !== undefined) w *= Number(q[1]);
     else if (q[2] !== undefined && q[3] !== "" && Number(q[3]) === Number(q[2])) w *= Number(q[2]);
     else return undefined;
    }
   }
   if (w === undefined) return undefined;
   sum += w;
  }
  return sum;
 };

 const nullable = (s: string, base: number, active: ReadonlySet<number> = new Set()): boolean => {
  if (++nullSteps > ANALYSIS_STEPS) { exhausted = true; return false; }
  const alts = splitAlternatives(s);
  if (alts.length > 1) {
   let off = 0;
   for (const alt of alts) {
    if (nullable(alt, base + off, active)) return true;
    off += alt.length + 1;
   }
   return false;
  }
  for (let i = 0; i < s.length; ) {
   let end = atomEnd(s, i);
   const atom = s.slice(i, end);
   let empty = false;
   if (atom[0] === "(") {
    const h = headLength(s, i);
    empty = /^\((?:\?=|\?!|\?<=|\?<!)/.test(atom) || nullable(atom.slice(h, -1), base + i + h, active);
   } else if (atom[0] === "\\") {
    const rm = /^\\(?:k<([^>]*)>|([1-9]\d*))$/.exec(atom);
    if (atom === "\\b" || atom === "\\B") empty = true;
    else if (rm) {
     const target = rm[1] !== undefined ? names.get(rm[1]) : Number(rm[2]);
     if (target === undefined) empty = true;
     else if (rm[1] === undefined && target > total) empty = false;
     else {
      const f = captures.get(target)!;
      if (base + i < f.close || active.has(target) || mayBeUnset(f, base + i)) empty = true;
      else {
       const st = f.open + headLength(scan, f.open);
       empty = nullable(scan.slice(st, f.close), st, new Set([...active, target]));
      }
     }
    }
   } else empty = atom === "^" || atom === "$";
   const q = QUANT_AT.exec(s.slice(end));
   if (q) { end += q[0].length; empty = empty || q[1] === "*" || q[1] === "?" || /^\{0\b/.test(q[1]!); }
   if (!empty) return false;
   i = end;
  }
  return true;
 };

 for (const lb of lookbehinds) {
  for (const branch of splitAlternatives(lb.body)) {
   if (fixedWidth(branch) !== undefined) continue;
   if (branch.length === 0) return true;
   const end = atomEnd(branch, 0);
   const q = QUANT_AT.exec(branch.slice(end));
   if (!q || end + q[0].length !== branch.length) return true;
   if (/^(?:[*?]|\{0(?:,0?)?\})$/.test(q[1]!)) continue;
   const win = /^\{(\d+),(\d+)\}$/.exec(q[1]!);
   if (win && Number(win[2]) - Number(win[1]) > 32) return true;
   const atom = branch.slice(0, end);
   const inner = atom[0] === "(" && !/^\((?:\?=|\?!|\?<=|\?<!)/.test(atom)
    ? atom.slice(headLength(atom, 0), -1)
    : /^\((?:\?=|\?!|\?<=|\?<!)/.test(atom) ? "" : "x";
   if (fixedWidth(inner) === undefined) return true;
  }
 }

 const resetRejected = validRefs.some(({ pos, target }) => {
  const frame = captures.get(target)!;
  for (let loop: Frame | undefined = frame; loop !== undefined; loop = loop.parent) {
   const start = loop.open + headLength(scan, loop.open);
   if (loop.max > loop.min && nullable(scan.slice(start, loop.close), start)) return true;
  }
  if (lookbehinds.some((l) => l.open < pos && pos < l.close && l.open < frame.open && frame.open < l.close)) return true;
  if (lookbehinds.some((l) => l.open < pos && pos < l.close)) {
   if (pos < frame.close || mayBeUnset(frame, pos) || unsetByReset(frame, pos)) return true;
   const head = /^\(\?<[A-Za-z_$][\w$]*>/.exec(scan.slice(frame.open));
   const start = frame.open + (head ? head[0].length : 1);
   return fixedWidth(scan.slice(start, frame.close), start) === undefined;
  }
  if (pos < frame.close) return false;
  return unsetByReset(frame, pos);
 });
 return resetRejected || exhausted;
}

/** Bounded ReDoS + pinned dialect validation for regex matchers (SPEC §2). */
function invalidRegex(source: string): boolean {
 try {
  new RegExp(source, "i");
 } catch {
  return true;
 }
 return hasCatastrophicAmbiguity(source) || violatesPinnedDialect(source);
}

/** Loose detector: any `count>=` / `repeat>=` head is a line matcher, so a malformed one is a load error, never a bare regex. */
const LINES_START = /^(?:count|repeat)>=/;
const LINES_HEAD = /^(count|repeat)>=(\d*):/;
const LINES_FIELDS: readonly string[] = ["session_tools", "tools"];

/** `count>=<N>:<field>~<regex>` / `repeat>=<N>:<field>~<regex>`; N in 2..1000, per-line regex through the same gates as `field~regex`. */
function parseLinesMatcher(raw: string): LinesMatcher | string {
 const head = LINES_HEAD.exec(raw);
 if (!head) return `invalid line matcher "${raw.slice(0, 40)}" (expected count>=<N>:<field>~<regex> or repeat>=<N>:<field>~<regex>)`;
 const min = head[2] === "" ? NaN : Number(head[2]);
 if (!(min >= 2 && min <= 1000)) return `line matcher threshold must be an integer in range 2..1000, got "${head[2]}"`;
 const rest = raw.slice(head[0].length);
 const tilde = rest.indexOf("~");
 if (tilde < 0) return `invalid line matcher "${raw.slice(0, 40)}" (missing <field>~<regex>)`;
 const field = rest.slice(0, tilde);
 if (field !== "session_tools" && field !== "tools") return `line matcher field must be one of ${LINES_FIELDS.join(", ")}, got "${field}"`;
 const source = rest.slice(tilde + 1);
 if (!source) return "match has no regex (an empty pattern would match everything)";
 if (source.length > MAX_REGEX) return `match regex is ${source.length} chars, cap ${MAX_REGEX}`;
 if (invalidRegex(source)) return `invalid match regex /${source}/`;
 return { kind: "lines", mode: head[1] === "count" ? "count" : "repeat", min, field, regex: new RegExp(source, "i"), source };
}

/** Line matchers read the multi-line stop fields only; any event whose field set lacks the field rejects at load. */
function linesFieldProblem(m: LinesMatcher, fields: readonly string[]): string | undefined {
 return fields.includes(m.field) ? undefined : `line matcher field "${m.field}" is not one of ${fields.join(", ")} for this event (stop only)`;
}

/** Parse one `field~regex`, bare `<regex>`, `cmd "..."`, `path_glob:...`, `args.<dotpath>~...`, or `llm:"..."` matcher. */
export function parseMatcher(raw: string): Matcher | string {
 if (raw.startsWith("llm:")) {
  try {
   const predicate: unknown = JSON.parse(raw.slice(4));
   if (typeof predicate !== "string" || predicate.length < 1 || predicate.length > 300 ||
    predicate.trim() === "" || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(predicate)) return "invalid llm predicate";
   return { kind: "llm", predicate };
  } catch {
   return "llm predicate must be one JSON double-quoted string";
  }
 }
 if (raw === "cmd" || raw.startsWith("cmd ") || raw.startsWith('cmd"')) {
  return parseCmdMatcher(raw);
 }
 if (raw.startsWith("path_glob:")) {
  return compileGlob(raw.slice("path_glob:".length));
 }
 if (LINES_START.test(raw)) return parseLinesMatcher(raw);
 if (raw.startsWith("args.")) {
  const tilde = raw.indexOf("~");
  if (tilde < 0) return `invalid args matcher "${raw}" (missing ~<regex>)`;
  const dotpath = raw.slice(5, tilde);
  const source = raw.slice(tilde + 1);
  if (!dotpath) return "invalid args dotpath (empty)";
  const segments = dotpath.split(".");
  if (segments.length > 16 || segments.some((s) => !/^[A-Za-z0-9_-]{1,64}$/.test(s))) {
   return `invalid args dotpath "${dotpath}"`;
  }
  if (!source) return "match has no regex (an empty pattern would match everything)";
  if (source.length > MAX_REGEX) return `match regex is ${source.length} chars, cap ${MAX_REGEX}`;
  if (invalidRegex(source)) return `invalid match regex /${source}/`;
  return { kind: "args", path: segments, regex: new RegExp(source, "i"), source };
 }
 let field: string | undefined;
 let source = raw;
 const tilde = raw.indexOf("~");
 if (tilde > 0 && /^[a-z_]+$/.test(raw.slice(0, tilde))) {
  field = raw.slice(0, tilde);
  source = raw.slice(tilde + 1);
 }
 if (!source) return "match has no regex (an empty pattern would match everything)";
 if (source.length > MAX_REGEX) return `match regex is ${source.length} chars, cap ${MAX_REGEX}`;
 if (invalidRegex(source)) return `invalid match regex /${source}/`;
 return { kind: "regex", field, regex: new RegExp(source, "i"), source };
}

export const CONDITION_PREFIX = /^[a-z_]+~/;
const QUANTIFIER_BRACE = /^\{\d+,\d*\}/;

function isExplicitConditionStart(raw: string): boolean {
 const s = raw.trimStart();
 return CONDITION_PREFIX.test(s) || s === "cmd" || s.startsWith("cmd ") || s.startsWith('cmd"') ||
  s.startsWith("path_glob:") || s.startsWith("args.") || LINES_START.test(s);
}

/** Splits `raw` on top-level `sep` (`","` or `"|"`) outside `\x` escapes, `[...]` classes, `(...)` groups, `"..."` quotes, and `{m,n}`/`{m,}` quantifiers. */
function splitTopLevel(raw: string, sep: "," | "|"): string[] {
 if (!raw.includes(sep)) return [raw.trim()];
 const parts: string[] = [];
 let start = 0;
 let atomStart = 0;
 let depth = 0;
 let inQuote = false;
 let i = 0;
 while (i < raw.length) {
  const c = raw[i]!;
  if (inQuote) {
   if (c === "\\") { i += 2; continue; }
   if (c === '"') inQuote = false;
   i += 1;
   continue;
  }
  if (c === "\\") {
   i += 2;
   continue;
  }
  if (c === '"' && depth === 0 && raw.slice(atomStart, i).trim() === "cmd") {
   inQuote = true;
   i += 1;
   continue;
  }
  if (c === "[") {
   i = skipClass(raw, i);
   continue;
  }
  if (c === "(") {
   depth += 1;
   i += 1;
   continue;
  }
  if (c === ")") {
   if (depth > 0) depth -= 1;
   i += 1;
   continue;
  }
  if (c === "{" && sep === ",") {
   const q = QUANTIFIER_BRACE.exec(raw.slice(i));
   if (q) {
    i += q[0].length;
    continue;
   }
  }
  if (depth === 0 && (c === "," || c === "|")) atomStart = i + 1;
  if (c === sep && depth === 0) {
   parts.push(raw.slice(start, i).trim());
   start = i + 1;
  }
  i += 1;
 }
 parts.push(raw.slice(start).trim());
 return parts;
}

/** Returns trimmed condition parts when `raw` is a comma-AND multi-matcher, else undefined. */
export function splitMultiMatcher(raw: string): string[] | undefined {
 if (!raw.includes(",") || !isExplicitConditionStart(raw)) return undefined;
 const parts = splitTopLevel(raw, ",");
 return parts.length > 1 && parts.every((part) => isExplicitConditionStart(part)) ? parts : undefined;
}

export const isMultiMatcher = (raw: string): boolean => splitMultiMatcher(raw) !== undefined;

export function splitPipeMatcher(raw: string): string[] | undefined {
 if (!raw.includes("|") || !isExplicitConditionStart(raw)) return undefined;
 const parts = splitTopLevel(raw, "|");
 return parts.length > 1 && parts.every((part) => isExplicitConditionStart(part)) ? parts : undefined;
}

/** Comma-AND of `field~regex` conditions; fields must be distinct and valid for the target field set. */
export function parseFieldMultiMatcher(raw: string, fields: readonly string[]): { kind: "and"; matchers: RegexMatcher[] } | string {
 const matchers: RegexMatcher[] = [];
 const seen = new Set<string>();
 for (const cond of splitTopLevel(raw, ",")) {
  if (!cond) return "match condition is empty";
  const m = parseMatcher(cond);
  if (typeof m === "string") return m;
  if (m.kind !== "regex" || m.field === undefined) return "match conditions need a field~ prefix";
  if (!fields.includes(m.field)) return `field "${m.field}" is not one of ${fields.join(", ")}`;
  if (seen.has(m.field)) return `match repeats field "${m.field}"`;
  seen.add(m.field);
  matchers.push(m);
 }
 return { kind: "and", matchers };
}

function parseAtomOrAnd(raw: string, fields: readonly string[], allowToolV11: boolean, llmMsg: string, checkSingleField = true): FlowMatcher | string {
 const parts = splitMultiMatcher(raw);
 if (parts) {
  const matchers: AtomMatcher[] = [];
  const seen = new Set<string>();
  for (const cond of parts) {
   if (!cond) return "match condition is empty";
   const m = parseMatcher(cond);
   if (typeof m === "string") return m;
   if (m.kind === "llm") return llmMsg;
   if (m.kind === "lines") {
    const problem = linesFieldProblem(m, fields);
    if (problem) return problem;
   } else if (m.kind === "regex") {
    if (m.field === undefined) return "match conditions need a field~ prefix";
    if (!fields.includes(m.field)) return `field "${m.field}" is not one of ${fields.join(", ")}`;
    if (seen.has(m.field)) return `match repeats field "${m.field}"`;
    seen.add(m.field);
   } else {
    if (m.kind === "and" || m.kind === "or") return "nested compound matcher is not allowed";
    if (!allowToolV11) return `${m.kind === "cmd" ? "cmd" : m.kind === "glob" ? "path_glob" : "args"} matcher applies only to tool events`;
    if (m.kind === "args") {
     const key = `args.${m.path.join(".")}`;
     if (seen.has(key)) return `match repeats field "${key}"`;
     seen.add(key);
    }
   }
   matchers.push(m);
  }
  return { kind: "and", matchers };
 }
 const m = parseMatcher(raw);
 if (typeof m === "string") return m;
 if (m.kind === "llm") return llmMsg;
 if (m.kind === "and" || m.kind === "or") return "nested compound matcher is not allowed";
 if (m.kind === "lines") {
  const problem = linesFieldProblem(m, fields);
  if (problem) return problem;
 } else if (m.kind === "regex") {
  if (checkSingleField && m.field !== undefined && !fields.includes(m.field)) return `field "${m.field}" is not one of ${fields.join(", ")}`;
 } else if (!allowToolV11) {
  return `${m.kind === "cmd" ? "cmd" : m.kind === "glob" ? "path_glob" : "args"} matcher applies only to tool events`;
 }
 return m;
}

/** Parse a deterministic `FlowMatcher` (`regex`, `cmd`, `path_glob:`, `args.`, `,` AND, `|` OR; never `llm:`). */
export function parseFlowMatcherExpr(raw: string, fields: readonly string[], allowToolV11: boolean, llmMsg = "llm predicates are not allowed in flows", checkSingleField = true): FlowMatcher | string {
 const trimmed = raw.trim();
 if (!trimmed) return "match has no regex (an empty pattern would match everything)";
 const branches = splitPipeMatcher(trimmed);
 if (branches) {
  const matchers: FlowMatcher[] = [];
  for (const branch of branches) {
   const parsed = parseAtomOrAnd(branch, fields, allowToolV11, llmMsg, checkSingleField);
   if (typeof parsed === "string") return parsed;
   matchers.push(parsed);
  }
  return { kind: "or", matchers };
 }
 return parseAtomOrAnd(trimmed, fields, allowToolV11, llmMsg, checkSingleField);
}

/** Forecast frontmatter is data, not a path or permission to call a model. */
export function parseForecast(raw: string): ForecastGate | string {
 try {
  const value: unknown = parseStrictJSON(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) return "invalid forecast gate";
  const o = value as Record<string, unknown>;
  if (Object.keys(o).sort().join(",") !== "failure_cost_usd,flow,min_samples,min_value_usd,step") return "invalid forecast fields";
  if (typeof o.flow !== "string" || !/^(?:project|user|pack)\/[A-Za-z0-9._/-]+$/.test(o.flow) ||
   o.flow.split("/").some((part) => part === "." || part === ".." || part === "") ||
   typeof o.step !== "string" || !/^[A-Za-z0-9_-]+$/.test(o.step) ||
   typeof o.min_samples !== "number" || !Number.isSafeInteger(o.min_samples) || o.min_samples < 1 ||
   typeof o.failure_cost_usd !== "number" || !Number.isFinite(o.failure_cost_usd) || o.failure_cost_usd <= 0 ||
   typeof o.min_value_usd !== "number" || !Number.isFinite(o.min_value_usd) || o.min_value_usd < 0) return "invalid forecast gate";
  return o as unknown as ForecastGate;
 } catch {
  return "forecast must be one JSON object";
 }
}

const COMPILED_FOOTER = /^<!-- reflex: compiled skill=[A-Za-z0-9._-]+ sha256=[0-9a-f]{64}(?: body-tokens=[0-9]+)? -->$/;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

function insideOpenFence(lines: string[]): boolean {
 let open: { char: string; length: number } | undefined;
 for (const line of lines) {
  const marker = FENCE_LINE.exec(line);
  if (!open) {
   if (marker && !(marker[1]![0] === "`" && line.slice(marker[0]!.length).includes("`"))) {
    open = { char: marker[1]![0]!, length: marker[1]!.length };
   }
  } else if (marker && marker[1]![0]! === open.char && marker[1]!.length >= open.length && FENCE_CLOSE.test(line)) {
   open = undefined;
  }
 }
 return open !== undefined;
}

export function trailingCompiledFooter(content: string): string | undefined {
 const lines = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
 let end = lines.length;
 while (end > 0 && lines[end - 1]!.trim() === "") end--;
 if (end < 1 || !COMPILED_FOOTER.test(lines[end - 1]!.trimEnd()) || insideOpenFence(lines.slice(0, end - 1))) return undefined;
 return lines[end - 1]!.trimEnd();
}

export function stripCompiledFooter(body: string): string {
 const lines = body.replace(/\r\n/g, "\n").split("\n");
 let end = lines.length;
 while (end > 1 && lines[end - 1]!.trim() === "") end--;
 if (end < 2 || !COMPILED_FOOTER.test(lines[end - 1]!.trimEnd()) || insideOpenFence(lines.slice(0, end - 1))) return body;
 return lines.slice(0, end - 1).join("\n").trim();
}

/** Valid role (`kind:`) or environment (`env:`) identifier token (SPEC §3, §12.1). */
export const VALID_ROLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Comma-separated AND of `has:<file>` | `remote~<regex>` | `failed` | `sub` | `flow:<scope>/<id>[#<step>]` | `!flow:...` | `kind:<role>` | `model~<regex>` | `env:<name>`. */
export function parseWhen(raw: string): WhenClause[] | string {
 const clauses: WhenClause[] = [];
 for (const part of splitTopLevel(raw, ",")) {
  const clause = part.trim();
  if (clause.startsWith("has:")) {
   const file = clause.slice(4).trim();
   if (!file) return `when clause "${clause}" has no file`;
   if (isAbsolute(file) || file.split(/[\\/]/).includes("..")) return `when clause "${clause}" must name a path inside the repo`;
   clauses.push({ kind: "has", file });
  } else if (clause.startsWith("remote~")) {
   const source = clause.slice(7).trim();
   if (source.startsWith("llm:")) return "llm predicates are not allowed in when: remote";
   if (!source) return `when clause "${clause}" has no regex`;
   if (source.length > MAX_REGEX) return `remote regex is ${source.length} chars, cap ${MAX_REGEX}`;
   if (invalidRegex(source)) return `invalid remote regex /${source}/`;
   clauses.push({ kind: "remote", regex: new RegExp(source, "i") });
  } else if (clause.startsWith("kind:")) {
   const role = clause.slice(5).trim();
   if (!role) return `when clause "${clause}" has no role`;
   if (!VALID_ROLE_ID.test(role)) return `when clause "${clause}" has invalid role "${role}"`;
   clauses.push({ kind: "kind", role });
  } else if (clause.startsWith("env:")) {
   const name = clause.slice(4).trim();
   if (!name) return `when clause "${clause}" has no env`;
   if (!VALID_ROLE_ID.test(name)) return `when clause "${clause}" has invalid env "${name}"`;
   clauses.push({ kind: "env", name });
  } else if (clause.startsWith("model~")) {
   const source = clause.slice(6).trim();
   if (source.startsWith("llm:")) return "llm predicates are not allowed in when: model";
   if (!source) return `when clause "${clause}" has no regex`;
   if (source.length > MAX_REGEX) return `model regex is ${source.length} chars, cap ${MAX_REGEX}`;
   if (invalidRegex(source)) return `invalid model regex /${source}/`;
   clauses.push({ kind: "model", regex: new RegExp(source, "i") });
  } else if (clause === "failed") {
   clauses.push({ kind: "failed" });
  } else if (clause === "sub") {
   clauses.push({ kind: "sub" });
  } else if (clause.startsWith("flow:") || clause.startsWith("!flow:")) {
   const negated = clause.startsWith("!");
   const spec = clause.slice(negated ? 6 : 5).trim();
   if (!spec) return `when clause "${clause}" has no flow`;
   const hash = spec.indexOf("#");
   const target = hash === -1 ? spec : spec.slice(0, hash);
   const step = hash === -1 ? undefined : spec.slice(hash + 1);
   const slash = target.indexOf("/");
   if (slash <= 0 || target.indexOf("/", slash + 1) !== -1) return `when clause "${clause}" needs <scope>/<id>`;
   const scope = target.slice(0, slash);
   const id = target.slice(slash + 1);
   if (scope !== "project" && scope !== "user" && scope !== "pack") return `when clause "${clause}" has invalid flow scope "${scope}"`;
   if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) return `when clause "${clause}" has invalid flow id "${id}"`;
   if (step !== undefined && !/^[a-z][a-z0-9_-]{0,47}$/.test(step)) return `when clause "${clause}" has invalid step "${step}"`;
   clauses.push({ kind: "flow", scope, id, ...(step !== undefined ? { step } : {}), ...(negated ? { negated: true } : {}) });
  } else {
   return `unparsable when clause "${clause}"`;
  }
 }
 return clauses;
}

export function parseReflex(content: string, path: string, scope: ReflexScope): Reflex | ReflexError {
 const hash = sha256(content);
 const lines = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
 if (lines[0]?.trim() !== "---") return { path, message: "missing opening --- fence" };

 let close = -1;
 for (let i = 1; i < lines.length; i++) {
  if (lines[i]!.trim() === "---") {
   close = i;
   break;
  }
 }
 if (close === -1) return { path, message: "missing closing --- fence" };

 let on: ReflexEvent | undefined;
 let matchRaw: string | undefined;
 let match: Matcher | undefined;
 let unlessRaw: string | undefined;
 let unless: FlowMatcher | undefined;
 let prefilter: RegexMatcher | undefined;
 let forecast: ForecastGate | undefined;
 let action: ReflexAction | undefined;
 let state: ReflexState = "active";
 let lifecycleEpoch: string | undefined;
 let when: WhenClause[] = [];
 let once: Reflex["once"] = "turn";
 const seen = new Set<string>();

 for (let i = 1; i < close; i++) {
  const line = lines[i]!;
  if (line.trim() === "") continue;
  const colon = line.indexOf(":");
  if (colon <= 0) return { path, message: `malformed frontmatter line ${i + 1}: "${line.trim()}"` };
  const key = line.slice(0, colon).trim();
  const value = line.slice(colon + 1).trim();
  if (seen.has(key)) return { path, message: `duplicate frontmatter key "${key}"` };
  seen.add(key);

  if (key === "on") {
   if (!EVENTS.includes(value as ReflexEvent)) return { path, message: `bad on value "${value}"` };
   on = value as ReflexEvent;
  } else if (key === "match") {
   if (value.startsWith("llm:")) {
    const parsed = parseMatcher(value);
    if (typeof parsed === "string") return { path, message: parsed };
    match = parsed;
   } else if (isMultiMatcher(value) || splitPipeMatcher(value) !== undefined ||
    value === "cmd" || value.startsWith("cmd ") || value.startsWith('cmd"') ||
    value.startsWith("path_glob:") || value.startsWith("args.") || LINES_START.test(value) || CONDITION_PREFIX.test(value)) {
    matchRaw = value;
   } else {
    const parsed = parseMatcher(value);
    if (typeof parsed === "string") return { path, message: parsed };
    match = parsed;
   }
  } else if (key === "unless") {
   if (!value) return { path, message: "unless has no matcher" };
   unlessRaw = value;
  } else if (key === "match-regex") {
   const parsed = parseMatcher(value);
   if (typeof parsed === "string") return { path, message: parsed };
   if (parsed.kind !== "regex") return { path, message: "match-regex requires a regex" };
   prefilter = parsed;
  } else if (key === "forecast") {
   const parsed = parseForecast(value);
   if (typeof parsed === "string") return { path, message: parsed };
   forecast = parsed;
  } else if (key === "do") {
   if (!ACTIONS.includes(value as ReflexAction)) return { path, message: `bad do value "${value}"` };
   action = value as ReflexAction;
  } else if (key === "state") {
   if (!STATES.includes(value as ReflexState)) return { path, message: `bad state value "${value}"` };
   state = value as ReflexState;
  } else if (key === "lifecycle") {
   if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)) return { path, message: "bad lifecycle epoch" };
   lifecycleEpoch = value;
  } else if (key === "when") {
   const parsed = parseWhen(value);
   if (typeof parsed === "string") return { path, message: parsed };
   when = parsed;
  } else if (key === "once") {
   if (value !== "turn" && value !== "session") return { path, message: `bad once value "${value}"` };
   once = value;
  } else {
   return { path, message: `unknown frontmatter key "${key}"` };
  }
 }

 if (!on) return { path, message: "missing required key \"on\"" };
 if (matchRaw !== undefined) {
  const parsed = parseFlowMatcherExpr(matchRaw, MATCH_FIELDS[on], on === "tool", "llm predicates cannot be combined", false);
  if (typeof parsed === "string") return { path, message: parsed };
  match = parsed;
 }
 if (!match) return { path, message: "missing required key \"match\"" };
 if (unlessRaw !== undefined) {
  const parsed = parseFlowMatcherExpr(unlessRaw, MATCH_FIELDS[on], on === "tool", "llm predicates are not allowed in unless");
  if (typeof parsed === "string") return { path, message: parsed };
  unless = parsed;
 }
 if (!action) return { path, message: "missing required key \"do\"" };
 if (prefilter) {
  if (match.kind !== "llm") return { path, message: "match-regex is allowed only with llm:" };
  match.prefilter = prefilter;
 }
 if (forecast && action !== "inject") return { path, message: "forecast is allowed only on do: inject" };
 if (on === "result" && (action === "block" || action === "ask")) {
  return {
   path,
   message: `do: ${action} is unsupported on result — the host cannot stop a finished tool call; use inject`,
  };
 }
 if (on !== "result" && when.some((c) => c.kind === "failed")) {
  return { path, message: `when: failed applies only to on: result — only a tool result carries the host's error flag` };
 }
 if (on !== "tool" && on !== "result" && when.some((c) => c.kind === "sub")) {
  return { path, message: `when: sub applies only to on: tool and on: result — only subagent tool calls and results are evaluated` };
 }
 if (on === "stop" && action === "block" && once !== "session") {
  return {
   path,
   message: "on: stop + do: block requires once: session — without it the stop is refused on every turn",
  };
 }

 let body = stripCompiledFooter(lines.slice(close + 1).join("\n").trim());
 let learned: true | undefined;
 let learnedLane: string | undefined;
 const bodyLines = body.split("\n");
 const footer = bodyLines[bodyLines.length - 1] ?? "";
 if (scope === "harness" && /^<!-- reflex: learned .* -->$/.test(footer) && /\blane=/.test(footer)) {
  return { path, message: "harness rules must not carry a lane" };
 }
 if (bodyLines.length > 1 && /^<!-- reflex: learned .* -->$/.test(footer)) {
  bodyLines.pop();
  body = bodyLines.join("\n").trim();
  learned = true;
  learnedLane = / lane=([0-9a-f]+) -->$/.exec(footer)?.[1];
 }
 return {
  id: basename(path).replace(/\.md$/, ""),
  path,
  scope,
  on,
  match,
  ...(unless ? { unless } : {}),
  ...(forecast ? { forecast } : {}),
  do: action,
  state,
  ...(lifecycleEpoch === undefined ? {} : { lifecycleEpoch }),
  when,
  once,
  body,
  hash,
  ...(learned ? { learned } : {}),
  ...(learnedLane !== undefined ? { learnedLane } : {}),
 };
}

const MACHINE_PATH = /(?:^|[\s"'=(`^|])(?:[a-z]:[\\/]|~[\\/]|\/(?:users|home|tmp|var|opt|mnt|private|workspace)\/)/i;
const GENERIC_USERS: Record<string, true> = {
 root: true, user: true, users: true, runner: true, runneradmin: true, ubuntu: true, admin: true,
 administrator: true, default: true, guest: true, nobody: true, system: true, local: true, test: true,
 dev: true, ci: true, node: true, bun: true, git: true, docker: true, work: true, workspace: true,
 home: true, container: true,
};

function currentUsername(): string | undefined {
 try {
  const name = (userInfo().username || process.env.USER || process.env.USERNAME || basename(homedir())).trim();
  return name.length >= 3 && !GENERIC_USERS[name.toLowerCase()] ? name : undefined;
 } catch {
  const name = (process.env.USER || process.env.USERNAME || "").trim();
  return name.length >= 3 && !GENERIC_USERS[name.toLowerCase()] ? name : undefined;
 }
}

/** Rejects absolute/home paths (`C:\`, `/Users/`, `/home/`, `~/`) and the current OS username (#80). */
export function machinePathProblem(text: string, username = currentUsername()): string | undefined {
 const unescaped = text.replace(/\\([\\/])/g, "$1");
 if (MACHINE_PATH.test(unescaped)) return "rule contains a machine-specific path";
 if (username) {
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(unescaped)) {
   return "rule contains a machine-specific username";
  }
 }
 return undefined;
}

function matcherSources(m: Matcher | undefined): string[] {
 if (!m) return [];
 switch (m.kind) {
  case "regex":
  case "args":
  case "lines":
   return [m.source];
  case "cmd":
  case "glob":
   return [m.pattern];
  case "and":
  case "or":
   return m.matchers.flatMap((sub) => matcherSources(sub));
  case "llm":
   return [m.predicate, ...(m.prefilter ? [m.prefilter.source] : [])];
 }
}

/** Home harness lessons are learned, lane-less, session-once injects without machine paths (SPEC §7.1, #80). */
export function harnessProblem(r: Reflex): string | undefined {
 if (!r.learned || r.do !== "inject" || r.once !== "session" || r.learnedLane !== undefined) {
  return "harness rules must be lane-less learned once: session injects";
 }
 const sources = [...matcherSources(r.match), ...matcherSources(r.unless)];
 return sources.map((s) => machinePathProblem(s)).find((p) => p !== undefined) ?? machinePathProblem(r.body);
}
