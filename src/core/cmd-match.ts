import type { CmdMatcher } from "../types.ts";

const INPUT_CAP = 20_000;
const MAX_CMD_PATTERN = 300;
const MAX_SUBSHELL_DEPTH = 8;

export interface ShellToken {
 readonly text: string;
 readonly quoted: boolean;
 readonly envAssign?: boolean;
}

export interface ParsedShell {
 readonly segments: readonly (readonly ShellToken[])[];
 readonly segmentTexts?: readonly string[];
 readonly malformed: boolean;
 readonly wrapperSegIndices?: ReadonlySet<number>;
 readonly buildResidual?: (exempted: readonly boolean[]) => string;
 readonly tailExempted?: (exempted: readonly boolean[]) => boolean;
}

const GIT_VALUED_GLOBAL = new Set([
 "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env",
 "--super-prefix", "--exec-path", "--attr-source",
]);
const GIT_BOOL_GLOBAL = new Set([
 "-p", "-P", "--no-pager", "--paginate", "--no-optional-locks", "--bare",
 "--no-replace-objects", "--literal-pathspecs", "--glob-pathspecs",
 "--noglob-pathspecs", "--icase-pathspecs", "--no-advice",
]);
const SUDO_VALUED = new Set(["-u", "--user", "-g", "--group", "-C", "-p", "-h", "-r", "-t", "-U"]);
const SHELL_BINS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/** Parse `cmd "<pattern>"` into a compiled `CmdMatcher`, or an error string. */
export function parseCmdMatcher(raw: string): CmdMatcher | string {
 const trimmed = raw.trim();
 if (!/^cmd(?:\s|")/.test(trimmed)) return "cmd matcher requires a double-quoted pattern";
 const rest = trimmed.slice(3).trimStart();
 if (!rest.startsWith('"')) return "cmd matcher requires a double-quoted pattern";
 let pattern = "";
 let i = 1;
 let closed = false;
 while (i < rest.length) {
  const c = rest[i]!;
  if (c === "\\") {
   if (i + 1 >= rest.length) return "unclosed cmd pattern";
   const next = rest[i + 1]!;
   if (next === '"' || next === "\\") pattern += next;
   else if (next === "n") pattern += "\n";
   else if (next === "t") pattern += "\t";
   else pattern += "\\" + next;
   i += 2;
   continue;
  }
  if (c === '"') {
   closed = true;
   i++;
   break;
  }
  pattern += c;
  i++;
 }
 if (!closed || rest.slice(i).trim() !== "") return "unclosed or malformed cmd pattern";
 if (/[\u0000-\u001f\u007f]/.test(pattern)) return "invalid cmd pattern";
 const norm = pattern.trim();
 if (norm.length === 0) return "cmd pattern must not be empty";
 if (pattern.length > MAX_CMD_PATTERN) return `cmd pattern is ${pattern.length} chars, cap ${MAX_CMD_PATTERN}`;
 const rawTokens = norm.split(/\s+/);
 const tokens: string[][] = [];
 for (const tok of rawTokens) {
  const alts = tok.split("|");
  if (alts.some((a) => a.length === 0)) return "invalid cmd pattern: empty alternation";
  tokens.push(alts);
 }
 return { kind: "cmd", pattern, tokens };
}

interface HeredocOp {
 readonly delim: string;
 readonly quoted: boolean;
 readonly strip: boolean;
}

const HEREDOC_WORD = /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])|([^\s;&|<>()'"\\]+)/y;

/** `<<`/`<<-` operator at `i` (the first `<`, not a `<<<` here-string) plus its delimiter word. */
function readHeredocOperator(s: string, i: number): (HeredocOp & { readonly end: number }) | undefined {
 let j = i + 2;
 const strip = s[j] === "-";
 if (strip) j++;
 while (s[j] === " " || s[j] === "\t" || (s[j] === "\\" && s[j + 1] === "\n")) {
  j += s[j] === "\\" ? 2 : 1;
 }
 let delim = "";
 let quoted = false;
 HEREDOC_WORD.lastIndex = j;
 for (let m = HEREDOC_WORD.exec(s); m; m = HEREDOC_WORD.exec(s)) {
  j = HEREDOC_WORD.lastIndex;
  if (m[4] !== undefined) {
   delim += m[4];
  } else if (m[3] === "\n") {
   // Backslash-newline is line continuation, not delimiter quoting.
  } else {
   quoted = true;
   delim += m[1] ?? m[3] ?? m[2]!.replace(/\\(\n|["\\$`])/g, (_, ch: string) => (ch === "\n" ? "" : ch));
  }
 }
 if (/['"\\]/.test(s[j] ?? "") || (delim === "" && !quoted)) return undefined;
 return { delim, quoted, strip, end: j };
}

function hasOddTrailingBackslashes(s: string, start: number, end: number): boolean {
 let count = 0;
 for (let k = end - 1; k >= start && s[k] === "\\"; k--) count++;
 return (count & 1) === 1;
}

/** Body of the heredoc starting at line `start`: ends at the first line equal to the delimiter, else at end of input. */
function heredocBodyExtent(s: string, start: number, op: HeredocOp): { readonly bodyEnd: number; readonly next: number } {
 let pos = start;
 for (;;) {
  let nl = s.indexOf("\n", pos);
  let lineEnd = nl < 0 ? s.length : nl;
  let line = s.slice(pos, lineEnd);
  if (!op.quoted) {
   while (nl >= 0 && hasOddTrailingBackslashes(s, pos, lineEnd)) {
    line = line.slice(0, -1);
    pos = nl + 1;
    nl = s.indexOf("\n", pos);
    lineEnd = nl < 0 ? s.length : nl;
    line += s.slice(pos, lineEnd);
   }
  }
  if ((op.strip ? line.replace(/^\t+/, "") : line) === op.delim) {
   return { bodyEnd: lineEnd, next: nl < 0 ? s.length : nl + 1 };
  }
  if (nl < 0) return { bodyEnd: s.length, next: s.length };
  pos = nl + 1;
 }
}

/** Steps over a `<<` operator or, at a newline, over the pending bodies; new loop index, or -1 if `s[i]` is neither. */
function stepHeredoc(s: string, i: number, pending: HeredocOp[]): number {
 if (s[i] === "<" && s[i + 1] === "<") {
  if (s[i + 2] === "<") return i + 2;
  const op = readHeredocOperator(s, i);
  if (!op) return i + 1;
  pending.push(op);
  return op.end - 1;
 }
 if (s[i] !== "\n" || pending.length === 0) return -1;
 let pos = i + 1;
 for (const op of pending) pos = heredocBodyExtent(s, pos, op).next;
 pending.length = 0;
 return pos - 1;
}

function findClosingBacktick(s: string, start: number): number {
 const pending: HeredocOp[] = [];
 let quote = "";
 for (let i = start; i < s.length; i++) {
  const c = s[i]!;
  if (quote) {
   if (c === "\\") {
    if (quote === '"' || s[i + 1] === "`" || s[i + 1] === "\\") i++;
    continue;
   }
   if (c === "`") return i;
   if (c === quote) quote = "";
   continue;
  }
  if (c === "\\") { i++; continue; }
  if (c === "`") return i;
  if (c === "'" || c === '"') { quote = c; continue; }
  const step = stepHeredoc(s, i, pending);
  if (step >= 0) i = step;
 }
 return -1;
}

function findClosingSubshell(s: string, start: number): number {
 let depth = 1;
 let quote = "";
 const pending: HeredocOp[] = [];
 for (let i = start; i < s.length; i++) {
  const c = s[i]!;
  if (quote) {
   if (quote === '"' && c === "\\") { i++; continue; }
   if (c === quote) quote = "";
   continue;
  }
  if (c === "\\") { i++; continue; }
  if (c === "'" || c === '"') { quote = c; continue; }
  const step = stepHeredoc(s, i, pending);
  if (step >= 0) { i = step; continue; }
  if (c === "(") depth++;
  else if (c === ")" && --depth === 0) return i;
 }
 return -1;
}

function skipRedirectTarget(s: string, i: number): number {
 if (i < s.length && s[i] === "&") {
  if (i + 1 < s.length && (/[0-9]/.test(s[i + 1]!) || s[i + 1] === "-")) {
   i++;
   while (i < s.length && /[0-9-]/.test(s[i]!)) i++;
   return i;
  }
  i++;
 }
 while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
 let quote = "";
 while (i < s.length) {
  const c = s[i]!;
  if (quote) {
   if (quote === '"' && c === "\\") { i += 2; continue; }
   if (c === quote) quote = "";
   i++;
   continue;
  }
  if (c === "\\") { i += 2; continue; }
  if (c === "'" || c === '"') { quote = c; i++; continue; }
  if (/[\s;&|<>()]/.test(c)) break;
  i++;
 }
 return i;
}

interface SubshellSpan {
 readonly start: number;
 readonly end: number;
 readonly open: "$(" | "`";
 readonly close: ")" | "`";
 readonly tree: ShellTree;
 readonly tokenIdx: number;
}

interface HeredocBody extends HeredocOp {
 body: string;
 subshells: SubshellSpan[];
}

interface RawSegmentNode {
 readonly kind: "raw";
 readonly sepBefore: string;
 readonly tokens: readonly ShellToken[];
 readonly rawText: string;
 readonly subshells: readonly SubshellSpan[];
 readonly heredocs: readonly HeredocBody[];
}

interface GroupNode {
 readonly kind: "group";
 readonly sepBefore: string;
 readonly open: "(";
 readonly close: ")";
 readonly inner: ShellTree;
}

interface HeredocNode {
 readonly kind: "heredoc";
 readonly sepBefore: string;
 readonly items: readonly HeredocBody[];
}

type TreeNode = RawSegmentNode | GroupNode | HeredocNode;

interface ShellTree {
 readonly nodes: readonly TreeNode[];
 readonly trailingSep: string;
 readonly trailingMalformed?: string;
 readonly malformed: boolean;
}

/** Strips unquoted heredoc `\<newline>` continuations while preserving physical source offsets. */
function stripBodyContinuations(body: string): { logical: string; srcIdx: number[] } {
 let logical = "";
 const srcIdx: number[] = [];
 for (let i = 0; i < body.length; i++) {
  const c = body[i]!;
  if (c === "\\" && i + 1 < body.length) {
   const next = body[i + 1]!;
   if (next === "\n") {
    i++;
    continue;
   }
   if (next === "\\" || next === "$" || next === "`") {
    logical += c + next;
    srcIdx.push(i, i + 1);
    i++;
    continue;
   }
  }
  logical += c;
  srcIdx.push(i);
 }
 return { logical, srcIdx };
}

/** `$(...)` and backtick substitutions in an unquoted heredoc body; `\`-escaped openers are prose. */
function scanBodySubstitutions(body: string, depth: number): { subs: SubshellSpan[]; malformed: boolean } {
 const subs: SubshellSpan[] = [];
 let malformed = false;
 if (depth >= MAX_SUBSHELL_DEPTH) return { subs, malformed };
 let logical = body;
 let srcIdx: number[] | undefined;
 if (body.includes("\\\n")) {
  const stripped = stripBodyContinuations(body);
  logical = stripped.logical;
  srcIdx = stripped.srcIdx;
 }
 for (let i = 0; i < logical.length; i++) {
  const c = logical[i]!;
  if (c === "\\") { i++; continue; }
  const dollar = c === "$" && logical[i + 1] === "(";
  if (!dollar && c !== "`") continue;
  const innerStart = dollar ? i + 2 : i + 1;
  const end = dollar ? findClosingSubshell(logical, innerStart) : findClosingBacktick(logical, innerStart);
  if (end < 0) continue;
  const inner = tokenizeTree(logical.slice(innerStart, end), depth + 1);
  if (inner.malformed) malformed = true;
  const startOff = srcIdx ? srcIdx[i]! : i;
  const endOff = (srcIdx ? srcIdx[end]! : end) + 1;
  subs.push(
   dollar
    ? { start: startOff, end: endOff, open: "$(", close: ")", tree: inner, tokenIdx: -1 }
    : { start: startOff, end: endOff, open: "`", close: "`", tree: inner, tokenIdx: -1 },
  );
  i = end;
 }
 return { subs, malformed };
}

function tokenizeTree(cmd: string, depth: number): ShellTree {
 const nodes: TreeNode[] = [];
 let rawTokens: ShellToken[] = [];
 let subshells: SubshellSpan[] = [];
 let tok = "";
 let started = false;
 let tokQuoted = false;
 let envAssign = false;
 let hadEscape = false;
 let winPath = false;
 let quote = "";
 let malformed = false;
 let segStart = 0;
 let pendingSep = "";
 let pending: HeredocBody[] = [];
 let segHeredocs: HeredocBody[] = [];

 const flushToken = () => {
  if (started) {
   rawTokens.push({
    text: tok,
    quoted: tokQuoted,
    ...(envAssign ? { envAssign: true } : {}),
   });
  }
  tok = "";
  started = false;
  tokQuoted = false;
  envAssign = false;
  hadEscape = false;
  winPath = false;
 };
 const flushRawSegment = (endIdx: number) => {
  flushToken();
  if (rawTokens.length > 0) {
   const slice = cmd.slice(segStart, endIdx);
   const lead = slice.length - slice.trimStart().length;
   const rawText = slice.trim();
   const adjusted = subshells.map((s) => ({
    ...s,
    start: s.start - segStart - lead,
    end: s.end - segStart - lead,
   }));
   nodes.push({
    kind: "raw",
    sepBefore: pendingSep,
    tokens: rawTokens,
    rawText,
    subshells: adjusted,
    heredocs: segHeredocs,
   });
   rawTokens = [];
   subshells = [];
   pendingSep = "";
  }
  segHeredocs = [];
 };
 const consumeHeredocBodies = (nlIdx: number): number => {
  const items = pending;
  pending = [];
  let pos = nlIdx + 1;
  for (const h of items) {
   const { bodyEnd, next } = heredocBodyExtent(cmd, pos, h);
   h.body = cmd.slice(pos, bodyEnd);
   if (!h.quoted) {
    const scanned = scanBodySubstitutions(h.body, depth);
    h.subshells = scanned.subs;
    if (scanned.malformed) malformed = true;
   }
   pos = next;
  }
  nodes.push({ kind: "heredoc", sepBefore: "\n", items });
  return pos - 1;
 };

 for (let i = 0; i < cmd.length; i++) {
  const c = cmd[i]!;
  if (quote) {
   if (quote === '"' && c === "\\") {
    if (i + 1 < cmd.length) {
     const next = cmd[i + 1]!;
     if (next === "\r" && cmd[i + 2] === "\n") { i += 2; continue; }
     if (next === "\n") { i += 1; continue; }
     if (next === '"' || next === "\\" || next === "$" || next === "`") {
      tok += next;
      i++;
      continue;
     }
    }
    tok += c;
    continue;
   }
   if (quote === '"' && c === "$" && cmd[i + 1] === "(" && depth < MAX_SUBSHELL_DEPTH) {
    const end = findClosingSubshell(cmd, i + 2);
    if (end >= 0) {
     const inner = tokenizeTree(cmd.slice(i + 2, end), depth + 1);
     if (inner.malformed) malformed = true;
     subshells.push({ start: i, end: end + 1, open: "$(", close: ")", tree: inner, tokenIdx: rawTokens.length });
     tok += cmd.slice(i, end + 1);
     i = end;
     continue;
    }
   }
   if (quote === '"' && c === "`" && depth < MAX_SUBSHELL_DEPTH) {
    const end = findClosingBacktick(cmd, i + 1);
    if (end >= 0) {
     const inner = tokenizeTree(cmd.slice(i + 1, end), depth + 1);
     if (inner.malformed) malformed = true;
     subshells.push({ start: i, end: end + 1, open: "`", close: "`", tree: inner, tokenIdx: rawTokens.length });
     tok += cmd.slice(i, end + 1);
     i = end;
     continue;
    }
   }
   if (c === quote) quote = "";
   else tok += c;
   continue;
  }

  if (!started && /^(?:[A-Za-z]:|\.\.?)\\/.test(cmd.slice(i))) winPath = true;
  if (c === "\\") {
   hadEscape = true;
   if (winPath && i + 1 < cmd.length && !/[\s;&|<>()]/.test(cmd[i + 1]!)) {
    tok += c;
    started = true;
    continue;
   }
   if (i + 1 < cmd.length) {
    const next = cmd[i + 1]!;
    if (next === "\r" && cmd[i + 2] === "\n") { i += 2; continue; }
    if (next === "\n") { i += 1; continue; }
    tok += next;
    started = true;
    i++;
    continue;
   }
   tok += c;
   started = true;
   continue;
  }
  if (c === "'" || c === '"') {
   quote = c;
   started = true;
   tokQuoted = true;
   continue;
  }
  if (c === "#" && !started) {
   const commentStart = i;
   while (i < cmd.length && cmd[i] !== "\n") i++;
   flushRawSegment(commentStart);
   if (pending.length > 0 && cmd[i] === "\n") i = consumeHeredocBodies(i);
   if (i < cmd.length && cmd[i] === "\n" && nodes.length > 0 && pendingSep === "") {
    pendingSep = "\n";
   }
   segStart = i + 1;
   continue;
  }
  if (c === "$" && cmd[i + 1] === "(" && depth < MAX_SUBSHELL_DEPTH) {
   const end = findClosingSubshell(cmd, i + 2);
   if (end >= 0) {
    const inner = tokenizeTree(cmd.slice(i + 2, end), depth + 1);
    if (inner.malformed) malformed = true;
    subshells.push({ start: i, end: end + 1, open: "$(", close: ")", tree: inner, tokenIdx: rawTokens.length });
    tok += cmd.slice(i, end + 1);
    started = true;
    i = end;
    continue;
   }
  }
  if (c === "`" && depth < MAX_SUBSHELL_DEPTH) {
   const end = findClosingBacktick(cmd, i + 1);
   if (end >= 0) {
    const inner = tokenizeTree(cmd.slice(i + 1, end), depth + 1);
    if (inner.malformed) malformed = true;
    subshells.push({ start: i, end: end + 1, open: "`", close: "`", tree: inner, tokenIdx: rawTokens.length });
    tok += cmd.slice(i, end + 1);
    started = true;
    i = end;
    continue;
   }
  }
  if (c === ">" || c === "<") {
   if (started && !tokQuoted && !hadEscape && /^\d+$/.test(tok)) {
    tok = "";
    started = false;
    tokQuoted = false;
    envAssign = false;
    hadEscape = false;
    winPath = false;
   } else {
    flushToken();
   }
   if (c === "<" && cmd[i + 1] === "<" && cmd[i + 2] !== "<") {
    const op = readHeredocOperator(cmd, i);
    if (op) {
     const h: HeredocBody = { delim: op.delim, quoted: op.quoted, strip: op.strip, body: "", subshells: [] };
     pending.push(h);
     segHeredocs.push(h);
     i = op.end - 1;
     continue;
    }
   }
   let j = i + 1;
   while (j < cmd.length && (cmd[j] === ">" || cmd[j] === "<")) j++;
   i = skipRedirectTarget(cmd, j) - 1;
   continue;
  }
  if (c === "&" && cmd[i + 1] === ">") {
   flushToken();
   let j = i + 2;
   if (cmd[j] === ">") j++;
   i = skipRedirectTarget(cmd, j) - 1;
   continue;
  }
  if (c === "(" && depth < MAX_SUBSHELL_DEPTH) {
   const end = findClosingSubshell(cmd, i + 1);
   if (end >= 0) {
    flushRawSegment(i);
    const inner = tokenizeTree(cmd.slice(i + 1, end), depth + 1);
    if (inner.malformed) malformed = true;
    nodes.push({ kind: "group", sepBefore: pendingSep, open: "(", close: ")", inner });
    pendingSep = "";
    i = end;
    segStart = end + 1;
    continue;
   }
  }
  if (c === "\n" || c === "\r" || c === ";" || c === "&" || c === "|" || c === "(" || c === ")") {
   const sepStart = i;
   let sep = "";
   if (c === "\r") {
    if (cmd[i + 1] === "\n") i++;
    sep = "\n";
   } else if (c === "\n") {
    sep = "\n";
   } else if (c === "&" && cmd[i + 1] === "&") {
    i++;
    sep = "&&";
   } else if (c === "|" && cmd[i + 1] === "|") {
    i++;
    sep = "||";
   } else if (c === "|" && cmd[i + 1] === "&") {
    i++;
    sep = "|&";
   } else if (c === ";" || c === "&" || c === "|") {
    sep = c;
   }
   flushRawSegment(sepStart);
   if (pending.length > 0 && cmd[i] === "\n") i = consumeHeredocBodies(i);
   if (nodes.length > 0 && sep !== "" && (pendingSep === "" || sep !== "\n")) {
    pendingSep = sep;
   }
   segStart = i + 1;
   continue;
  }
  if (c === " " || c === "\t") {
   flushToken();
   continue;
  }
  if (c === "=" && !tokQuoted && !hadEscape && !envAssign && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tok)) {
   envAssign = true;
  }
  tok += c;
  started = true;
 }
 if (quote) {
  malformed = true;
  const trailingMalformed = cmd.slice(segStart).trim();
  const trailingSep = nodes.length > 0 ? pendingSep : "";
  return {
   nodes,
   trailingSep,
   ...(trailingMalformed ? { trailingMalformed } : {}),
   malformed,
  };
 }
 flushRawSegment(cmd.length);
 return { nodes, trailingSep: "", malformed };
}

function baseProg(raw: string): string {
 const slash = Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\"));
 return (slash >= 0 ? raw.slice(slash + 1) : raw).toLowerCase();
}

function stripProgExt(prog: string): string {
 return prog.replace(/\.(?:exe|cmd|bat)$/, "");
}

function escapeDouble(s: string): string {
 return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatToken(t: ShellToken): string {
 if (t.envAssign) {
  const eq = t.text.indexOf("=");
  const name = t.text.slice(0, eq + 1);
  const val = t.text.slice(eq + 1);
  if (t.quoted || /[\s"'\\$`;&|<>()]/.test(val)) return `${name}"${escapeDouble(val)}"`;
  return t.text;
 }
 if (t.quoted || /[\s"'\\$`;&|<>()]/.test(t.text) || t.text === "") {
  return `"${escapeDouble(t.text)}"`;
 }
 return t.text;
}

function formatTokens(tokens: readonly ShellToken[]): string {
 return tokens.map(formatToken).join(" ");
}

function stripSubshellBodies(rawText: string, subshells: readonly SubshellSpan[]): string {
 if (subshells.length === 0) return rawText;
 let out = "";
 let pos = 0;
 for (const sub of subshells) {
  out += rawText.slice(pos, sub.start) + sub.open + sub.close;
  pos = sub.end;
 }
 out += rawText.slice(pos);
 return out;
}

const SHELL_KEYWORDS: ReadonlySet<string> = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{"]);

interface CompiledSubshell {
 readonly start: number;
 readonly end: number;
 readonly open: "$(" | "`";
 readonly close: ")" | "`";
 readonly tree: CompiledTree;
}

interface CompiledHeredoc {
 readonly ref: HeredocBody;
 readonly subshells: readonly CompiledSubshell[];
}

interface CompiledHeredocNode {
 readonly kind: "heredoc";
 readonly sepBefore: string;
 readonly items: readonly CompiledHeredoc[];
}

type CompiledSegmentNode =
 | {
   readonly kind: "leaf";
   readonly sepBefore: string;
   readonly segIdx: number;
   readonly rawText: string;
   readonly subshells: readonly CompiledSubshell[];
   readonly heredocs: readonly HeredocBody[];
  }
 | {
   readonly kind: "wrapper";
   readonly sepBefore: string;
   readonly outerSegIdx: number;
   readonly prefixText: string;
   readonly suffixText: string;
   readonly rawText: string;
   readonly inner: CompiledTree;
   readonly outerSubshells: readonly CompiledSubshell[];
   readonly heredocs: readonly HeredocBody[];
  }
 | {
   readonly kind: "group";
   readonly sepBefore: string;
   readonly open: "(";
   readonly close: ")";
   readonly inner: CompiledTree;
  };

type CompiledNode = CompiledSegmentNode | CompiledHeredocNode;

interface CompiledTree {
 readonly nodes: readonly CompiledNode[];
 readonly trailingSep: string;
 readonly trailingMalformed?: string;
}

function parseShellTreeInternal(
 tree: ShellTree,
 depth: number,
 segments: ShellToken[][],
 segmentTexts: string[],
 prependToFirst?: ShellToken,
): { compiled: CompiledTree; malformed: boolean } {
 let malformed = tree.malformed;
 const compiledNodes: CompiledNode[] = [];

 const compileSubshells = (subs: readonly SubshellSpan[]): CompiledSubshell[] =>
  subs.map((sub) => {
   const subRes = parseShellTreeInternal(sub.tree, depth + 1, segments, segmentTexts);
   if (subRes.malformed) malformed = true;
   return { start: sub.start, end: sub.end, open: sub.open, close: sub.close, tree: subRes.compiled };
  });

 const compileRaw = (rawNode: RawSegmentNode, firstPrepend?: ShellToken): CompiledNode => {
  const seg = firstPrepend ? [firstPrepend, ...rawNode.tokens] : rawNode.tokens;
  const shift = firstPrepend ? 1 : 0;
  let idx = 0;

  for (;;) {
   while (idx < seg.length && seg[idx]!.envAssign) idx++;
   if (idx >= seg.length) {
    const subs = compileSubshells(rawNode.subshells);
    return { kind: "leaf", sepBefore: rawNode.sepBefore, segIdx: -1, rawText: rawNode.rawText, subshells: subs, heredocs: rawNode.heredocs };
   }
   if (!seg[idx]!.quoted && SHELL_KEYWORDS.has(seg[idx]!.text)) {
    idx++;
    continue;
   }
   const head = stripProgExt(baseProg(seg[idx]!.text));
   if (head === "nohup" || head === "time" || head === "builtin") {
    idx++;
    continue;
   }
   if (head === "rtk") {
    idx++;
    if (idx < seg.length && seg[idx]!.text.toLowerCase() === "bypass") idx++;
    continue;
   }
   if (head === "command") {
    const next = seg[idx + 1]?.text;
    if (next === "-v" || next === "-V") break;
    idx++;
    while (idx < seg.length && seg[idx]!.text.startsWith("-") && seg[idx]!.text !== "--") idx++;
    if (seg[idx]?.text === "--") idx++;
    continue;
   }
   if (head === "env") {
    idx++;
    let unwrappedSplit = false;
    while (idx < seg.length) {
     const t = seg[idx]!.text;
     if (t === "--") { idx++; break; }
     let splitScript: string | undefined;
     let splitNextIdx = idx + 1;
     let splitScriptTokIdx = -1;
     let isSplitOption = false;
     let handledOption = false;

     if (t === "--split-string" || t.startsWith("--split-string=")) {
      isSplitOption = true;
      handledOption = true;
      if (t === "--split-string") {
       if (idx + 1 < seg.length) {
        splitScript = seg[idx + 1]!.text;
        splitNextIdx = idx + 2;
        splitScriptTokIdx = idx + 1;
       }
      } else {
       splitScript = t.slice("--split-string=".length);
       splitNextIdx = idx + 1;
       splitScriptTokIdx = idx;
      }
     } else if (t === "--unset" || t === "--chdir") {
      idx += 2;
      continue;
     } else if (t.startsWith("--")) {
      idx++;
      continue;
     } else if (t.startsWith("-") && t.length > 1) {
      handledOption = true;
      const chars = t.slice(1);
      let consumed = false;
      for (let cIdx = 0; cIdx < chars.length; cIdx++) {
       const ch = chars[cIdx]!;
       if (ch === "u" || ch === "C") {
        idx += cIdx + 1 < chars.length ? 1 : 2;
        consumed = true;
        break;
       }
       if (ch === "S") {
        isSplitOption = true;
        if (cIdx + 1 < chars.length) {
         splitScript = chars.slice(cIdx + 1);
         splitNextIdx = idx + 1;
         splitScriptTokIdx = idx;
        } else if (idx + 1 < seg.length) {
         splitScript = seg[idx + 1]!.text;
         splitNextIdx = idx + 2;
         splitScriptTokIdx = idx + 1;
        } else {
         splitNextIdx = idx + 1;
        }
        consumed = true;
        break;
       }
      }
      if (!isSplitOption) {
       if (!consumed) idx++;
       continue;
      }
     }

     if (isSplitOption) {
      if (splitScript !== undefined && depth < MAX_SUBSHELL_DEPTH) {
       const innerTree = tokenizeTree(splitScript, depth + 1);
       if (innerTree.malformed) malformed = true;
       const probeSegs: ShellToken[][] = [];
       const probeTexts: string[] = [];
       const probeRes = parseShellTreeInternal(innerTree, depth + 1, probeSegs, probeTexts, { text: "env", quoted: false });
       if (probeRes.malformed) malformed = true;
       if (probeSegs.length === 0) {
        idx = splitNextIdx;
        continue;
       }
       if (probeSegs.length === 1) {
        const trailing = splitNextIdx < seg.length ? seg.slice(splitNextIdx) : [];
        const singleCombined = [...probeSegs[0]!, ...trailing];
        const envCombined: RawSegmentNode = {
         kind: "raw",
         sepBefore: rawNode.sepBefore,
         tokens: singleCombined,
         rawText: rawNode.rawText,
         subshells: rawNode.subshells,
         heredocs: rawNode.heredocs,
        };
        return compileRaw(envCombined);
       }
       const innerSegStart = segments.length;
       const innerRes = parseShellTreeInternal(innerTree, depth + 1, segments, segmentTexts, { text: "env", quoted: false });
       if (innerRes.malformed) malformed = true;
       const rawIdx = idx - shift;
       const envPrefixToks = splitNextIdx === idx + 2
        ? seg.slice(shift, idx + 1)
        : [...seg.slice(shift, Math.max(shift, idx)), { text: "-S", quoted: false }];
       const prefixText = formatTokens(envPrefixToks);
       const suffixText = splitNextIdx < seg.length ? " " + formatTokens(seg.slice(splitNextIdx)) : "";
       const outerSubs = compileSubshells(
        rawNode.subshells.filter((s) => s.tokenIdx !== splitScriptTokIdx - shift),
       );
       if (segments.length > innerSegStart) {
        unwrappedSplit = true;
        return {
         kind: "wrapper",
         sepBefore: rawNode.sepBefore,
         outerSegIdx: -1,
         prefixText,
         suffixText,
         rawText: rawNode.rawText,
         inner: innerRes.compiled,
         outerSubshells: outerSubs,
         heredocs: rawNode.heredocs,
        };
       }
       void rawIdx;
       idx = splitNextIdx;
       continue;
      }
      idx = splitNextIdx;
      continue;
     }

     if (!handledOption && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { idx++; continue; }
     break;
    }
    if (unwrappedSplit) break;
    continue;
   }
   if (head === "sudo") {
    idx++;
    while (idx < seg.length) {
     const t = seg[idx]!.text;
     if (t === "--") { idx++; break; }
     if (SUDO_VALUED.has(t)) { idx += 2; continue; }
     if (t.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { idx++; continue; }
     break;
    }
    continue;
   }
   if (SHELL_BINS.has(head) && depth < MAX_SUBSHELL_DEPTH) {
    let j = idx + 1;
    let hasC = false;
    while (j < seg.length) {
     const t = seg[j]!.text;
     if (t === "--") { j++; break; }
     if (t === "-o" || t === "+o" || t === "-O" || t === "+O" || t === "--rcfile" || t === "--init-file") {
      j += 2;
      continue;
     }
     if (/^-[A-Za-z]*c[A-Za-z]*$/.test(t)) {
      hasC = true;
      j++;
      if (seg[j]?.text === "--") j++;
      break;
     }
     if (t.startsWith("-") || t.startsWith("+")) { j++; continue; }
     break;
    }
    if (hasC && j < seg.length) {
     const rest = seg.slice(idx);
     const outerSegIdx = segments.length;
     segments.push([...rest]);
     const outerTextIdx = segmentTexts.length;
     const outerSubsRaw = rawNode.subshells.filter((s) => s.tokenIdx !== j - shift);
     const fallbackLeafText = stripSubshellBodies(rawNode.rawText, outerSubsRaw);
     segmentTexts.push(fallbackLeafText);

     const innerTree = tokenizeTree(seg[j]!.text, depth + 1);
     if (innerTree.malformed) malformed = true;
     const innerSegStart = segments.length;
     const innerRes = parseShellTreeInternal(innerTree, depth + 1, segments, segmentTexts);
     if (innerRes.malformed) malformed = true;

     const prefixToks = seg.slice(shift, j);
     const suffixToks = seg.slice(j + 1);
     const prefixText = formatTokens(prefixToks);
     const suffixText = suffixToks.length > 0 ? " " + formatTokens(suffixToks) : "";
     if (segments.length > innerSegStart) {
      segmentTexts[outerTextIdx] = prefixText + suffixText;
     }
     const outerSubshells = compileSubshells(outerSubsRaw);
     return {
      kind: "wrapper",
      sepBefore: rawNode.sepBefore,
      outerSegIdx,
      prefixText,
      suffixText,
      rawText: rawNode.rawText,
      inner: innerRes.compiled,
      outerSubshells,
      heredocs: rawNode.heredocs,
     };
    }
   }
   break;
  }

  const rest = seg.slice(idx);
  const segIdx = rest.length > 0 ? segments.length : -1;
  if (rest.length > 0) {
   segments.push([...rest]);
   segmentTexts.push(stripSubshellBodies(rawNode.rawText, rawNode.subshells));
  }
  const subs = compileSubshells(rawNode.subshells);
  return { kind: "leaf", sepBefore: rawNode.sepBefore, segIdx, rawText: rawNode.rawText, subshells: subs, heredocs: rawNode.heredocs };
 };

 for (let k = 0; k < tree.nodes.length; k++) {
  const node = tree.nodes[k]!;
  if (node.kind === "group") {
   const innerRes = parseShellTreeInternal(node.inner, depth + 1, segments, segmentTexts, k === 0 ? prependToFirst : undefined);
   if (innerRes.malformed) malformed = true;
   compiledNodes.push({ kind: "group", sepBefore: node.sepBefore, open: node.open, close: node.close, inner: innerRes.compiled });
  } else if (node.kind === "heredoc") {
   compiledNodes.push({
    kind: "heredoc",
    sepBefore: node.sepBefore,
    items: node.items.map((ref) => ({ ref, subshells: compileSubshells(ref.subshells) })),
   });
  } else {
   compiledNodes.push(compileRaw(node, k === 0 ? prependToFirst : undefined));
  }
 }

 return {
  compiled: {
   nodes: compiledNodes,
   trailingSep: tree.trailingSep,
   ...(tree.trailingMalformed !== undefined ? { trailingMalformed: tree.trailingMalformed } : {}),
  },
  malformed,
 };
}

interface NodeResidual {
 readonly text: string;
 readonly hadSegments: boolean;
 /** Heredoc operators still present in `text`; their bodies must follow the line. */
 readonly heredocs: readonly HeredocBody[];
}

/** Rebuilds `text` with each subshell span replaced by its residual; `surviving` lists the non-empty ones. */
function rebuildSubshells(
 text: string,
 subs: readonly CompiledSubshell[],
 exempted: readonly boolean[],
): { text: string; surviving: string[]; hadSegments: boolean } {
 let out = "";
 let pos = 0;
 let hadSegments = false;
 const surviving: string[] = [];
 for (const sub of subs) {
  const res = evalTreeResidual(sub.tree, exempted);
  if (res.hadSegments) hadSegments = true;
  const wrapped = sub.open + res.text + (res.endedWithHeredoc && res.text !== "" ? "\n" : "") + sub.close;
  out += text.slice(pos, sub.start) + wrapped;
  if (res.text !== "") surviving.push(wrapped);
  pos = sub.end;
 }
 return { text: out + text.slice(pos), surviving, hadSegments };
}

function evalNodeResidual(node: CompiledSegmentNode, exempted: readonly boolean[]): NodeResidual {
 if (node.kind === "group") {
  const inner = evalTreeResidual(node.inner, exempted);
  if (inner.text === "") return { text: "", hadSegments: inner.hadSegments, heredocs: [] };
  const closer = inner.endedWithHeredoc ? "\n" + node.close : node.close;
  return { text: `${node.open}${inner.text}${closer}`, hadSegments: inner.hadSegments, heredocs: [] };
 }
 if (node.kind === "wrapper") {
  const inner = evalTreeResidual(node.inner, exempted);
  const outerEx = node.outerSegIdx >= 0 && Boolean(exempted[node.outerSegIdx]);
  const outerSubs = rebuildSubshells("", node.outerSubshells, exempted);
  const selfHad = node.outerSegIdx >= 0 || inner.hadSegments || outerSubs.hadSegments;
  if (inner.hadSegments) {
   if (inner.text === "") return { text: outerSubs.surviving.join(" "), hadSegments: selfHad, heredocs: [] };
   if (outerEx) return { text: inner.text, hadSegments: selfHad, heredocs: [] };
   return { text: `${node.prefixText} "${escapeDouble(inner.text)}"${node.suffixText}`, hadSegments: selfHad, heredocs: [] };
  }
  if (outerEx) return { text: "", hadSegments: selfHad, heredocs: [] };
  return { text: node.rawText, hadSegments: selfHad, heredocs: node.heredocs };
 }
 // leaf
 const subs = rebuildSubshells(node.rawText, node.subshells, exempted);
 if (node.segIdx >= 0 && exempted[node.segIdx]) {
  return { text: subs.surviving.join(" "), hadSegments: true, heredocs: [] };
 }
 return { text: subs.text, hadSegments: node.segIdx >= 0 || subs.hadSegments, heredocs: node.heredocs };
}

/**
 * Bodies follow the line holding their operator. A body is dropped with an exempted/rebuilt owner,
 * but its surviving command substitutions stay (as bare `$(...)`).
 */
function evalHeredocResidual(
 node: CompiledHeredocNode,
 exempted: readonly boolean[],
 survivors: ReadonlySet<HeredocBody>,
): { text: string; hadSegments: boolean } {
 const parts: string[] = [];
 let hadSegments = false;
 for (const item of node.items) {
  const res = rebuildSubshells(item.ref.body, item.subshells, exempted);
  if (res.hadSegments) hadSegments = true;
  if (!survivors.has(item.ref)) parts.push(...res.surviving);
  else if (res.text !== "") parts.push(res.text);
 }
 return { text: parts.join("\n"), hadSegments };
}

function evalTreeResidual(
 tree: CompiledTree,
 exempted: readonly boolean[],
): { text: string; hadSegments: boolean; tailCollapsed: boolean; endedWithHeredoc: boolean } {
 let out = "";
 let first = true;
 let hadSegments = false;
 let tailCollapsed = false;
 let afterBody = false;
 const survivors = new Set<HeredocBody>();

 for (const node of tree.nodes) {
  if (node.kind === "heredoc") {
   const res = evalHeredocResidual(node, exempted, survivors);
   if (res.hadSegments) hadSegments = true;
   if (res.text === "") continue;
   out = first ? res.text : out + "\n" + res.text;
   first = false;
   afterBody = true;
   continue;
  }
  const res = evalNodeResidual(node, exempted);
  if (res.hadSegments) hadSegments = true;
  tailCollapsed = res.hadSegments && res.text === "";
  if (res.text === "") continue;
  for (const h of res.heredocs) survivors.add(h);
  if (first) {
   out = res.text;
   first = false;
  } else {
   const sep = afterBody ? "\n" : node.sepBefore;
   if (sep === "\n") out += "\n" + res.text;
   else if (sep === "") out += " " + res.text;
   else out += " " + sep + " " + res.text;
  }
  afterBody = false;
 }

 if (tree.trailingMalformed) {
  if (first) {
   out = tree.trailingMalformed;
  } else {
   const sep = afterBody ? "\n" : tree.trailingSep;
   if (sep === "\n") out += "\n" + tree.trailingMalformed;
   else if (sep === "") out += " " + tree.trailingMalformed;
   else out += " " + sep + " " + tree.trailingMalformed;
  }
  tailCollapsed = false;
  afterBody = false;
 }

 return { text: out, hadSegments, tailCollapsed, endedWithHeredoc: afterBody };
}

export function parseShellSegments(command: string): ParsedShell {
 const bounded = command.length > INPUT_CAP ? command.slice(0, INPUT_CAP) : command;
 const tree = tokenizeTree(bounded, 0);
 const segments: ShellToken[][] = [];
 const segmentTexts: string[] = [];
 const { compiled, malformed } = parseShellTreeInternal(tree, 0, segments, segmentTexts);
 const wrapperSegIndices = new Set<number>();
 const collectWrappers = (compiledTree: CompiledTree): void => {
  for (const node of compiledTree.nodes) {
   if (node.kind === "wrapper") {
    if (node.outerSegIdx >= 0) wrapperSegIndices.add(node.outerSegIdx);
    collectWrappers(node.inner);
    for (const s of node.outerSubshells) collectWrappers(s.tree);
   } else if (node.kind === "group") {
    collectWrappers(node.inner);
   } else if (node.kind === "heredoc") {
    for (const item of node.items) for (const s of item.subshells) collectWrappers(s.tree);
   } else {
    for (const s of node.subshells) collectWrappers(s.tree);
   }
  }
 };
 collectWrappers(compiled);
 return {
  segments,
  segmentTexts,
  malformed,
  wrapperSegIndices,
  buildResidual: (exempted: readonly boolean[]) => evalTreeResidual(compiled, exempted).text,
  tailExempted: (exempted: readonly boolean[]) => evalTreeResidual(compiled, exempted).tailCollapsed,
 };
}

function progMatches(rawProg: string, alts: readonly string[]): boolean {
 const base = baseProg(rawProg);
 const stripped = stripProgExt(base);
 return alts.some((alt) => {
  const lower = alt.toLowerCase();
  return /\.(?:exe|cmd|bat)$/.test(lower) ? base === lower : stripped === lower;
 });
}

function flagAltMatches(alt: string, flags: readonly string[]): boolean {
 if (alt.startsWith("--")) {
  const lower = alt.toLowerCase();
  return flags.some((f) => {
   const fl = f.toLowerCase();
   return fl === lower || fl.startsWith(lower + "=");
  });
 }
 const letters = alt.slice(1);
 if (letters.length === 1) {
  return flags.some((f) => f === alt || (/^-[A-Za-z]+$/.test(f) && f.slice(1).includes(letters)));
 }
 return [...letters].every((ch) =>
  flags.some((f) => f === `-${ch}` || (/^-[A-Za-z]+$/.test(f) && f.slice(1).includes(ch))),
 );
}

export function segmentMatchesCmd(seg: readonly ShellToken[], matcher: CmdMatcher): boolean {
 if (seg.length === 0 || matcher.tokens.length === 0) return false;
 if (!progMatches(seg[0]!.text, matcher.tokens[0]!)) return false;

 let idx = 1;
 const prog = stripProgExt(baseProg(seg[0]!.text));
 const nextPatStartsWithFlag = matcher.tokens[1]?.some((a) => a.startsWith("-")) ?? false;
 if (prog === "git" && !nextPatStartsWithFlag) {
  while (idx < seg.length) {
   const t = seg[idx]!;
   if (!t.text.startsWith("-") || t.text === "--") break;
   if (GIT_VALUED_GLOBAL.has(t.text)) { idx += 2; continue; }
   if (GIT_BOOL_GLOBAL.has(t.text) || /^(?:-[Cc].+|--(?:git-dir|work-tree|namespace|config-env|super-prefix|exec-path|attr-source)=.*)$/.test(t.text)) {
    idx += 1;
    continue;
   }
   break;
  }
 }

 const flags: string[] = [];
 const positionals: string[] = [];
 let afterDash = false;
 for (; idx < seg.length; idx++) {
  const t = seg[idx]!;
  if (!afterDash && t.text === "--") {
   afterDash = true;
   positionals.push("--");
   continue;
  }
  if (!afterDash && t.text.startsWith("-") && t.text.length > 1) flags.push(t.text);
  else positionals.push(t.text.toLowerCase());
 }

 let posIdx = 0;
 let patAfterDash = false;
 for (let p = 1; p < matcher.tokens.length; p++) {
  const alts = matcher.tokens[p]!;
  if (!patAfterDash && alts.length === 1 && alts[0] === "--") {
   patAfterDash = true;
   if (posIdx >= positionals.length || positionals[posIdx++] !== "--") return false;
   continue;
  }
  if (!patAfterDash && alts.some((a) => a.startsWith("-") && a !== "--")) {
   if (!alts.some((a) => flagAltMatches(a, flags))) return false;
  } else {
   if (posIdx >= positionals.length) return false;
   const got = positionals[posIdx++]!;
   if (!alts.some((a) => a.toLowerCase() === got)) return false;
  }
 }
 return true;
}

export function matchCmd(matcher: CmdMatcher, command: string | undefined): boolean {
 if (command === undefined) return false;
 const { segments } = parseShellSegments(command);
 return segments.some((seg) => segmentMatchesCmd(seg, matcher));
}
