// Linear-time Thompson NFA + Product-NFA (G^2) ambiguity gate for `sessionBoundPatterns` (SPEC §10).
// Zero external dependencies; matches JS non-Unicode `/i` UTF-16 semantics without lookarounds or backreferences.

import { isLearnedStopSource } from "./offer.ts";

export interface SafeRegex {
 readonly source: string;
 test(input: string): boolean;
}

type Interval = readonly [number, number];

interface CharMatcher {
 readonly a0: number;
 readonly a1: number;
 readonly a2: number;
 readonly a3: number;
 readonly nonAscii: readonly Interval[];
}

type AssertKind = "start" | "end" | "word" | "nonword" | "forbidPrev" | "forbidNext";

type AstNode =
 | { readonly kind: "empty" }
 | { readonly kind: "char"; readonly matcher: CharMatcher }
 | { readonly kind: "assert"; readonly assert: AssertKind; readonly forbid?: CharMatcher }
 | { readonly kind: "seq"; readonly items: readonly AstNode[] }
 | { readonly kind: "alt"; readonly branches: readonly AstNode[] }
 | { readonly kind: "repeat"; readonly atom: AstNode; readonly min: number; readonly max: number };

type NfaNode =
 | { readonly kind: "match" }
 | { readonly kind: "char"; readonly matcher: CharMatcher; out: number }
 | { readonly kind: "eps"; out: number }
 | { readonly kind: "split"; out1: number; out2: number }
 | { readonly kind: "assert"; readonly assert: AssertKind; readonly forbid?: CharMatcher; out: number };

export const MAX_CHAR_STATES = 512;
export const MAX_THOMPSON_NODES = 2048;
export const MAX_PRODUCT_VISITS = 8192;

const BITSET_WORDS = 2048; // 65,536 / 32
const NON_CANON_ASCII_A3_MASK = ~0x07fffffe; // clears lowercase ASCII 'a'..'z' (0x61..0x7a) in word 3

let canonTable: Uint16Array | undefined;
function getCanonTable(): Uint16Array {
 if (!canonTable) {
  const t = new Uint16Array(65536);
  for (let cp = 0; cp <= 0xffff; cp++) {
   const upper = String.fromCharCode(cp).toUpperCase();
   t[cp] = upper.length !== 1 || (cp >= 128 && upper.charCodeAt(0) < 128) ? cp : upper.charCodeAt(0);
  }
  canonTable = t;
 }
 return canonTable;
}

export function canonicalUnit(cp: number): number {
 return getCanonTable()[cp & 0xffff]!;
}

function setBit(bits: Uint32Array, cp: number): void {
 const u = cp & 0xffff;
 bits[u >>> 5] = (bits[u >>> 5]! | (1 << (u & 31))) >>> 0;
}

function matcherFromBits(bits: Uint32Array): CharMatcher {
 const a0 = bits[0]!;
 const a1 = bits[1]!;
 const a2 = bits[2]!;
 const a3 = (bits[3]! & NON_CANON_ASCII_A3_MASK) >>> 0;
 const nonAscii: Interval[] = [];
 let inRun = false;
 let runStart = 0;
 for (let w = 4; w < BITSET_WORDS; w++) {
  const word = bits[w]!;
  if (word === 0) {
   if (inRun) {
    nonAscii.push([runStart, (w << 5) - 1]);
    inRun = false;
   }
   continue;
  }
  if (word === 0xffffffff) {
   if (!inRun) {
    runStart = w << 5;
    inRun = true;
   }
   continue;
  }
  const base = w << 5;
  for (let b = 0; b < 32; b++) {
   const on = (word & (1 << b)) !== 0;
   if (on && !inRun) {
    runStart = base + b;
    inRun = true;
   } else if (!on && inRun) {
    nonAscii.push([runStart, base + b - 1]);
    inRun = false;
   }
  }
 }
 if (inRun) nonAscii.push([runStart, 0xffff]);
 return { a0, a1, a2, a3, nonAscii };
}

function singleCharMatcher(cp: number): CharMatcher {
 const c = canonicalUnit(cp);
 if (c < 128) {
  const word = c >>> 5;
  const bit = (1 << (c & 31)) >>> 0;
  return {
   a0: word === 0 ? bit : 0,
   a1: word === 1 ? bit : 0,
   a2: word === 2 ? bit : 0,
   a3: word === 3 ? bit : 0,
   nonAscii: [],
  };
 }
 return { a0: 0, a1: 0, a2: 0, a3: 0, nonAscii: [[c, c]] };
}

function matchesUnit(m: CharMatcher, canonCp: number): boolean {
 if (canonCp < 128) {
  const word = canonCp >>> 5;
  const mask = word === 0 ? m.a0 : word === 1 ? m.a1 : word === 2 ? m.a2 : m.a3;
  return (mask & (1 << (canonCp & 31))) !== 0;
 }
 const list = m.nonAscii;
 let lo = 0;
 let hi = list.length - 1;
 while (lo <= hi) {
  const mid = (lo + hi) >>> 1;
  const iv = list[mid]!;
  if (canonCp < iv[0]) hi = mid - 1;
  else if (canonCp > iv[1]) lo = mid + 1;
  else return true;
 }
 return false;
}

function overlaps(a: CharMatcher, b: CharMatcher): boolean {
 if ((a.a0 & b.a0) !== 0 || (a.a1 & b.a1) !== 0 || (a.a2 & b.a2) !== 0 || (a.a3 & b.a3) !== 0) return true;
 const listA = a.nonAscii;
 const listB = b.nonAscii;
 let ia = 0;
 let ib = 0;
 while (ia < listA.length && ib < listB.length) {
  const [alo, ahi] = listA[ia]!;
  const [blo, bhi] = listB[ib]!;
  const lo = alo > blo ? alo : blo;
  const hi = ahi < bhi ? ahi : bhi;
  if (lo <= hi) {
   for (let u = lo; u <= hi; u++) {
    if (canonicalUnit(u) === u) return true;
   }
  }
  if (ahi < bhi) ia++;
  else ib++;
 }
 return false;
}

interface PrebuiltSets {
 readonly dot: CharMatcher;
 readonly digitBits: Uint32Array;
 readonly digit: CharMatcher;
 readonly nonDigitBits: Uint32Array;
 readonly nonDigit: CharMatcher;
 readonly wordBits: Uint32Array;
 readonly word: CharMatcher;
 readonly nonWordBits: Uint32Array;
 readonly nonWord: CharMatcher;
 readonly spaceBits: Uint32Array;
 readonly space: CharMatcher;
 readonly nonSpaceBits: Uint32Array;
 readonly nonSpace: CharMatcher;
}

let prebuilt: PrebuiltSets | undefined;
function getPrebuilt(): PrebuiltSets {
 if (prebuilt) return prebuilt;
 const makeComplement = (pos: Uint32Array): Uint32Array => {
  const neg = new Uint32Array(BITSET_WORDS);
  for (let w = 0; w < BITSET_WORDS; w++) neg[w] = ~pos[w]! >>> 0;
  return neg;
 };

 const dotBits = new Uint32Array(BITSET_WORDS);
 dotBits.fill(0xffffffff);
 for (const lt of [0x0a, 0x0d, 0x2028, 0x2029]) {
  dotBits[lt >>> 5] = (dotBits[lt >>> 5]! & ~(1 << (lt & 31))) >>> 0;
 }

 const digitBits = new Uint32Array(BITSET_WORDS);
 for (let cp = 0x30; cp <= 0x39; cp++) setBit(digitBits, canonicalUnit(cp));

 const wordBits = new Uint32Array(BITSET_WORDS);
 for (let cp = 0x30; cp <= 0x39; cp++) setBit(wordBits, canonicalUnit(cp));
 for (let cp = 0x41; cp <= 0x5a; cp++) setBit(wordBits, canonicalUnit(cp));
 for (let cp = 0x61; cp <= 0x7a; cp++) setBit(wordBits, canonicalUnit(cp));
 setBit(wordBits, 0x5f);

 const spaceUnits = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
 ];
 const spaceBits = new Uint32Array(BITSET_WORDS);
 for (const cp of spaceUnits) setBit(spaceBits, canonicalUnit(cp));

 const nonDigitBits = makeComplement(digitBits);
 const nonWordBits = makeComplement(wordBits);
 const nonSpaceBits = makeComplement(spaceBits);

 prebuilt = {
  dot: matcherFromBits(dotBits),
  digitBits,
  digit: matcherFromBits(digitBits),
  nonDigitBits,
  nonDigit: matcherFromBits(nonDigitBits),
  wordBits,
  word: matcherFromBits(wordBits),
  nonWordBits,
  nonWord: matcherFromBits(nonWordBits),
  spaceBits,
  space: matcherFromBits(spaceBits),
  nonSpaceBits,
  nonSpace: matcherFromBits(nonSpaceBits),
 };
 return prebuilt;
}

function analyzeCaptures(source: string): { totalCaptures: number; hasNamedGroups: boolean } {
 let totalCaptures = 0;
 let hasNamedGroups = false;
 let inClass = false;
 let i = 0;
 while (i < source.length) {
  const c = source[i]!;
  if (c === "\\") {
   i += 2;
   continue;
  }
  if (c === "[" && !inClass) {
   inClass = true;
   i += 1;
   continue;
  }
  if (c === "]" && inClass) {
   inClass = false;
   i += 1;
   continue;
  }
  if (!inClass && c === "(") {
   if (source.startsWith("(?<", i) && !source.startsWith("(?<=", i) && !source.startsWith("(?<!", i)) {
    hasNamedGroups = true;
    totalCaptures += 1;
   } else if (source[i + 1] !== "?") {
    totalCaptures += 1;
   }
  }
  i += 1;
 }
 return { totalCaptures, hasNamedGroups };
}

const SINGLE_CHAR_ESCAPES: Record<string, number> = {
 n: 0x0a,
 r: 0x0d,
 t: 0x09,
 f: 0x0c,
 v: 0x0b,
};

interface LookaroundEntry {
 readonly node: AstNode;
 readonly atStart: boolean;
}

function parseRegexAST(source: string, allowLookAndRef = false, lookarounds?: LookaroundEntry[]): AstNode | undefined {
 const { totalCaptures, hasNamedGroups } = analyzeCaptures(source);
 const sets = getPrebuilt();
 let i = 0;
 let nextCaptureIdx = 0;
 const captureAsts = new Map<number, AstNode>();
 const namedCaptureAsts = new Map<string, AstNode>();
 const openCaptures = new Set<number | string>();
 const deadCaptures = new Set<number | string>();
 const astWeights = new WeakMap<AstNode, number>();
 let totalRefWeight = 0;
 const MAX_REF_WEIGHT = 2048;

 const weightOf = (node: AstNode): number => {
  const cached = astWeights.get(node);
  if (cached !== undefined) return cached;
  let w = 1;
  if (node.kind === "seq") {
   w = 0;
   for (const item of node.items) w = Math.min(MAX_REF_WEIGHT + 1, w + weightOf(item));
  } else if (node.kind === "alt") {
   w = 0;
   for (const br of node.branches) w = Math.min(MAX_REF_WEIGHT + 1, w + weightOf(br));
  } else if (node.kind === "repeat") {
   w = weightOf(node.atom);
  }
  astWeights.set(node, w);
  return w;
 };

 const resolveBackrefAst = (key: number | string, byName: boolean, defSet: ReadonlySet<number | string>): AstNode | undefined => {
  if (openCaptures.has(key) || deadCaptures.has(key)) return { kind: "empty" };
  const target = byName ? namedCaptureAsts.get(key as string) : captureAsts.get(key as number);
  if (!target) return { kind: "empty" };
  const resolved: AstNode = defSet.has(key) || target.kind === "empty"
   ? target
   : { kind: "alt", branches: [target, { kind: "empty" }] };
  totalRefWeight += weightOf(resolved);
  if (totalRefWeight > MAX_REF_WEIGHT) return undefined;
  return resolved;
 };

 const parseClassAtom = (): { kind: "cp"; cp: number } | { kind: "bits"; bits: Uint32Array } | undefined => {
  if (i >= source.length) return undefined;
  const c = source[i]!;
  if (c !== "\\") {
   i += 1;
   return { kind: "cp", cp: c.charCodeAt(0) };
  }
  if (i + 1 >= source.length) return undefined;
  const esc = source[i + 1]!;
  if (esc === "d") { i += 2; return { kind: "bits", bits: sets.digitBits }; }
  if (esc === "D") { i += 2; return { kind: "bits", bits: sets.nonDigitBits }; }
  if (esc === "w") { i += 2; return { kind: "bits", bits: sets.wordBits }; }
  if (esc === "W") { i += 2; return { kind: "bits", bits: sets.nonWordBits }; }
  if (esc === "s") { i += 2; return { kind: "bits", bits: sets.spaceBits }; }
  if (esc === "S") { i += 2; return { kind: "bits", bits: sets.nonSpaceBits }; }
  if (esc === "b") { i += 2; return { kind: "cp", cp: 0x08 }; }
  if (esc === "k") {
   if (hasNamedGroups) return undefined;
   i += 2;
   return { kind: "cp", cp: 0x6b };
  }
  if (esc >= "0" && esc <= "9") {
   if (esc === "8" || esc === "9") {
    i += 2;
    return { kind: "cp", cp: esc.charCodeAt(0) };
   }
   const octal = /^(?:[0-3][0-7]{0,2}|[4-7][0-7]?)/.exec(source.slice(i + 1))![0];
   i += 1 + octal.length;
   return { kind: "cp", cp: parseInt(octal, 8) };
  }
  if (esc === "x") {
   const m = /^\\x([0-9A-Fa-f]{2})/.exec(source.slice(i));
   if (m) {
    i += 4;
    return { kind: "cp", cp: parseInt(m[1]!, 16) };
   }
   i += 2;
   return { kind: "cp", cp: 0x78 };
  }
  if (esc === "u") {
   const m = /^\\u([0-9A-Fa-f]{4})/.exec(source.slice(i));
   if (m) {
    i += 6;
    return { kind: "cp", cp: parseInt(m[1]!, 16) };
   }
   i += 2;
   return { kind: "cp", cp: 0x75 };
  }
  if (esc === "c") {
   const m = /^\\c([A-Za-z0-9_])/.exec(source.slice(i));
   if (m) {
    i += 3;
    return { kind: "cp", cp: m[1]!.charCodeAt(0) % 32 };
   }
   i += 1; // Annex B: stray \c in [...] treats backslash literally
   return { kind: "cp", cp: 0x5c };
  }
  const special = SINGLE_CHAR_ESCAPES[esc];
  i += 2;
  return { kind: "cp", cp: special !== undefined ? special : esc.charCodeAt(0) };
 };

 const parseCharClass = (): CharMatcher | undefined => {
  i += 1; // skip '['
  if (i >= source.length) return undefined;
  const negated = source[i] === "^";
  if (negated) i += 1;
  const bits = new Uint32Array(BITSET_WORDS);
  const addAtom = (atom: { kind: "cp"; cp: number } | { kind: "bits"; bits: Uint32Array }): void => {
   if (atom.kind === "cp") {
    setBit(bits, canonicalUnit(atom.cp));
   } else {
    for (let w = 0; w < BITSET_WORDS; w++) bits[w] = (bits[w]! | atom.bits[w]!) >>> 0;
   }
  };
  while (i < source.length && source[i] !== "]") {
   const first = parseClassAtom();
   if (!first) return undefined;
   if (i < source.length && source[i] === "-" && i + 1 < source.length && source[i + 1] !== "]") {
    i += 1; // skip '-'
    const second = parseClassAtom();
    if (!second) return undefined;
    if (first.kind === "cp" && second.kind === "cp") {
     if (first.cp > second.cp) return undefined;
     for (let cp = first.cp; cp <= second.cp; cp++) setBit(bits, canonicalUnit(cp));
    } else {
     // Annex B: '-' next to a class escape (\d, \w, \s, ...) is literal '-'
     addAtom(first);
     setBit(bits, 0x2d);
     addAtom(second);
    }
   } else {
    addAtom(first);
   }
  }
  if (i >= source.length || source[i] !== "]") return undefined;
  i += 1; // skip ']'
  if (negated) {
   for (let w = 0; w < BITSET_WORDS; w++) bits[w] = ~bits[w]! >>> 0;
  }
  return matcherFromBits(bits);
 };

 const parseAlt = (
  entrySet: ReadonlySet<number | string>,
  created?: Set<number | string>,
  entryAtStart = false,
 ): { node: AstNode; defs: Set<number | string>; endAtStart: boolean } | undefined => {
  const branches: AstNode[] = [];
  const branchDefs: Set<number | string>[] = [];
  let allAtStart = true;
  for (;;) {
   const seq = parseSeq(entrySet, created, entryAtStart);
   if (!seq) return undefined;
   branches.push(seq.node);
   branchDefs.push(seq.defs);
   if (!seq.endAtStart) allAtStart = false;
   if (i < source.length && source[i] === "|") {
    i += 1;
    continue;
   }
   break;
  }
  const defs = new Set<number | string>();
  for (const k of branchDefs[0]!) {
   if (branchDefs.every((b) => b.has(k))) defs.add(k);
  }
  return { node: branches.length === 1 ? branches[0]! : { kind: "alt", branches }, defs, endAtStart: allAtStart };
 };

 const parseSeq = (
  entrySet: ReadonlySet<number | string>,
  created?: Set<number | string>,
  entryAtStart = false,
 ): { node: AstNode; defs: Set<number | string>; endAtStart: boolean } | undefined => {
  const items: AstNode[] = [];
  const curSet = new Set<number | string>(entrySet);
  let curAtStart = entryAtStart;
  while (i < source.length && source[i] !== "|" && source[i] !== ")") {
   const atom = parseAtom(curSet, created, curAtStart);
   if (!atom) return undefined;
   const q = /^(?:(\*)|(\+)|(\?)|\{(\d+)(?:(,)(\d*))?\})/.exec(source.slice(i));
   if (q) {
    if (atom.isAssert) return undefined; // assertions cannot be quantified
    i += q[0].length;
    if (source[i] === "+") return undefined; // reject possessive quantifiers
    if (source[i] === "?") i += 1; // accept lazy modifier
    const min = q[1] || q[3] ? 0 : q[2] ? 1 : Number(q[4]);
    const max = q[1] || q[2]
     ? Number.POSITIVE_INFINITY
     : q[3]
     ? 1
     : q[6]
     ? Number(q[6])
     : q[5]
     ? Number.POSITIVE_INFINITY
     : min;
    if (!Number.isFinite(min) || min > max) return undefined;
    items.push({ kind: "repeat", atom: atom.node, min, max });
    if (min >= 1 && atom.defs) {
     for (const k of atom.defs) curSet.add(k);
    }
    if (max > 0 && !isZeroWidthNode(atom.node)) curAtStart = false;
   } else {
    items.push(atom.node);
    if (atom.defs) {
     for (const k of atom.defs) curSet.add(k);
    }
    if (atom.node.kind === "assert" && atom.node.assert === "start") {
     curAtStart = true;
    } else if (!isZeroWidthNode(atom.node)) {
     curAtStart = false;
    } else if (atom.endAtStart !== undefined) {
     curAtStart = atom.endAtStart;
    }
   }
  }
  if (items.length === 0) return { node: { kind: "empty" }, defs: curSet, endAtStart: curAtStart };
  return { node: items.length === 1 ? items[0]! : { kind: "seq", items }, defs: curSet, endAtStart: curAtStart };
 };

 const parseAtom = (
  defSet: ReadonlySet<number | string>,
  created?: Set<number | string>,
  atStart = false,
 ): { node: AstNode; isAssert: boolean; defs?: ReadonlySet<number | string>; endAtStart?: boolean } | undefined => {
  const c = source[i]!;
  if (c === "(") {
   const look = /^\(\?(<=|<!|=|!)/.exec(source.slice(i));
   if (look) {
    if (!allowLookAndRef) return undefined; // reject lookarounds
    const lookKind = look[1]!;
    i += look[0].length;
    const negative = lookKind === "!" || lookKind === "<!";
    const innerCreated = negative ? new Set<number | string>() : created;
    const savedNamed = negative ? new Map(namedCaptureAsts) : undefined;
    const bodyRes = parseAlt(defSet, innerCreated, atStart);
    if (savedNamed) {
     namedCaptureAsts.clear();
     for (const [k, v] of savedNamed) namedCaptureAsts.set(k, v);
    }
    if (!bodyRes || i >= source.length || source[i] !== ")") return undefined;
    i += 1;
    if (negative && innerCreated) {
     for (const k of innerCreated) {
      if (typeof k === "number") deadCaptures.add(k);
     }
    }
    const body = bodyRes.node;
    if (lookarounds) lookarounds.push({ node: body, atStart });
    const outDefs = negative ? undefined : bodyRes.defs;
    if (lookKind === "<!" && body.kind === "char") {
     return { node: { kind: "assert", assert: "forbidPrev", forbid: body.matcher }, isAssert: false, defs: outDefs };
    }
    if (lookKind === "!" && body.kind === "char") {
     return { node: { kind: "assert", assert: "forbidNext", forbid: body.matcher }, isAssert: false, defs: outDefs };
    }
    return { node: { kind: "empty" }, isAssert: false, defs: outDefs };
   }
   let capIdx = 0;
   let capName: string | undefined;
   if (source.startsWith("(?:", i)) {
    i += 3;
   } else if (source.startsWith("(?<", i)) {
    const named = /^\(\?<([A-Za-z_][A-Za-z0-9_]*)>/.exec(source.slice(i));
    if (!named) return undefined;
    capIdx = ++nextCaptureIdx;
    capName = named[1]!;
    openCaptures.add(capIdx);
    openCaptures.add(capName);
    created?.add(capIdx);
    created?.add(capName);
    i += named[0].length;
   } else if (source[i + 1] === "?") {
    return undefined; // reject inline modifiers (?i:...) etc.
   } else {
    capIdx = ++nextCaptureIdx;
    openCaptures.add(capIdx);
    created?.add(capIdx);
    i += 1;
   }
   const bodyRes = parseAlt(defSet, created, atStart);
   if (capIdx > 0) openCaptures.delete(capIdx);
   if (capName !== undefined) openCaptures.delete(capName);
   if (!bodyRes || i >= source.length || source[i] !== ")") return undefined;
   i += 1;
   const body = bodyRes.node;
   if (capIdx > 0) captureAsts.set(capIdx, body);
   if (capName !== undefined) {
    const prev = namedCaptureAsts.get(capName);
    const merged: AstNode = prev ? { kind: "alt", branches: [prev, body] } : body;
    weightOf(merged);
    namedCaptureAsts.set(capName, merged);
   }
   const defs = new Set(bodyRes.defs);
   if (capIdx > 0) defs.add(capIdx);
   if (capName !== undefined) defs.add(capName);
   return { node: body, isAssert: false, defs, endAtStart: isZeroWidthNode(body) ? bodyRes.endAtStart : false };
  }
  if (c === "*" || c === "+" || c === "?") return undefined;
  if (c === "{") {
   if (/^\{\d+(?:,\d*)?\}/.test(source.slice(i))) return undefined; // unattached quantifier
   i += 1;
   return { node: { kind: "char", matcher: singleCharMatcher(0x7b) }, isAssert: false };
  }
  if (c === "^") { i += 1; return { node: { kind: "assert", assert: "start" }, isAssert: true }; }
  if (c === "$") { i += 1; return { node: { kind: "assert", assert: "end" }, isAssert: true }; }
  if (c === ".") { i += 1; return { node: { kind: "char", matcher: sets.dot }, isAssert: false }; }
  if (c === "[") {
   const matcher = parseCharClass();
   if (!matcher) return undefined;
   return { node: { kind: "char", matcher }, isAssert: false };
  }
  if (c === "\\") {
   if (i + 1 >= source.length) return undefined;
   const esc = source[i + 1]!;
   if (esc === "b") { i += 2; return { node: { kind: "assert", assert: "word" }, isAssert: true }; }
   if (esc === "B") { i += 2; return { node: { kind: "assert", assert: "nonword" }, isAssert: true }; }
   if (esc === "d") { i += 2; return { node: { kind: "char", matcher: sets.digit }, isAssert: false }; }
   if (esc === "D") { i += 2; return { node: { kind: "char", matcher: sets.nonDigit }, isAssert: false }; }
   if (esc === "w") { i += 2; return { node: { kind: "char", matcher: sets.word }, isAssert: false }; }
   if (esc === "W") { i += 2; return { node: { kind: "char", matcher: sets.nonWord }, isAssert: false }; }
   if (esc === "s") { i += 2; return { node: { kind: "char", matcher: sets.space }, isAssert: false }; }
   if (esc === "S") { i += 2; return { node: { kind: "char", matcher: sets.nonSpace }, isAssert: false }; }
   if (esc === "k") {
    if (hasNamedGroups) {
     if (!allowLookAndRef) return undefined; // backreference
     const namedRef = /^\\k<([A-Za-z_][A-Za-z0-9_]*)>/.exec(source.slice(i));
     if (!namedRef) return undefined;
     i += namedRef[0].length;
     const refNode = resolveBackrefAst(namedRef[1]!, true, defSet);
     if (!refNode) return undefined;
     return { node: refNode, isAssert: false };
    }
    i += 2;
    return { node: { kind: "char", matcher: singleCharMatcher(0x6b) }, isAssert: false };
   }
   if (esc >= "0" && esc <= "9") {
    const digits = /^\d+/.exec(source.slice(i + 1))![0];
    if (esc !== "0" && Number(digits) <= totalCaptures) {
     if (!allowLookAndRef) return undefined; // backreference
     i += 1 + digits.length;
     const refNode = resolveBackrefAst(Number(digits), false, defSet);
     if (!refNode) return undefined;
     return { node: refNode, isAssert: false };
    }
    if (esc === "8" || esc === "9") {
     i += 2;
     return { node: { kind: "char", matcher: singleCharMatcher(esc.charCodeAt(0)) }, isAssert: false };
    }
    const octal = /^(?:[0-3][0-7]{0,2}|[4-7][0-7]?)/.exec(digits)![0];
    i += 1 + octal.length;
    return { node: { kind: "char", matcher: singleCharMatcher(parseInt(octal, 8)) }, isAssert: false };
   }
   if (esc === "x") {
    const m = /^\\x([0-9A-Fa-f]{2})/.exec(source.slice(i));
    if (m) {
     i += 4;
     return { node: { kind: "char", matcher: singleCharMatcher(parseInt(m[1]!, 16)) }, isAssert: false };
    }
    i += 2;
    return { node: { kind: "char", matcher: singleCharMatcher(0x78) }, isAssert: false };
   }
   if (esc === "u") {
    const m = /^\\u([0-9A-Fa-f]{4})/.exec(source.slice(i));
    if (m) {
     i += 6;
     return { node: { kind: "char", matcher: singleCharMatcher(parseInt(m[1]!, 16)) }, isAssert: false };
    }
    i += 2;
    return { node: { kind: "char", matcher: singleCharMatcher(0x75) }, isAssert: false };
   }
   if (esc === "c") {
    const m = /^\\c([A-Za-z])/.exec(source.slice(i));
    if (m) {
     i += 3;
     return { node: { kind: "char", matcher: singleCharMatcher(m[1]!.toUpperCase().charCodeAt(0) % 32) }, isAssert: false };
    }
    i += 1; // Annex B: stray \c outside [...] treats backslash literally
    return { node: { kind: "char", matcher: singleCharMatcher(0x5c) }, isAssert: false };
   }
   const special = SINGLE_CHAR_ESCAPES[esc];
   i += 2;
   return { node: { kind: "char", matcher: singleCharMatcher(special !== undefined ? special : esc.charCodeAt(0)) }, isAssert: false };
  }
  i += 1;
  return { node: { kind: "char", matcher: singleCharMatcher(c.charCodeAt(0)) }, isAssert: false };
 };

 const rootRes = parseAlt(new Set(), undefined);
 return rootRes && i === source.length ? rootRes.node : undefined;
}

function isZeroWidthNode(node: AstNode): boolean {
 switch (node.kind) {
  case "empty":
  case "assert":
   return true;
  case "char":
   return false;
  case "seq":
   return node.items.every(isZeroWidthNode);
  case "alt":
   return node.branches.every(isZeroWidthNode);
  case "repeat":
   return node.max === 0 || isZeroWidthNode(node.atom);
 }
}

function isTopLevelAnchored(node: AstNode): boolean {
 switch (node.kind) {
  case "empty":
  case "char":
   return false;
  case "assert":
   return node.assert === "start";
  case "seq":
   for (const item of node.items) {
    if (item.kind === "empty") continue;
    if (item.kind === "assert") {
     if (item.assert === "start") return true;
     continue;
    }
    return isTopLevelAnchored(item);
   }
   return false;
  case "alt":
   return node.branches.length > 0 && node.branches.every(isTopLevelAnchored);
  case "repeat":
   return node.min >= 1 && isTopLevelAnchored(node.atom);
 }
}

function isNullable(node: AstNode): boolean {
 switch (node.kind) {
  case "empty":
  case "assert":
   return true;
  case "char":
   return false;
  case "seq":
   return node.items.every(isNullable);
  case "alt":
   return node.branches.some(isNullable);
  case "repeat":
   return node.min === 0 || isNullable(node.atom);
 }
}

type OutRef = readonly [nodeIdx: number, field: 0 | 1 | 2]; // 0: out, 1: out1, 2: out2
interface Fragment {
 readonly start: number;
 readonly outs: readonly OutRef[];
}

interface CompiledNfa {
 readonly nodes: readonly NfaNode[];
 readonly startNode: number;
 readonly charIds: readonly number[];
}

function buildNfa(ast: AstNode, foldFixedCharRepeat = false): CompiledNfa | undefined {
 const nodes: NfaNode[] = [];
 const charIds: number[] = [];

 const addNode = (node: NfaNode): number | undefined => {
  if (nodes.length >= MAX_THOMPSON_NODES) return undefined;
  if (node.kind === "char") {
   if (charIds.length >= MAX_CHAR_STATES) return undefined;
   charIds.push(nodes.length);
  }
  nodes.push(node);
  return nodes.length - 1;
 };

 const patch = (outs: readonly OutRef[], target: number): void => {
  for (const [idx, field] of outs) {
   const node = nodes[idx]!;
   if (field === 0) (node as { out: number }).out = target;
   else if (field === 1) (node as { out1: number }).out1 = target;
   else (node as { out2: number }).out2 = target;
  }
 };

 const compile = (node: AstNode): Fragment | undefined => {
  switch (node.kind) {
   case "empty": {
    const id = addNode({ kind: "eps", out: -1 });
    return id === undefined ? undefined : { start: id, outs: [[id, 0]] };
   }
   case "char": {
    const id = addNode({ kind: "char", matcher: node.matcher, out: -1 });
    return id === undefined ? undefined : { start: id, outs: [[id, 0]] };
   }
   case "assert": {
    const id = addNode({ kind: "assert", assert: node.assert, ...(node.forbid ? { forbid: node.forbid } : {}), out: -1 });
    return id === undefined ? undefined : { start: id, outs: [[id, 0]] };
   }
   case "seq": {
    if (node.items.length === 0) return compile({ kind: "empty" });
    let cur = compile(node.items[0]!);
    if (!cur) return undefined;
    for (let k = 1; k < node.items.length; k++) {
     const next = compile(node.items[k]!);
     if (!next) return undefined;
     patch(cur.outs, next.start);
     cur = { start: cur.start, outs: next.outs };
    }
    return cur;
   }
   case "alt": {
    let cur = compile(node.branches[0]!);
    if (!cur) return undefined;
    for (let k = 1; k < node.branches.length; k++) {
     const next = compile(node.branches[k]!);
     if (!next) return undefined;
     const split = addNode({ kind: "split", out1: cur.start, out2: next.start });
     if (split === undefined) return undefined;
     cur = { start: split, outs: [...cur.outs, ...next.outs] };
    }
    return cur;
   }
   case "repeat": {
    const { atom } = node;
    const min = foldFixedCharRepeat && atom.kind === "char" && node.min === node.max && node.min > 4 ? 4 : node.min;
    const max = foldFixedCharRepeat && atom.kind === "char" && node.min === node.max && node.min > 4 ? 4 : node.max;
    if (max > 1 && isNullable(atom)) return undefined; // Check 0: no nullable loops / epsilon cycles
    if (max === 0) return compile({ kind: "empty" });

    const parts: Fragment[] = [];
    if (max === Number.POSITIVE_INFINITY) {
     if (min === 0) {
      const body = compile(atom);
      if (!body) return undefined;
      const split = addNode({ kind: "split", out1: body.start, out2: -1 });
      if (split === undefined) return undefined;
      patch(body.outs, split);
      return { start: split, outs: [[split, 2]] };
     }
     for (let k = 0; k < min - 1; k++) {
      const copy = compile(atom);
      if (!copy) return undefined;
      parts.push(copy);
     }
     const body = compile(atom);
     if (!body) return undefined;
     const split = addNode({ kind: "split", out1: body.start, out2: -1 });
     if (split === undefined) return undefined;
     patch(body.outs, split);
     parts.push({ start: body.start, outs: [[split, 2]] });
    } else {
     for (let k = 0; k < min; k++) {
      const copy = compile(atom);
      if (!copy) return undefined;
      parts.push(copy);
     }
     if (min < max) {
      let headStart = -1;
      let tailOuts: OutRef[] = [];
      if (parts.length > 0) {
       let curMin = parts[0]!;
       for (let k = 1; k < parts.length; k++) {
        patch(curMin.outs, parts[k]!.start);
        curMin = { start: curMin.start, outs: parts[k]!.outs };
       }
       headStart = curMin.start;
       tailOuts = [...curMin.outs];
      }
      const exitOuts: OutRef[] = [];
      for (let k = min; k < max; k++) {
       const body = compile(atom);
       if (!body) return undefined;
       const split = addNode({ kind: "split", out1: body.start, out2: -1 });
       if (split === undefined) return undefined;
       exitOuts.push([split, 2]);
       if (headStart === -1) {
        headStart = split;
        tailOuts = [...body.outs];
       } else {
        patch(tailOuts, split);
        tailOuts = [...body.outs];
       }
      }
      return { start: headStart, outs: [...tailOuts, ...exitOuts] };
     }
    }

    let cur = parts[0]!;
    for (let k = 1; k < parts.length; k++) {
     patch(cur.outs, parts[k]!.start);
     cur = { start: cur.start, outs: parts[k]!.outs };
    }
    return cur;
   }
  }
 };

 const root = compile(ast);
 if (!root) return undefined;
 const matchId = addNode({ kind: "match" });
 if (matchId === undefined) return undefined;
 patch(root.outs, matchId);
 return { nodes, startNode: root.start, charIds };
}

function isWordUnit(input: string, idx: number): boolean {
 if (idx < 0 || idx >= input.length) return false;
 const c = input.charCodeAt(idx);
 return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f;
}

function checkAssert(kind: AssertKind, input: string, pos: number): boolean {
 switch (kind) {
  case "start":
   return pos === 0;
  case "end":
   return pos === input.length;
  case "word":
   return isWordUnit(input, pos - 1) !== isWordUnit(input, pos);
  case "nonword":
   return isWordUnit(input, pos - 1) === isWordUnit(input, pos);
  case "forbidPrev":
  case "forbidNext":
   return true;
 }
}

function testNfa(nfa: CompiledNfa, input: string): boolean {
 const { nodes, startNode } = nfa;
 const canon = getCanonTable();
 const startNodeObj = nodes[startNode]!;
 const startIsChar = startNodeObj.kind === "char";
 const visited = new Int32Array(nodes.length);
 let gen = 1;
 let active: number[] = [];
 let nextActive: number[] = [];
 const curChars: number[] = [];
 const stack: number[] = [];

 for (let pos = 0; pos <= input.length; pos++) {
  if (active.length === 0 && startIsChar) {
   while (pos < input.length && !matchesUnit(startNodeObj.matcher, canon[input.charCodeAt(pos)]!)) {
    pos++;
   }
   if (pos === input.length) return false;
   const out = startNodeObj.out;
   const outNode = nodes[out]!;
   if (outNode.kind === "match") return true;
   active.push(out);
   continue;
  }

  gen += 1;
  curChars.length = 0;
  stack.length = 0;
  if (startIsChar) {
   visited[startNode] = gen;
   curChars.push(startNode);
  } else {
   stack.push(startNode);
  }
  for (let k = 0; k < active.length; k++) {
   const id = active[k]!;
   if (id < 0 || visited[id] === gen) continue;
   const node = nodes[id]!;
   if (node.kind === "match") return true;
   if (node.kind === "char") {
    visited[id] = gen;
    curChars.push(id);
   } else {
    stack.push(id);
   }
  }

  while (stack.length > 0) {
   const id = stack.pop()!;
   if (id < 0 || visited[id] === gen) continue;
   visited[id] = gen;
   const node = nodes[id]!;
   switch (node.kind) {
    case "match":
     return true;
    case "char":
     curChars.push(id);
     break;
    case "eps":
     stack.push(node.out);
     break;
    case "split":
     stack.push(node.out2, node.out1);
     break;
    case "assert":
     if (checkAssert(node.assert, input, pos)) stack.push(node.out);
     break;
   }
  }

  if (pos === input.length) break;
  const canonCp = canon[input.charCodeAt(pos)]!;
  nextActive.length = 0;
  for (let k = 0; k < curChars.length; k++) {
   const id = curChars[k]!;
   const node = nodes[id] as Extract<NfaNode, { kind: "char" }>;
   if (matchesUnit(node.matcher, canonCp)) nextActive.push(node.out);
  }
  const tmp = active;
  active = nextActive;
  nextActive = tmp;
 }

 return false;
}

function isSubset(sub: CharMatcher, sup: CharMatcher): boolean {
 if ((sub.a0 & ~sup.a0) !== 0 || (sub.a1 & ~sup.a1) !== 0 || (sub.a2 & ~sup.a2) !== 0 || (sub.a3 & ~sup.a3) !== 0) {
  return false;
 }
 if (sub.nonAscii.length === 0) return true;
 for (const [lo, hi] of sub.nonAscii) {
  let cur = lo;
  for (const [slo, shi] of sup.nonAscii) {
   if (shi < cur) continue;
   if (slo > cur) return false;
   if (shi >= hi) { cur = hi + 1; break; }
   cur = shi + 1;
  }
  if (cur <= hi) return false;
 }
 return true;
}

/**
 * Product-NFA (G^2) ambiguity gate:
 * - Compresses the epsilon-DAG into consuming-state graph G with path multiplicity capped at 2.
 * - Rejects Check 1 (parallel-edge EDA): mult(u, u') >= 2 with reach[u'][u].
 * - Rejects Check 2 (EDA/IDA in reachable G^2 SCCs):
 *   - Cyclic SCC containing both a diagonal (d, d) and an off-diagonal (p, q) -> EDA.
 *   - Cyclic SCC containing an off-diagonal (p, q) with reach[p][q] || reach[q][p] -> IDA.
 */
function hasAmbiguity(nfa: CompiledNfa, strict = true, anchored = false, cycleAnchored = anchored): boolean {
 const { nodes, startNode, charIds } = nfa;
 const cCount = charIds.length;
 const vCount = cCount + 1; // 0 = virtual START, 1..cCount = charIds[0..cCount-1]

 const charIndexByNode = new Int32Array(nodes.length).fill(-1);
 const matchers: (CharMatcher | undefined)[] = new Array(vCount);
 for (let idx = 0; idx < cCount; idx++) {
  const nodeId = charIds[idx]!;
  charIndexByNode[nodeId] = idx + 1;
  matchers[idx + 1] = (nodes[nodeId] as Extract<NfaNode, { kind: "char" }>).matcher;
 }

 const adj: number[][] = Array.from({ length: vCount }, () => []);
 const multEdges: [number, number][] = [];

 let hasForbid = false;
 const slotByNode = new Int32Array(nodes.length).fill(-1);
 const slotMatchers: CharMatcher[] = [];
 const slotKeyToIdx = new Map<string, number>();
 for (let id = 0; id < nodes.length; id++) {
  const n = nodes[id]!;
  if (n.kind !== "assert") continue;
  if (n.assert === "forbidPrev") hasForbid = true;
  else if (n.assert === "forbidNext" && n.forbid) {
   hasForbid = true;
   const m = n.forbid;
   const key = `${m.a0},${m.a1},${m.a2},${m.a3},${m.nonAscii.length},${m.nonAscii[0]?.[0] ?? 0}`;
   let slot = slotKeyToIdx.get(key);
   if (slot === undefined && slotMatchers.length < 12) {
    slot = slotMatchers.length;
    slotKeyToIdx.set(key, slot);
    slotMatchers.push(m);
   }
   if (slot !== undefined) slotByNode[id] = slot;
  }
 }

 if (hasForbid) {
  const stride = 1 << slotMatchers.length;
  for (let u = 0; u < vCount; u++) {
   const src = u === 0 ? startNode : (nodes[charIds[u - 1]!] as Extract<NfaNode, { kind: "char" }>).out;
   if (src < 0) continue;
   const dfs = new Map<number, number>();
   const waysMap = new Map<number, number>();
   const postKeys: number[] = [];
   const stack: number[] = [src * stride];
   while (stack.length > 0) {
    const key = stack[stack.length - 1]!;
    const st = dfs.get(key) ?? 0;
    if (st === 2) { stack.pop(); continue; }
    if (st === 0) {
     dfs.set(key, 1);
     const id = Math.floor(key / stride);
     const mask = key % stride;
     const node = nodes[id]!;
     if (node.kind === "eps") {
      if (node.out >= 0) {
       const nk = node.out * stride + mask;
       if (!dfs.has(nk)) stack.push(nk);
      }
     } else if (node.kind === "assert") {
      if (node.assert === "forbidPrev" && u >= 1 && node.forbid && isSubset(matchers[u]!, node.forbid)) {
       // blocked by previous char
      } else {
       const nextMask = node.assert === "forbidNext" && slotByNode[id]! >= 0 ? (mask | (1 << slotByNode[id]!)) : mask;
       if (node.out >= 0) {
        const nk = node.out * stride + nextMask;
        if (!dfs.has(nk)) stack.push(nk);
       }
      }
     } else if (node.kind === "split") {
      if (node.out1 >= 0) {
       const nk1 = node.out1 * stride + mask;
       if (!dfs.has(nk1)) stack.push(nk1);
      }
      if (node.out2 >= 0) {
       const nk2 = node.out2 * stride + mask;
       if (!dfs.has(nk2)) stack.push(nk2);
      }
     }
    } else {
     stack.pop();
     dfs.set(key, 2);
     postKeys.push(key);
    }
   }
   waysMap.set(src * stride, 1);
   const vWays = new Map<number, number>();
   for (let k = postKeys.length - 1; k >= 0; k--) {
    const key = postKeys[k]!;
    const w = waysMap.get(key) ?? 0;
    if (w === 0) continue;
    const id = Math.floor(key / stride);
    const mask = key % stride;
    const node = nodes[id]!;
    if (node.kind === "char") {
     const v = charIndexByNode[id]!;
     let blocked = false;
     if (mask !== 0) {
      const mv = matchers[v]!;
      for (let b = 0; b < slotMatchers.length; b++) {
       if ((mask & (1 << b)) !== 0 && isSubset(mv, slotMatchers[b]!)) { blocked = true; break; }
      }
     }
     if (!blocked) vWays.set(v, Math.min(2, (vWays.get(v) ?? 0) + w));
    } else if (node.kind === "eps") {
     if (node.out >= 0) {
      const nk = node.out * stride + mask;
      waysMap.set(nk, Math.min(2, (waysMap.get(nk) ?? 0) + w));
     }
    } else if (node.kind === "assert") {
     if (!(node.assert === "forbidPrev" && u >= 1 && node.forbid && isSubset(matchers[u]!, node.forbid)) && node.out >= 0) {
      const nextMask = node.assert === "forbidNext" && slotByNode[id]! >= 0 ? (mask | (1 << slotByNode[id]!)) : mask;
      const nk = node.out * stride + nextMask;
      waysMap.set(nk, Math.min(2, (waysMap.get(nk) ?? 0) + w));
     }
    } else if (node.kind === "split") {
     if (node.out1 >= 0) {
      const nk1 = node.out1 * stride + mask;
      waysMap.set(nk1, Math.min(2, (waysMap.get(nk1) ?? 0) + w));
     }
     if (node.out2 >= 0) {
      const nk2 = node.out2 * stride + mask;
      waysMap.set(nk2, Math.min(2, (waysMap.get(nk2) ?? 0) + w));
     }
    }
   }
   for (const [v, w] of vWays) {
    adj[u]!.push(v);
    if (w >= 2) multEdges.push([u, v]);
   }
  }
 } else {
  // Iterative topological DP over the guaranteed-acyclic epsilon subgraph
  const dfsState = new Uint8Array(nodes.length);
  const ways = new Int32Array(nodes.length);
  const postOrder: number[] = [];
  const dfsStack: number[] = [];
  const touched: number[] = [];

  for (let u = 0; u < vCount; u++) {
   const src = u === 0 ? startNode : (nodes[charIds[u - 1]!] as Extract<NfaNode, { kind: "char" }>).out;
   if (src < 0) continue;

   postOrder.length = 0;
   touched.length = 0;
   dfsStack.length = 0;
   dfsStack.push(src);

   while (dfsStack.length > 0) {
    const top = dfsStack[dfsStack.length - 1]!;
    if (dfsState[top] === 2) {
     dfsStack.pop();
     continue;
    }
    if (dfsState[top] === 0) {
     dfsState[top] = 1;
     touched.push(top);
     const node = nodes[top]!;
     if (node.kind === "eps" || node.kind === "assert") {
      if (node.out >= 0 && dfsState[node.out] === 0) dfsStack.push(node.out);
     } else if (node.kind === "split") {
      if (node.out1 >= 0 && dfsState[node.out1] === 0) dfsStack.push(node.out1);
      if (node.out2 >= 0 && dfsState[node.out2] === 0) dfsStack.push(node.out2);
     }
    } else {
     dfsStack.pop();
     dfsState[top] = 2;
     postOrder.push(top);
    }
   }

   ways[src] = 1;
   const targets: number[] = [];
   for (let k = postOrder.length - 1; k >= 0; k--) {
    const id = postOrder[k]!;
    const w = ways[id]!;
    if (w === 0) continue;
    const node = nodes[id]!;
    if (node.kind === "char") {
     targets.push(charIndexByNode[id]!);
    } else if (node.kind === "eps" || node.kind === "assert") {
     if (node.out >= 0) ways[node.out] = Math.min(2, ways[node.out]! + w);
    } else if (node.kind === "split") {
     if (node.out1 >= 0) ways[node.out1] = Math.min(2, ways[node.out1]! + w);
     if (node.out2 >= 0) ways[node.out2] = Math.min(2, ways[node.out2]! + w);
    }
   }

   for (let k = 0; k < targets.length; k++) {
    const v = targets[k]!;
    adj[u]!.push(v);
    if (ways[charIds[v - 1]!]! >= 2) multEdges.push([u, v]);
   }

   for (let k = 0; k < touched.length; k++) {
    const id = touched[k]!;
    dfsState[id] = 0;
    ways[id] = 0;
   }
  }
 }

 // Reflexive-transitive reachability in G
 const reach = new Uint8Array(vCount * vCount);
 const bfsQueue: number[] = [];
 for (let src = 0; src < vCount; src++) {
  const rowOffset = src * vCount;
  reach[rowOffset + src] = 1;
  bfsQueue.length = 0;
  bfsQueue.push(src);
  for (let head = 0; head < bfsQueue.length; head++) {
   const cur = bfsQueue[head]!;
   const nexts = adj[cur]!;
   for (let k = 0; k < nexts.length; k++) {
    const nxt = nexts[k]!;
    if (reach[rowOffset + nxt] === 0) {
     reach[rowOffset + nxt] = 1;
     bfsQueue.push(nxt);
    }
   }
  }
 }

 // Check 1: parallel-edge EDA (mult(u, u') >= 2 and u' can reach u in G)
 for (let k = 0; k < multEdges.length; k++) {
  const [u, uPrime] = multEdges[k]!;
  if (reach[uPrime * vCount + u] === 1) return true;
 }

 // Build reachable self-product graph G^2 on canonicalized unordered pairs (u <= v)
 const pairToIdx = new Map<number, number>();
 const pairU: number[] = [];
 const pairV: number[] = [];
 const g2Adj: number[][] = [];

 const maxVisits = strict ? MAX_PRODUCT_VISITS : 32_768;
 const getPairIdx = (u: number, v: number): number | undefined => {
  const a = u <= v ? u : v;
  const b = u <= v ? v : u;
  const key = a * vCount + b;
  const existing = pairToIdx.get(key);
  if (existing !== undefined) return existing;
  if (pairU.length >= maxVisits) return undefined;
  const idx = pairU.length;
  pairToIdx.set(key, idx);
  pairU.push(a);
  pairV.push(b);
  g2Adj.push([]);
  return idx;
 };

 getPairIdx(0, 0);
 for (let idx = 0; idx < pairU.length; idx++) {
  const u = pairU[idx]!;
  const v = pairV[idx]!;
  const out = g2Adj[idx]!;
  const nextU = adj[u]!;
  if (u === v) {
   for (let i = 0; i < nextU.length; i++) {
    const uPrime = nextU[i]!;
    const mu = matchers[uPrime]!;
    for (let j = i; j < nextU.length; j++) {
     const vPrime = nextU[j]!;
     if (!overlaps(mu, matchers[vPrime]!)) continue;
     const target = getPairIdx(uPrime, vPrime);
     if (target === undefined) return true; // budget exceeded -> fail closed
     out.push(target);
    }
   }
  } else {
   const nextV = adj[v]!;
   for (let i = 0; i < nextU.length; i++) {
    const uPrime = nextU[i]!;
    const mu = matchers[uPrime]!;
    for (let j = 0; j < nextV.length; j++) {
     const vPrime = nextV[j]!;
     if (!overlaps(mu, matchers[vPrime]!)) continue;
     const target = getPairIdx(uPrime, vPrime);
     if (target === undefined) return true; // budget exceeded -> fail closed
     out.push(target);
    }
   }
  }
 }

 // Check 2: Iterative Tarjan's SCC over reachable G^2
 const nPairs = pairU.length;
 const indexArr = new Int32Array(nPairs).fill(-1);
 const lowlink = new Int32Array(nPairs);
 const onStack = new Uint8Array(nPairs);
 const sccOf = new Int32Array(nPairs).fill(-1);
 const sccs: number[][] = [];
 const tarjanStack: number[] = [];
 const frameNode: number[] = [];
 const frameEdge: number[] = [];
 let nextIndex = 0;
 const idaEdges: [number, number][] = [];
 let hasCycle = false;

 for (let start = 0; start < nPairs; start++) {
  if (indexArr[start] !== -1) continue;
  indexArr[start] = nextIndex;
  lowlink[start] = nextIndex;
  nextIndex += 1;
  tarjanStack.push(start);
  onStack[start] = 1;
  frameNode.push(start);
  frameEdge.push(0);

  while (frameNode.length > 0) {
   const depth = frameNode.length - 1;
   const v = frameNode[depth]!;
   const edges = g2Adj[v]!;
   const ei = frameEdge[depth]!;
   if (ei < edges.length) {
    frameEdge[depth] = ei + 1;
    const w = edges[ei]!;
    if (indexArr[w] === -1) {
     indexArr[w] = nextIndex;
     lowlink[w] = nextIndex;
     nextIndex += 1;
     tarjanStack.push(w);
     onStack[w] = 1;
     frameNode.push(w);
     frameEdge.push(0);
    } else if (onStack[w] === 1 && indexArr[w]! < lowlink[v]!) {
     lowlink[v] = indexArr[w]!;
    }
   } else {
    frameNode.pop();
    frameEdge.pop();
    if (frameNode.length > 0) {
     const parent = frameNode[frameNode.length - 1]!;
     if (lowlink[v]! < lowlink[parent]!) lowlink[parent] = lowlink[v]!;
    }
    if (lowlink[v] === indexArr[v]) {
     const sccId = sccs.length;
     const scc: number[] = [];
     for (;;) {
      const w = tarjanStack.pop()!;
      onStack[w] = 0;
      sccOf[w] = sccId;
      scc.push(w);
      if (w === v) break;
     }
     sccs.push(scc);
     const isCyclic = scc.length > 1 || g2Adj[v]!.includes(v);
     if (!isCyclic) continue;
     hasCycle = true;
     let hasDiag = false;
     let hasOffDiag = false;
     const sccIda: [number, number][] = [];
     for (let k = 0; k < scc.length; k++) {
      const pIdx = scc[k]!;
      const pu = pairU[pIdx]!;
      const pv = pairV[pIdx]!;
      if (pu === pv) {
       hasDiag = true;
      } else {
       hasOffDiag = true;
       if (reach[pu * vCount + pv] === 1) {
        if (strict) return true; // IDA
        sccIda.push([pu, pv]);
       } else if (reach[pv * vCount + pu] === 1) {
        if (strict) return true; // IDA
        sccIda.push([pv, pu]);
       }
      }
      if (hasDiag && hasOffDiag) {
       return true; // EDA
      }
     }
     if (!(hasDiag && hasOffDiag)) idaEdges.push(...sccIda);
    }
   }
  }
 }

 if (!strict && idaEdges.length > 0) {
  const gSccOf = new Int32Array(vCount).fill(-1);
  const gSccs: number[][] = [];
  for (let u = 0; u < vCount; u++) {
   if (gSccOf[u] !== -1) continue;
   const sid = gSccs.length;
   const members: number[] = [];
   for (let v = u; v < vCount; v++) {
    if (reach[u * vCount + v] === 1 && reach[v * vCount + u] === 1) {
     gSccOf[v] = sid;
     members.push(v);
    }
   }
   gSccs.push(members);
  }
  const numGSccs = gSccs.length;
  const idaSccAdj: Set<number>[] = Array.from({ length: numGSccs }, () => new Set<number>());
  const internalIda = new Uint8Array(numGSccs);
  for (const [a, b] of idaEdges) {
   const sa = gSccOf[a]!;
   const sb = gSccOf[b]!;
   if (sa === sb) internalIda[sa] = 1;
   else idaSccAdj[sa]!.add(sb);
  }
  const memo = new Int32Array(numGSccs).fill(-1);
  const chainLen = (s: number): number => {
   const m = memo[s]!;
   if (m >= 0) return m;
   if (m === -2) return 1;
   memo[s] = -2;
   let best = internalIda[s] ? 2 : 1;
   for (const t of idaSccAdj[s]!) best = Math.max(best, 1 + chainLen(t));
   memo[s] = best;
   return best;
  };
  let maxChain = 0;
  for (let s = 0; s < numGSccs; s++) {
   if (internalIda[s] || idaSccAdj[s]!.size > 0) {
    maxChain = Math.max(maxChain, chainLen(s));
   }
  }
  if (maxChain >= (anchored ? 3 : 2)) {
   if (anchored || maxChain >= 3) return true;
   // !anchored && maxChain === 2: allow ONLY via Disjoint-Separator proof
   for (let s = 0; s < numGSccs; s++) {
    if (internalIda[s]) return true;
   }
   const isSeparated = (sa: number, sb: number): boolean => {
    const sbMembers = gSccs[sb]!;
    const visited = new Uint8Array(vCount);
    const q: number[] = [];
    for (const u of gSccs[sa]!) {
     visited[u] = 1;
     q.push(u);
    }
    for (let head = 0; head < q.length; head++) {
     const u = q[head]!;
     for (const nxt of adj[u]!) {
      if (gSccOf[nxt] === sb) return false;
      if (visited[nxt] === 1) continue;
      visited[nxt] = 1;
      if (gSccOf[nxt] !== sa) {
       const mNxt = matchers[nxt];
       if (mNxt && sbMembers.every((sbm) => !overlaps(mNxt, matchers[sbm]!))) {
        continue;
       }
      }
      q.push(nxt);
     }
    }
    return true;
   };
   for (let sa = 0; sa < numGSccs; sa++) {
    for (const sb of idaSccAdj[sa]!) {
     if (!isSeparated(sa, sb)) return true;
    }
   }
  }
 }

 // Check 3: Acyclic G^2 DAG ambiguity fanout (catches bounded quantifier chains and unrolled ambiguous alternations)
 const AMBIG_PATH_CAP = 4_096;
 const AMBIG_PATH_CAP_WITH_IDA = 48;
 const AMBIG_PATH_CAP_UNANCHORED_CYCLE = 8;
 const pathCap = !strict && idaEdges.length > 0
  ? AMBIG_PATH_CAP_WITH_IDA
  : !strict && !cycleAnchored && hasCycle
  ? AMBIG_PATH_CAP_UNANCHORED_CYCLE
  : AMBIG_PATH_CAP;
 const multSet = multEdges.length > 0 ? new Set(multEdges.map(([u, v]) => u * vCount + v)) : undefined;
 const diagWays = new Float64Array(nPairs);
 const offWays = new Float64Array(nPairs);
 const totalWays = (p: number): number => Math.min(pathCap, diagWays[p]! + offWays[p]!);
 if (nPairs > 0) diagWays[0] = 1;

 for (let s = sccs.length - 1; s >= 0; s--) {
  const scc = sccs[s]!;
  if (scc.length > 1) {
   let maxDiag = 0;
   let maxOff = 0;
   for (let k = 0; k < scc.length; k++) {
    const p = scc[k]!;
    if (diagWays[p]! > maxDiag) maxDiag = diagWays[p]!;
    if (offWays[p]! > maxOff) maxOff = offWays[p]!;
   }
   for (let k = 0; k < scc.length; k++) {
    const p = scc[k]!;
    if (pairU[p] === pairV[p]) {
     if (maxDiag > diagWays[p]!) diagWays[p] = maxDiag;
     if (maxOff > offWays[p]!) offWays[p] = maxOff;
    } else {
     const tot = Math.min(pathCap, maxDiag + maxOff);
     if (tot > offWays[p]!) offWays[p] = tot;
    }
   }
  }
  for (let k = 0; k < scc.length; k++) {
   const p = scc[k]!;
   const w = totalWays(p);
   if (w === 0) continue;
   if (w >= pathCap) return true;
   const pDiag = pairU[p] === pairV[p];
   const edges = g2Adj[p]!;
   for (let ei = 0; ei < edges.length; ei++) {
    const q = edges[ei]!;
    if (sccOf[q] === s) continue;
    const qDiag = pairU[q] === pairV[q];
    if (pDiag && qDiag) {
     if (multSet?.has(pairU[p]! * vCount + pairU[q]!)) {
      if (w > diagWays[q]!) diagWays[q] = w;
      offWays[q] = Math.min(pathCap, offWays[q]! + w);
     } else if (w > diagWays[q]!) {
      diagWays[q] = w;
     }
    } else {
     offWays[q] = Math.min(pathCap, offWays[q]! + w);
    }
    if (totalWays(q) >= pathCap) return true;
   }
  }
 }

 return false;
}

/**
 * Bounded ReDoS safety check for rule/flow regexes (SPEC §2): validates syntax, bounded AST/NFA
 * construction, nested nullable repeats, parallel-edge EDA, cyclic EDA, anchoring-aware
 * polynomial IDA (chain >= 3 anchored, chain >= 2 unanchored without disjoint separator),
 * high-fanout acyclic G^2 DAG ambiguity (> 4096), and definite-assignment backreference provenance.
 */
export function hasCatastrophicAmbiguity(source: string): boolean {
 if (isLearnedStopSource(source)) return false;
 const lookarounds: LookaroundEntry[] = [];
 const ast = parseRegexAST(source, true, lookarounds);
 if (!ast) return true;
 for (const { node: sub, atStart } of [{ node: ast, atStart: false }, ...lookarounds]) {
  const nfa = buildNfa(sub, true);
  if (!nfa) return true;
  const anchored = isTopLevelAnchored(sub);
  if (hasAmbiguity(nfa, false, anchored, anchored || atStart)) return true;
 }
 return false;
}

/**
 * Compile a JS non-Unicode `/i` regular expression subset into a linear-time Thompson NFA
 * after verifying syntax, state caps, non-empty-match, and Product-NFA (G^2) unambiguity.
 */
export function compileSafeRegex(source: string): SafeRegex | undefined {
 if (typeof source !== "string" || source.length === 0) return undefined;
 try {
  new RegExp(source, "i");
 } catch {
  return undefined;
 }
 const ast = parseRegexAST(source);
 if (!ast) return undefined;
 const nfa = buildNfa(ast);
 if (!nfa) return undefined;
 if (testNfa(nfa, "")) return undefined;
 if (hasAmbiguity(nfa, true)) return undefined;
 return {
  source,
  test: (input: string): boolean => testNfa(nfa, input),
 };
}
