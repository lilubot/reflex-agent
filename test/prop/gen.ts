// Seeded property-test toolkit (zero deps). Reproduce any failure with:
//   REFLEX_PROP_SEED=<seed> bun test test/prop
import type { ReflexAction, ReflexEvent, ReflexState } from "../../src/types";

export type Rng = {
  next(): number;
  int(min: number, max: number): number;
  pick<T>(xs: readonly T[]): T;
  bool(): boolean;
  chance(p: number): boolean;
};

/** mulberry32 — small, fast, deterministic; good enough for input biasing. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const fnv1a = (s: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
};

export const SEED = Number.parseInt(process.env.REFLEX_PROP_SEED ?? "", 10) || 20261015;
export const RUNS = Number.parseInt(process.env.REFLEX_PROP_RUNS ?? "", 10) || 300;

/** Per-property stream derived from SEED ^ fnv1a(name): reproducible independent of test order. */
export function rngFor(name: string): Rng {
  const next = mulberry32((SEED ^ fnv1a(name)) >>> 0);
  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    pick: (xs) => xs[Math.floor(next() * xs.length)]!,
    bool: () => next() < 0.5,
    chance: (p) => next() < p,
  };
}

const show = (v: unknown): string => {
  try {
    return JSON.stringify(v, (_k, val) => (val instanceof RegExp ? `/${val.source}/${val.flags}` : val)) ?? String(v);
  } catch {
    return String(v);
  }
};

/** Runs `prop` over `runs` generated cases; any failure throws with seed, case index and case JSON. */
export function forAll<T>(name: string, gen: (r: Rng) => T, prop: (value: T, r: Rng) => void, runs: number = RUNS): void {
  const derived = (SEED ^ fnv1a(name)) >>> 0;
  const r = rngFor(name);
  let last: unknown;
  for (let i = 0; i < runs; i++) {
    try {
      last = gen(r);
      prop(last as T, r);
    } catch (e) {
      throw new Error(
        `${name}: property failed at case ${i} of ${runs}\n` +
        `repro: REFLEX_PROP_SEED=${SEED} bun test test/prop (derived rng ${derived})\n` +
        `case: ${show(last)}\n` +
        `cause: ${e instanceof Error ? e.message : String(e)}`,
        { cause: e },
      );
    }
  }
}

// ---- small-input-biased string generators ----

const PLAIN = "abcxyzABC01_ .:-~/\t#@!-";
export function smallText(r: Rng, maxLen = 12): string {
  const n = r.int(0, maxLen);
  let s = "";
  for (let i = 0; i < n; i++) s += PLAIN[r.int(0, PLAIN.length - 1)];
  return s;
}

const NASTY = [
  "", "\uFEFF", "\r\n", "\n", "\r", "---", "----", "-- -", ":", "::", "on:", "on: tool", "match: a~(",
  "do: block", "state:", "once: sometimes", "when: has:", "when: remote~(", "~", "a~", "~a", "\\",
  "(", ")", "[", "]", "{", "}", "^", "$", "*", "+", "?", "|", "日", "≡", "\u0000", "\"", "'", ",",
  "has:", "remote~", "0", "-1", "3.5", "true", "null", "   ", "\t",
];
export function nastyText(r: Rng, maxParts = 8): string {
  const n = r.int(0, maxParts);
  let s = "";
  for (let i = 0; i < n; i++) s += r.chance(0.7) ? r.pick(NASTY) : smallText(r, 6);
  return s;
}

export function shuffled<T>(r: Rng, xs: readonly T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = r.int(0, i);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

// ---- legal reflex file generation ----

export const EVENTS: readonly ReflexEvent[] = ["prompt", "tool", "result", "stop"];
export const ACTIONS: readonly ReflexAction[] = ["inject", "block", "ask"];
export const STATES: readonly ReflexState[] = ["shadow", "active"];
export const FIELDS: readonly string[] = ["text", "command", "tool", "path", "content", "tool_calls", "error", "custom_f"];

/** Regex sources that always compile under /i, are single-line, never contain `~`, stay under 300 chars. */
export const SAFE_RE: readonly string[] = [
  "a", "b", "foo", "^x", "x$", "^", "$", ".", "..", "[a-z]+", "\\d+", "\\w+", "\\s",
  "a|b", "(a|b)", "(?:ab)c?", "[^x]", "y*", "z+", "a\\.c", "\\bword\\b", "^ab|cd$",
];
/** The subset of SAFE_RE that matches "abc" — for reflexes that must fire. */
export const MATCHES_ABC: readonly string[] = SAFE_RE.filter((s) => new RegExp(s, "i").test("abc"));

const HAS_FILES = ["package.json", "README.md", "a", "src", "x_y.txt", "dir"];

export type LegalWhen = { kind: "has"; file: string } | { kind: "remote"; source: string };

export interface LegalReflex {
  on: ReflexEvent;
  do: ReflexAction;
  state: ReflexState;
  once: "turn" | "session";
  field?: string;
  source: string;
  when: LegalWhen[];
  body: string;
  /** rendered file — always parses, except on:result + do:block/ask which the parser rejects by contract */
  content: string;
}

/** Generates one legal reflex file (frontmatter + body), keys sometimes omitted to cover parser defaults. */
export function genLegal(r: Rng): LegalReflex {
  const on = r.pick(EVENTS);
  const action = r.pick(ACTIONS);
  const bare = r.bool();
  const field = bare ? undefined : r.pick(FIELDS);
  const source = r.pick(SAFE_RE);
  const state = r.pick(STATES);
  const stopBlock = on === "stop" && action === "block"; // parser contract: stop guards must be once: session
  const once = stopBlock ? "session" : r.chance(0.5) ? "turn" : "session";
  const when: LegalWhen[] = [];
  if (r.chance(0.3)) {
    for (let i = 0, n = r.int(1, 2); i < n; i++) {
      when.push(r.chance(0.5) ? { kind: "has", file: r.pick(HAS_FILES) } : { kind: "remote", source: r.pick(SAFE_RE) });
    }
  }
  const bodyLines = r.chance(0.2) ? [] : Array.from({ length: r.int(1, 3) }, () => smallText(r, 15) || "x");
  const body = bodyLines.join("\n");
  const stateExplicit = r.chance(0.7);
  const onceExplicit = stopBlock || r.chance(0.5);
  const lines = ["---", `on: ${on}`, `match: ${field === undefined ? source : `${field}~${source}`}`, `do: ${action}`];
  if (stateExplicit) lines.push(`state: ${state}`);
  if (onceExplicit) lines.push(`once: ${once}`);
  if (when.length) {
    lines.push(`when: ${when.map((c) => (c.kind === "has" ? `has:${c.file}` : `remote~${c.source}`)).join(",")}`);
  }
  lines.push("---", body);
  return {
    on,
    do: action,
    state: stateExplicit ? state : "active",
    once: onceExplicit ? once : "turn",
    field,
    source,
    when,
    body,
    content: `${lines.join("\n")}\n`,
  };
}
