// Command semantics: cleaning, read-only/inspection screening, relatedness and test-runner narrowing (move-only split of learn.ts; behavior unchanged).
import { parseMatcher } from "../../core/parse";
import { stripOutputFlags, withoutTrailingFilter } from "../narrowing";
import { compileSafeRegex } from "./nfa.ts";

// Session-bound commands are lane plumbing: generic session-handle flags and
// terminal/task/thread/dispatch handles exist only inside one session. Host-specific
// verbs belong in `config.sessionBoundPatterns` (SPEC §10 / §10.1).
export const SESSION_BOUND =
 /(?:--from|--thread|--task-id|--dispatch-id|--terminal)\b|\b(?:term_|thr_|task_|ctx_|run_)[0-9a-f-]{4,}/i;

export interface SessionBoundMatcher {
 readonly source: string;
 test(input: string): boolean;
}

const DEFAULT_SESSION_BOUND: readonly SessionBoundMatcher[] = [SESSION_BOUND];

/** Validate and compile one `sessionBoundPatterns` entry into a linear-time Thompson NFA matcher, returning undefined if invalid, unsupported, or ambiguous. */
export function compileSessionBoundPattern(raw: unknown): SessionBoundMatcher | undefined {
 if (typeof raw !== "string" || !raw.trim() || raw.length > 300 || /^[a-z_]+~/.test(raw)) return undefined;
 if (typeof parseMatcher(`text~${raw}`) === "string") return undefined;
 return compileSafeRegex(raw);
}

/** Compile default generic session-bound matcher plus validated `config.sessionBoundPatterns`. */
export function compileSessionBound(patterns?: readonly string[]): readonly SessionBoundMatcher[] {
 if (!patterns || patterns.length === 0) return DEFAULT_SESSION_BOUND;
 const out: SessionBoundMatcher[] = [SESSION_BOUND];
 for (const raw of patterns) {
  if (out.length >= 65) break;
  const re = compileSessionBoundPattern(raw);
  if (re) out.push(re);
 }
 return out;
}

export function isSessionBound(cmd: string, patterns: readonly SessionBoundMatcher[] = DEFAULT_SESSION_BOUND): boolean {
 return patterns.some((re) => re.test(cmd));
}

/** A leading `cd <dir> &&` / `cd <dir>;` only says where a command ran, never what fixed it. */
const CD_PREFIX = /^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/i;
/** Absolute or home-relative paths pin a fix to one machine or worktree. */
const ABSOLUTE = /(?:^|[\s"'=(])(?:[a-z]:[\\/]|~[\\/]|\/(?:users|home|tmp|var|opt|mnt|private|workspace)\/)/i;
const FIX_MAX = 200;
/** Matcher prefix that tolerates the same `cd` prefixes `cleanCommand` strips. */
export const CD_TOLERANT = `^(?:cd\\s+(?:"[^"]*"|'[^']*'|[^"'\\s]\\S*)\\s*(?:&&|;)\\s*)*`;
/** Plain word: no quotes, paths, or shell syntax — the only tokens a command shape is built from. */
export const WORD = /^[\w.@:+=-]+$/;
export function cleanCommand(raw: string): string {
 let s = raw.trim();
 for (let m = CD_PREFIX.exec(s); m; m = CD_PREFIX.exec(s)) s = s.slice(m[0].length).trimStart();
 return s;
}

export const tokens = (s: string): string[] => s.toLowerCase().split(/\s+/).filter((t) => t.length >= 2);

/** A fix worth replaying elsewhere: one line, short, no machine paths, no session handles. */
export function reusable(cmd: string, sessionBound: readonly SessionBoundMatcher[] = DEFAULT_SESSION_BOUND): boolean {
 return cmd !== "" && cmd.length <= FIX_MAX && !/[\r\n]/.test(cmd) && !ABSOLUTE.test(cmd) && !isSessionBound(cmd, sessionBound) && !cmd.includes("[redacted]");
}

const INSPECT_PROGRAMS = new Set(["grep", "rg", "cat", "head", "tail", "less", "more", "ls", "dir", "wc", "which", "where", "stat", "tree", "echo", "get-content", "get-childitem", "select-string"]);
const GIT_READ = new Set(["diff", "log", "show", "status", "rev-parse", "merge-base", "blame", "ls-files", "grep"]);
const GH_READ_NOUNS = new Set(["pr", "issue", "run", "repo"]);
const GH_READ_VERBS = new Set(["view", "list", "diff", "checks", "status"]);
/** `gh api` flags that make a request a write: method or body, attached (`-XPOST`, `-fbody=x`) or separate. */
const GH_API_WRITE = /^(?:-X|--method|-f|-F|--field|--raw-field|--input)/;
/** `gh api` options whose NEXT token is their value (so that value is never read as a flag). */
const GH_API_VALUED = new Set(["-t", "--template", "-q", "--jq", "-H", "--header", "--hostname", "-p", "--preview", "--cache"]);
/** Redirections that write nothing: fd duplication and the exact null device. */
const NULL_REDIRECT = /^>>?\s*(?:&\d+|\/dev\/null|nul)(?=$|[\s;&|])/i;

function inspection(argv: string[]): boolean {
 const a = argv[0]?.toLowerCase() === "rtk" ? argv.slice(argv[1]?.toLowerCase() === "bypass" ? 2 : 1) : argv;
 const [program = "", sub = "", verb = ""] = a.map((x) => x.toLowerCase());
 if (INSPECT_PROGRAMS.has(program)) return true;
 if (program === "git") {
  // global options precede the subcommand (`git --no-pager diff`, `git -C dir log`)
  let i = 1;
  while (i < a.length && a[i]!.startsWith("-")) i += /^(?:-C|-c|--git-dir|--work-tree|--namespace)$/.test(a[i]!) ? 2 : 1;
  return GIT_READ.has((a[i] ?? "").toLowerCase()) && !a.some((x) => /^--output(?:=|$)/.test(x)); // --output writes a file
 }
 if (program !== "gh") return false;
 if (sub === "api") {
  for (let i = 2; i < a.length; i++) {
   if (GH_API_VALUED.has(a[i]!)) i++; // skip the option's value
   else if (GH_API_WRITE.test(a[i]!)) return false;
  }
  return true;
 }
 return GH_READ_NOUNS.has(sub) && GH_READ_VERBS.has(verb);
}

/**
 * #33: a command is read-only when every `&&` / `||` / `;` / `|` / `&` segment is an inspection
 * (optionally behind `rtk bypass`). A successful look between failure and retry is
 * investigation; naming it as the fix teaches the next session to look, not to act.
 * The scan is quote- and escape-aware (separators inside arguments do not split), and a
 * writing redirection or a command substitution makes the whole command not read-only.
 */
export function readOnly(cmd: string): boolean {
 const segments: string[][] = [[]];
 let tok = "";
 let started = false;
 let quote = "";
 const endToken = (): void => {
  if (started) segments[segments.length - 1]!.push(tok);
  tok = "";
  started = false;
 };
 for (let i = 0; i < cmd.length; i++) {
  const c = cmd[i]!;
  if (quote) {
   if (quote === '"' && (c === "`" || (c === "$" && cmd[i + 1] === "("))) return false; // substitution runs a nested command
   if (quote === '"' && c === "\\" && i + 1 < cmd.length) tok += cmd[++i];
   else if (c === quote) quote = "";
   else tok += c;
   continue;
  }
  if (c === "\\" && i + 1 < cmd.length) {
   tok += cmd[++i];
   started = true;
  } else if (c === '"' || c === "'") {
   quote = c;
   started = true;
  } else if (c === "`" || (c === "$" && cmd[i + 1] === "(")) {
   return false;
  } else if (c === ">") {
   const harmless = NULL_REDIRECT.exec(cmd.slice(i));
   if (!harmless) return false; // writes a file
   endToken();
   i += harmless[0].length - 1;
  } else if (/\s/.test(c)) {
   endToken();
  } else if (c === "&" || c === "|" || c === ";") {
   endToken();
   if (segments[segments.length - 1]!.length > 0) segments.push([]);
   if ((c === "&" || c === "|") && cmd[i + 1] === c) i++;
  } else {
   tok += c;
   started = true;
  }
 }
 endToken();
 return segments.filter((s) => s.length > 0).every(inspection);
}

/** The fix must be about the failing work: the same program behind any launcher/wrapper head, or
 * ≥30% shared non-wrapper tokens. "The next thing that succeeded" is not a fix, and neither is
 * a shared launcher word (uv run, python -m, npx, a bare python/node/npm head): wrappers say
 * how a command ran, never what ran (#41). */
export function related(fix: string, failCmds: Iterable<string>): boolean {
 const fixCore = coreOf(fix);
 const ft = overlapTokens(fix);
 for (const raw of failCmds) {
  const failCore = coreOf(raw);
  if (fixCore !== undefined && failCore !== undefined && sameProgram(fixCore, failCore)) return true;
  // toolchain plumbing under a shared wrapper (uv sync, uv add, python -m pip) maintains the
  // project everything that wrapper launches runs on, so it stays a candidate fix (#36, #41)
  if (plumbingWrapper(fixCore, fix) === rawHeadOf(raw)) return true;
  const ct = overlapTokens(raw);
  let both = 0;
  for (const t of ft) if (ct.has(t)) both++;
  const union = ft.size + ct.size - both;
  if (union > 0 && both / union >= 0.3) return true;
 }
 return false;
}

/** Heads that only wrap the real subject (#41): an interpreter runs exactly the script it
 * names; a package manager's subcommands act on one project graph. Bounded on purpose. */
const PACKAGE_MANAGERS: Record<string, true> = { npm: true, pnpm: true, yarn: true, bun: true };
const BARE_HEADS: Record<string, true> = { python: true, python3: true, node: true, ...PACKAGE_MANAGERS };
/** pm subcommands that are different jobs: `pnpm build` is not a remedy for `pnpm test`
 * failures, and vice versa. Anything else (install, ci, `run <script>` …) keeps the same-pm
 * tie — `npm install dep` stays a fix for failing `npm test` (#41). */
const PM_JOBS: Record<string, true> = { build: true, check: true, dev: true, format: true, lint: true, publish: true, serve: true, start: true, stop: true, test: true, typecheck: true };
/** Maintenance verbs the wrapper performs on its own project (#36); `pip` qualifies as the
 * program `python -m pip` resolves to. */
const PLUMBING: Record<string, true> = { add: true, lock: true, pip: true, remove: true, sync: true };
/** Words that never count toward token overlap: they say how a command ran, not what ran.
 * `run` stays out of this table — it is a job word (`npm run build`), not a wrapper word. */
const WRAPPER_WORDS: Record<string, true> = { uv: true, npx: true, bunx: true, exec: true, dlx: true, "-m": true, ...BARE_HEADS };

/** Comparison unit of a command: the launcher-stripped core, or — for syntax commandCore
 * cannot parse (pipes, compounds, redirects) — the core of its first segment, so
 * `uv run serve | jq` and `git show x > y` still compare as `serve` / `git show x`.
 * undefined when nothing parseable remains: then token overlap alone decides, never a raw
 * first-word match (#41). */
function coreOf(cmd: string): string[] | undefined {
 const whole = commandCore(cmd);
 if (whole.length > 0) return whole;
 const first = commandCore(cleanCommand(cmd).split(/[|;&<>]/)[0]!.trim());
 return first.length > 0 ? first : undefined;
}

/** First word of the cd-stripped command: the wrapper program, if any. */
const rawHeadOf = (cmd: string): string | undefined => {
 const w = cleanCommand(cmd).split(/\s+/)[0];
 return w === undefined || w === "" ? undefined : w.toLowerCase();
};
const isLauncherHead = (w: string): boolean => LAUNCHERS.some((h) => h[0] === w);

/** Program identity: the core's own head, with a pm's subject (the script for `run <x>`) as
 * its job. undefined = an empty core — never proof of relatedness. */
function programOf(core: string[]): { head: string; job: string } | undefined {
 const [rawHead, ...rest] = core;
 if (rawHead === undefined) return undefined;
 const head = rawHead.toLowerCase();
 if (!PACKAGE_MANAGERS[head]) return { head, job: head };
 const words = rest.filter((t) => !t.startsWith("-")).map((t) => t.toLowerCase());
 const first = words[0];
 if (first === undefined) return { head, job: head };
 return { head, job: first === "run" ? (words[1] ?? first) : first };
}

/** Same program: equal heads — except two distinct pm job verbs are different work even under
 * the same pm (#41). */
function sameProgram(a: string[], b: string[]): boolean {
 const pa = programOf(a);
 const pb = programOf(b);
 if (pa === undefined || pb === undefined || pa.head !== pb.head) return false;
 return !(PACKAGE_MANAGERS[pa.head] && PM_JOBS[pa.job] && PM_JOBS[pb.job] && pa.job !== pb.job);
}

/** The wrapper program whose own plumbing a command performs (uv sync, uv add, python -m pip):
 * undefined when the command is not a launcher-wrapped maintenance verb (#36, #41). */
function plumbingWrapper(core: string[] | undefined, cmd: string): string | undefined {
 if (core === undefined || core[0] === undefined) return undefined;
 const head = core[0].toLowerCase();
 const rawHead = rawHeadOf(cmd);
 if (rawHead === undefined) return undefined;
 if (head === rawHead) return isLauncherHead(head) && PLUMBING[core[1]?.toLowerCase() ?? ""] ? head : undefined;
 return PLUMBING[head] && isLauncherHead(rawHead) ? rawHead : undefined;
}

/** ≥2-char tokens of the cd-stripped command with wrapper words removed from BOTH sides:
 * overlap must come from the work, not the wrapper (#41). */
function overlapTokens(cmd: string): Set<string> {
 const out = new Set<string>();
 for (const t of tokens(cleanCommand(cmd))) if (!WRAPPER_WORDS[t]) out.add(t);
 return out;
}
/** `NAME=value` env-assignment prefixes say HOW a command ran, never WHAT it ran. */
export const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Launcher prefixes that wrap a runner without being it; bounded to launchers seen in real tool calls. */
const LAUNCHERS: readonly (readonly string[])[] = [
 ["uv", "run"], ["pnpm", "exec"], ["npm", "exec"], ["yarn", "exec"], ["bunx"], ["npx"],
 ["pnpm", "dlx"], ["bundle", "exec"], ["python", "-m"], ["python3", "-m"],
];
/** Direct test-runner programs the verification rule reasons about (issue #36); bounded on purpose. */
const TEST_PROGRAMS: Record<string, true> = { pytest: true, "py.test": true, jest: true, vitest: true, mocha: true, ava: true, rspec: true, cucumber: true };
/** `<tool> test` and `<pm> test` / `<pm> run test` heads. */
const TOOL_TEST: Record<string, true> = { go: true, cargo: true, deno: true, dart: true, gradle: true, mvn: true };
const PM_TEST: Record<string, true> = { npm: true, pnpm: true, yarn: true, bun: true };
/** Flags whose only effect is SELECTING which tests run; their value is consumed with them. */
const SELECT_FLAGS: Record<string, true> = { "-k": true, "-t": true, "-g": true, "--grep": true, "-run": true, "--filter": true, "--test-name-pattern": true, "--testNamePattern": true };
/** A bare added token that only names where tests live: a node id, a tests dir, or the `--` arg separator. */
const SELECT_PATH = /::|^--$|^(?:__tests__|tests?)(?:[\\/].*)?$/i;
/** A file token that can only be a test file. */
const TEST_FILE = /(?:^|[\\/])(?:test_[\w.-]+\.py|[\w.-]+_test\.py|[\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?)$/i;

/**
 * Normalized core after `cd`/env/launcher prefixes. Only literal words and balanced
 * quotes are understood; no shell evaluation. Unlike readOnly (which permits compound
 * inspections), uncertain syntax must not prove a selection-only invocation.
 */
function commandCore(cmd: string): string[] {
 const text = cleanCommand(cmd);
 const toks: string[] = [];
 let tok = "";
 let quote = "";
 let started = false;
 for (let j = 0; j < text.length; j++) {
  const c = text[j]!;
  if (/[\r\n]/.test(c)) return [];
  if (quote) {
   if (c === quote) quote = "";
   else if (quote === '"' && /[\\`$]/.test(c)) return []; // escapes/expansions are outside this bounded parser
   else tok += c;
  } else if (c === '"' || c === "'") {
   quote = c;
   started = true;
  } else if (/[;&|<>`$]/.test(c) || (c === "\\" && (j + 1 === text.length || /[\s"'\\;&|<>`$]/.test(text[j + 1]!)))) {
   return [];
  } else if (/\s/.test(c)) {
   if (started) toks.push(tok);
   tok = "";
   started = false;
  } else {
   tok += c;
   started = true;
  }
 }
 if (quote) return [];
 if (started) toks.push(tok);
 let i = 0;
 let again = true;
 while (again && i < toks.length) {
  again = false;
  const t = toks[i]!;
  if (t === "env" || ENV_ASSIGN.test(t)) { i++; again = true; continue; }
  for (const head of LAUNCHERS) {
   if (toks.slice(i, i + head.length).join(" ") === head.join(" ")) {
    i += head.length;
    while (i < toks.length && toks[i]!.startsWith("-") && toks[i] !== "--") i++; // launcher flags (uv run --no-sync …)
    again = true;
    break;
   }
  }
 }
 return toks.slice(i);
}

/**
 * Core for the #36/#42 narrowing comparison, applied to BOTH sides: one trailing
 * read-only filter pipe and output-only flags are stripped before the token rules.
 */
function narrowingCore(cmd: string): string[] {
 return stripOutputFlags(commandCore(withoutTrailingFilter(cmd)));
}

function isTestRunnerCore(core: string[]): boolean {
 const [a, b, c] = core;
 if (a === undefined) return false;
 if (TEST_PROGRAMS[a]) return true;
 if (b === "test") return !!TOOL_TEST[a] || !!PM_TEST[a];
 return b === "run" && c === "test" && !!PM_TEST[a];
}

/**
 * Issue #36: `fix` re-runs the SAME failing test runner narrowed to a selection of tests
 * (a node id like tests/x.py::t, a test file, a tests/ dir, or a -k/-t/--grep filter).
 * That rerun verifies a fix between remedy and full retry; it changes nothing the full run
 * depends on, so it is never the remedy. Cores are compared, so env prefixes and launchers
 * (`CI=1 uv run pytest …`, `python -m pytest …`) cannot disguise the runner — and the rule
 * fires only when EVERY added token selects tests: a genuinely different invocation
 * (`pytest -p no:randomly`, `pytest --snapshot-update`) keeps its remedy status.
 * Output-only riders (-q, --tb=…, one `| tail`-style filter) are normalised away first (#42).
 */
export function narrowedRerun(fix: string, failCmds: Iterable<string>): boolean {
 const fcore = narrowingCore(fix);
 if (!isTestRunnerCore(fcore)) return false;
 for (const raw of failCmds) {
  const core = narrowingCore(raw);
  if (core.length === 0 || core.length >= fcore.length || !isTestRunnerCore(core)) continue;
  if (fcore.slice(0, core.length).join(" ") !== core.join(" ")) continue;
  let i = core.length;
  let ok = true;
  while (ok && i < fcore.length) {
   const t = fcore[i]!;
   const eq = t.indexOf("=");
   const flag = eq < 0 ? t : t.slice(0, eq);
   if (SELECT_FLAGS[flag]) {
    const val = (eq < 0 ? fcore[i + 1] ?? "" : t.slice(eq + 1)).trim();
    // An empty/option-looking value proves nothing; numeric -t is a timeout, not a name.
    if (!val || val.startsWith("-") || (flag === "-t" && /^\d+(?:\.\d+)?$/.test(val))) ok = false;
    else i += eq < 0 ? 2 : 1;
    continue;
   }
   if (!SELECT_PATH.test(t) && !TEST_FILE.test(t)) ok = false;
   else i++;
  }
  if (ok) return true;
 }
 return false;
}
