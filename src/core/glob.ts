import type { GlobMatcher } from "../types.ts";

const MAX_GLOB = 300;
const INPUT_CAP = 20_000;

export function normalizeGlobPath(raw: string): string {
 let s = raw.replace(/\\/g, "/").replace(/\/+/g, "/");
 if (s === "/") return "/";
 const leadingSlash = s.startsWith("/");
 if (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
 const out: string[] = [];
 for (const seg of s.split("/")) {
  if (seg === "" || seg === ".") continue;
  if (seg === "..") {
   const atDriveRoot = out.length === 1 && /^[A-Za-z]:$/.test(out[0]!);
   if (out.length > 0 && out[out.length - 1] !== ".." && !atDriveRoot) {
    out.pop();
   } else if (!leadingSlash && !atDriveRoot) {
    out.push("..");
   }
  } else {
   out.push(seg);
  }
 }
 return (leadingSlash ? "/" : "") + out.join("/");
}

/** Validate character class syntax in a glob pattern so malformed `[unclosed` fails at load. */
function validateGlobSyntax(pattern: string): string | undefined {
 if (pattern.trim().length === 0) return "path_glob pattern must not be empty";
 if (pattern.length > MAX_GLOB) return `path_glob pattern is ${pattern.length} chars, cap ${MAX_GLOB}`;
 if (/[\u0000-\u001f\u007f]/.test(pattern)) return "invalid path_glob pattern";
 if (pattern.includes("***")) return "invalid path_glob pattern: *** is not allowed";
 for (let i = 0; i < pattern.length; i++) {
  if (pattern[i] !== "[") continue;
  let j = i + 1;
  if (j < pattern.length && (pattern[j] === "!" || pattern[j] === "^")) j++;
  if (j < pattern.length && pattern[j] === "]") return "invalid path_glob pattern: empty []";
  while (j < pattern.length && pattern[j] !== "]" && pattern[j] !== "/") j++;
  if (j >= pattern.length || pattern[j] !== "]") return "invalid path_glob pattern: unclosed [";
  i = j;
 }
 return undefined;
}

export function compileGlob(raw: string): GlobMatcher | string {
 const err = validateGlobSyntax(raw);
 if (err !== undefined) return err;
 const pattern = normalizeGlobPath(raw);
 const segments = pattern === "" ? [] : pattern.split("/");
 if (segments.length === 0) return "path_glob pattern must not be empty";
 return { kind: "glob", pattern, segments };
}

type SegToken =
 | { kind: "star" }
 | { kind: "q" }
 | { kind: "lit"; ch: string }
 | { kind: "class"; neg: boolean; body: string };

function asciiCaseVariants(ch: string): readonly string[] {
 const code = ch.charCodeAt(0);
 if (code >= 65 && code <= 90) return [ch, String.fromCharCode(code + 32)];
 if (code >= 97 && code <= 122) return [ch, String.fromCharCode(code - 32)];
 return [ch];
}

function asciiLower(ch: string): string {
 const code = ch.charCodeAt(0);
 return code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : ch;
}

function tokenizeSegPattern(pat: string): SegToken[] {
 const out: SegToken[] = [];
 for (let i = 0; i < pat.length; i++) {
  const c = pat[i]!;
  if (c === "*") {
   if (out.length === 0 || out[out.length - 1]!.kind !== "star") out.push({ kind: "star" });
  } else if (c === "?") {
   out.push({ kind: "q" });
  } else if (c === "[") {
   let j = i + 1;
   const neg = j < pat.length && (pat[j] === "!" || pat[j] === "^");
   if (neg) j++;
   const start = j;
   while (j < pat.length && pat[j] !== "]") j++;
   out.push({ kind: "class", neg, body: pat.slice(start, j) });
   i = j;
  } else {
   out.push({ kind: "lit", ch: c.toLowerCase() });
  }
 }
 return out;
}

function classMatches(neg: boolean, body: string, ch: string): boolean {
 const variants = asciiCaseVariants(ch);
 const folded = asciiLower(ch);
 let hit = false;
 for (let i = 0; i < body.length; i++) {
  const a = body[i]!;
  if (i + 2 < body.length && body[i + 1] === "-") {
   const b = body[i + 2]!;
   if (a <= b && variants.some((v) => v >= a && v <= b)) { hit = true; break; }
   i += 2;
  } else if (asciiLower(a) === folded) {
   hit = true;
   break;
  }
 }
 return neg ? !hit : hit;
}

/** Linear-time non-backtracking wildcard DP within a single path segment (`*`, `?`, `[...]`). */
function matchSegment(pat: string, seg: string): boolean {
 if (pat === "*") return true;
 const tokens = tokenizeSegPattern(pat);
 const m = tokens.length;
 const n = seg.length;
 let dp = new Uint8Array(m + 1);
 dp[0] = 1;
 for (let j = 1; j <= m; j++) {
  if (tokens[j - 1]!.kind === "star") dp[j] = dp[j - 1]!;
 }
 for (let i = 0; i < n; i++) {
  const ch = seg[i]!;
  const next = new Uint8Array(m + 1);
  for (let j = 1; j <= m; j++) {
   const t = tokens[j - 1]!;
   if (t.kind === "star") {
    next[j] = next[j - 1]! | dp[j]!;
   } else if (dp[j - 1]!) {
    if (t.kind === "q") next[j] = 1;
    else if (t.kind === "lit") next[j] = ch.toLowerCase() === t.ch ? 1 : 0;
    else if (classMatches(t.neg, t.body, ch)) next[j] = 1;
   }
  }
  dp = next;
 }
 return dp[m] === 1;
}

/** Iterative segment-level DP: O(|pathSegments| * |patternSegments|), zero backtracking. */
export function matchGlob(matcher: GlobMatcher, targetPath: string): boolean {
 if (!targetPath || targetPath.length > INPUT_CAP) return false;
 const norm = normalizeGlobPath(targetPath);
 const pathSegs = norm === "" ? [] : norm.split("/");
 const patSegs = matcher.segments;
 const m = patSegs.length;
 const n = pathSegs.length;

 let dp = new Uint8Array(m + 1);
 dp[0] = 1;
 for (let j = 1; j <= m; j++) {
  if (patSegs[j - 1] === "**") dp[j] = dp[j - 1]!;
 }
 for (let i = 0; i < n; i++) {
  const seg = pathSegs[i]!;
  const next = new Uint8Array(m + 1);
  for (let j = 1; j <= m; j++) {
   const p = patSegs[j - 1]!;
   if (p === "**") {
    next[j] = next[j - 1]! | dp[j]!;
   } else if (dp[j - 1] === 1 && matchSegment(p, seg)) {
    next[j] = 1;
   }
  }
  dp = next;
 }
 return dp[m] === 1;
}
