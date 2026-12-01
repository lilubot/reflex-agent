import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { normalizeRoot } from "../core/project";
import type { LogRow } from "../types";
import { argKeys, capRow, scrubbedRow } from "./log";
import { createWorkTracker } from "./work";
import { claudeCodeSessionRows } from "./harvest-cc";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v !== null && typeof v === "object" ? (v as Obj) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
/** text blocks joined with "\n" — the adapter's `tool_result` text rule */
const texts = (content: unknown): string =>
 Array.isArray(content) ? content.map((c) => (obj(c)?.type === "text" ? (str(obj(c)?.text) ?? "") : "")).filter(Boolean).join("\n") : "";

/**
 * One OMP session file (JSONL) → the semantic rows the Reflex adapter would have logged for it:
 * user prompts, assistant `toolCall` blocks (command/path extracted exactly as the adapter's
 * `tool_call` handler does) and `toolResult` messages, keyed by the session header's id and cwd.
 * File order is chronological, so abandoned branches stay in place — their calls really ran.
 * `cap` applies the live writer's 300-char field cap so signatures match what the miner sees live;
 * secret scrubbing always applies (§9), cap or not.
 * Each turn's FINAL assistant message, when it is prose (no tool call; any later assistant message replaces it),
 * becomes one `stop` row placed before the next prompt or the end of the session, so history carries the same
 * stop evidence a live log does (the G4 definition of a turn's final message). Stop rows always take the live tail cap
 * and `sourceTruncated` flag (§9), whatever `cap` says: the flag is part of the row's meaning.
 * Malformed lines and entries before the session header are skipped.
 * `workPattern` (§9 work correlation) binds each session from its raw prompt text, before scrubbing and the cap,
 * and stamps rows in this same order, so backfilled rows carry what a live writer would have logged.
 */
export function ompSessionRows(lines: Iterable<string>, cap = true, workPattern = ""): { session?: string; cwd?: string; rows: LogRow[] } {
 let session: string | undefined;
 let cwd: string | undefined;
 const rows: LogRow[] = [];
 const work = createWorkTracker(workPattern); // the binding clears whenever the session header changes
 const push = (row: LogRow) => rows.push(scrubbedRow(work.stamp(session ?? "", row), cap));
 let final: { text: string; ts: number } | undefined; // the open turn's last assistant message, while it is still a prose message
 const flush = () => {
  if (final && session !== undefined && cwd !== undefined) rows.push(capRow(work.stamp(session, { ts: final.ts, kind: "stop", text: final.text, sourceTruncated: false, session, root: cwd })));
  final = undefined;
 };
 for (const line of lines) {
  let e: Obj | undefined;
  try {
   e = obj(JSON.parse(line));
  } catch {
   continue;
  }
  if (e?.type === "session") {
   flush();
   session = str(e.id);
   cwd = str(e.cwd);
   continue;
  }
  const m = obj(e?.message);
  if (e?.type !== "message" || !m || session === undefined || cwd === undefined) continue;
  const ts = Date.parse(String(e.timestamp)) || 0;
  const base = { session, root: cwd };
  if (m.role === "user") {
   // a stored user `content` can be a plain string (steers land like this): that IS the prompt
   // text; toolResult keeps the adapter's array-only text rule (src/omp's tool_result handler)
   const text = typeof m.content === "string" ? m.content : texts(m.content);
   if (text) {
    flush();
    push({ ts, kind: "prompt", text, ...base });
   }
  } else if (m.role === "assistant" && Array.isArray(m.content)) {
   const prose = texts(m.content);
   final = !m.content.some((b) => obj(b)?.type === "toolCall") && prose ? { text: prose, ts } : undefined;
   for (const block of m.content) {
    const b = obj(block);
    const tool = str(b?.name);
    if (b?.type !== "toolCall" || !tool) continue;
    const args = obj(b.arguments);
    const argNames = argKeys(b.arguments);
    const command = str(args?.command);
    const path = str(args?.path) ?? str(args?.file_path);
    const call = str(b.id);
    push({ ts, kind: "tool", tool, ...(command ? { command } : {}), ...(path ? { path } : {}), ...(argNames ? { args: argNames } : {}), ...(call ? { call } : {}), ...base });
   }
  } else if (m.role === "toolResult") {
   const tool = str(m.toolName);
   const call = str(m.toolCallId);
   if (tool) push({ ts, kind: "result", tool, error: m.isError === true, text: texts(m.content), ...(call ? { call } : {}), ...base });
  }
 }
 flush();
 return { session, cwd, rows };
}

/**
 * A git remote URL safe to print as a label: userinfo, query and fragment — wherever tokens
 * hide (`?access_token=…`, `#frag`, `user:pw@`) — are dropped. Scheme URLs go through `URL`;
 * the scheme-less scp-like `user[:pw]@host:path` form is split manually (`URL` cannot parse
 * it); anything else (a local path remote) only loses the `.git` suffix.
 */
export function redactRemote(url: string): string {
 if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
  try {
   const u = new URL(url);
   u.username = "";
   u.password = "";
   u.search = "";
   u.hash = "";
   return u.href.replace(/\.git$/, "");
  } catch {
   return url.replace(/\.git$/, "");
  }
 }
 const scp = /^[^/@:]+(?::[^@]*)?@([^/:]+):(.*)$/.exec(url); // scp-like: `user:pw@host:path`
 return scp ? `${scp[1]!}:${scp[2]!.replace(/\.git$/, "")}` : url.replace(/\.git$/, "");
}

/** A checkout's redacted `remote.origin.url`, cached per path. Only git's decided answers resolve
 * to no remote: exit 1 (the key is unset), or exit 128 whose *leading* diagnostic — never a later
 * stderr line, never a phrase inside another fatal's path — is `fatal: not a git repository…`
 * or, from git 2.56, `fatal: gitfile does not point to a valid repository…` (a deleted worktree's
 * gitdir; #191) — for a root whose `.git` is a file, only when the gitdir it names is verifiably gone
 * (#196) — or `fatal: cannot change to ` naming a root the filesystem then
 * confirms is not a directory (a stat of a missing/invalid path — ENOENT, EINVAL, ENOTDIR; a plain
 * file). A relative root names no checkout and never reaches git: no remote. A `cannot change to` root that still stands, a
 * stat that itself fails any other way (a permission, the unexpected), a corrupt or included
 * config, a lock, a spawn error: git failed to decide, which is not deciding "none" — that throws,
 * undecidable results are never cached; swallowing one once pooled a repo's worktrees under a
 * wrong path label for the process lifetime. */
const remotes = new Map<string, string | undefined>();

const absent = (e: unknown): boolean => {
 const code = e instanceof Error && "code" in e ? e.code : undefined;
 return code === "ENOENT" || code === "EINVAL" || code === "ENOTDIR";
};

/**
 * Whether git's "no repository" answer for `dir` is decided. git words a `.git` pointer into a gitdir it
 * cannot use (unreadable, not a repo) exactly as it words a deleted one (a removed worktree), so a root
 * whose `.git` is a file decides only when the gitdir it names is verifiably gone; a gitdir that still
 * exists, or a pointer that cannot be read or parsed, throws (#196). A `.git` directory, or none, is
 * git's own answer. The `.git` judged is the one git's discovery finds: the nearest one walking up from
 * the root's real path, so a session started in a subdirectory decides as its checkout does. The pointer
 * is read as git reads it: only the line terminator is stripped, and a relative gitdir resolves against
 * the directory holding the pointer, on the real path, never a symlink's lexical parent.
 */
const noRepository = (dir: string): true => {
 let text: string;
 let checkout: string;
 try {
  checkout = realpathSync(dir);
  for (; ;) {
   const pointer = join(checkout, ".git");
   let isFile: boolean | undefined;
   try {
    isFile = statSync(pointer).isFile();
   } catch (e) {
    if (!absent(e)) throw e;
   }
   if (isFile === false) return true; // a .git directory: git's own answer
   if (isFile) {
    text = readFileSync(pointer, "utf8");
    break;
   }
   const parent = dirname(checkout);
   if (parent === checkout) return true; // no .git above the root: git's own answer
   checkout = parent;
  }
 } catch (e) {
  if (absent(e)) return true;
  throw new Error(`git could not determine the remote of ${dir}: inspecting its .git file failed`);
 }
 const line = text.replace(/[\r\n]+$/, "");
 const gitdir = line.startsWith("gitdir: ") ? line.slice("gitdir: ".length) : "";
 if (!gitdir) throw new Error(`git could not determine the remote of ${dir}: its .git file names no gitdir`);
 const target = resolve(checkout, gitdir);
 try {
  statSync(target);
 } catch (e) {
  if (absent(e)) return true; // a removed worktree's gitdir
  throw new Error(`git could not determine the remote of ${dir}: stating its gitdir failed`);
 }
 throw new Error(`git could not determine the remote of ${dir}: its gitdir ${target} exists but git cannot read it as a repository`);
};
/**
 * Precondition: `stderr` comes from git run in the C locale (`remoteOf` sets LC_ALL=C); the prefixes
 * below are git's untranslated diagnostics, so a localized message always reads `undecided`.
 * How `git config --get remote.origin.url` failed: `no-remote` (the key is unset, or the root is not a
 * repo), `unreachable` (git could not enter the root; the caller decides by stat), else `undecided`.
 */
export const gitRemoteFailure = (status: unknown, stderr: string): "no-remote" | "unreachable" | "undecided" => {
 const diagnostic = stderr.trim().split("\n", 1)[0] ?? "";
 if (status === 1) return "no-remote"; // the key is unset
 if (status === 128 && diagnostic.startsWith("fatal: not a git repository")) return "no-remote";
 // git >= 2.56 words a .git pointer into a removed gitdir (a deleted worktree) this way (#191)
 if (status === 128 && diagnostic.startsWith("fatal: gitfile does not point to a valid repository")) return "no-remote";
 if (status === 128 && diagnostic.startsWith("fatal: cannot change to ")) return "unreachable";
 return "undecided";
};

const remoteOf = (dir: string): string | undefined => {
 if (!remotes.has(dir) && !isAbsolute(dir)) {
  // A checkout root is always absolute. A relative root names no checkout, so git must never
  // resolve it against this process's cwd (on Windows a `name:suffix` root can be an NTFS
  // alternate stream that stats as a directory, which turned "no remote" into an undecidable throw).
  remotes.set(dir, undefined);
 }
 if (!remotes.has(dir)) {
  let url: string | undefined;
  try {
   // C locale: the classifier reads git's untranslated diagnostics, never a localized message
   url = execFileSync("git", ["-C", dir, "config", "--get", "remote.origin.url"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C", LANGUAGE: "" } }).trim() || undefined;
  } catch (e) {
   const status = e instanceof Error && "status" in e ? e.status : undefined;
   const stderr = e instanceof Error && "stderr" in e ? String(e.stderr ?? "") : "";
   const failure = gitRemoteFailure(status, stderr);
   let noRemote: boolean;
   if (failure === "no-remote") noRemote = status === 1 || noRepository(dir);
   else if (failure === "unreachable") {
    // the root is unreachable: decided only if the root is verifiably not a directory — a stat of
    // a missing or invalid path (ENOENT/EINVAL/ENOTDIR) can never be a repo, but a stat that
    // itself fails any other way (a permission, the unexpected) proves nothing and must throw
    try {
     noRemote = !statSync(dir).isDirectory();
    } catch (st) {
     const code = st instanceof Error && "code" in st ? st.code : undefined;
     if (!absent(st)) throw new Error(`git could not determine the remote of ${dir}: stating the root failed with ${String(code)}`);
     noRemote = true;
    }
   } else noRemote = false;
   if (!noRemote)
    throw new Error(`git could not determine the remote of ${dir} (exit ${String(status ?? "?")}): ${stderr.trim()}`);
   url = undefined; // a repo without an origin, or not a repo at all: the cwd is the project
  }
  remotes.set(dir, url === undefined ? undefined : redactRemote(url));
 }
 return remotes.get(dir);
};

export interface HistorySession {
 session: string;
 cwd: string;
 /** session start: the first row's ts */
 start: number;
 rows: LogRow[];
}

/** One evidence pool: a repo (its remote, else its cwd), one worktree (`pool: "cwd"`), or everything (`pool: "all"`). */
export interface HistoryGroup {
 label: string;
 roots: Set<string>;
 sessions: HistorySession[];
}

/** The evidence-pool label for a lane root, shared by both miners: one worktree, everything, or the repo's remote. */
const poolLabel = (pool: "repo" | "cwd" | "all" | undefined, root: string): string => {
 if (pool === "cwd") return normalizeRoot(root);
 if (pool === "all") return "all projects";
 return remoteOf(root) ?? normalizeRoot(root);
};
const pooledRows = (pool: "repo" | "cwd" | "all" | undefined, rows: LogRow[]): LogRow[] =>
 pool === "cwd" ? rows : rows.map((r) => ({ ...r, root: undefined }) as LogRow);

export interface HistoryOptions {
 dir: string;
 /** newest n session files */
 limit: number;
 /** epoch ms: only files modified since */
 since?: number;
 /** epoch ms: only files last modified before — freezes a corpus while live sessions keep writing */
 until?: number;
 /** case-insensitive substring of cwd or remote */
 project?: string;
 /** evidence pool: "repo" (default) pools a repo's worktrees; "cwd" mines each worktree alone, like live lanes; "all" pools every project */
 pool?: "repo" | "cwd" | "all";
 /** skip the live 300-char writer cap */
 full?: boolean;
 /** §9 work correlation: bind each session's rows from its prompts, as a live writer with this `workPattern` would */
 workPattern?: string;
 /** whose session files `dir` holds: OMP (default) or Claude Code (`~/.claude/projects`, see `claudeCodeSessionRows`) */
 format?: "omp" | "claude-code";
}

// ponytail: whole-file reads; a session file above this is skipped and counted, stream it if that matters
const MAX_FILE = 64 * 1024 * 1024;

/** Read OMP session history into evidence pools. Read-only; remote URLs are redacted (`redactRemote`). */
export const loadOmpHistory = (o: HistoryOptions) => loadHistory({ ...o, format: "omp" });

/** Read OMP or Claude Code session history (`o.format`) into evidence pools. Read-only; remote URLs are redacted. */
export function loadHistory(o: HistoryOptions): { groups: HistoryGroup[]; files: number; read: number; skippedLarge: number } {
 const files: { path: string; mtime: number; size: number }[] = [];
 for (const e of readdirSync(o.dir, { recursive: true, withFileTypes: true })) {
  if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
  const path = join(e.parentPath, e.name);
  const s = statSync(path);
  if (s.mtimeMs >= (o.since ?? 0) && s.mtimeMs < (o.until ?? Number.POSITIVE_INFINITY)) files.push({ path, mtime: s.mtimeMs, size: s.size });
 }
 files.sort((a, b) => b.mtime - a.mtime);
 const sessionRows = o.format === "claude-code" ? claudeCodeSessionRows : ompSessionRows;
 const groups = new Map<string, HistoryGroup>();
 let read = 0;
 let skippedLarge = 0;
 for (const f of files) {
  if (read >= o.limit) break;
  if (f.size > MAX_FILE) {
   skippedLarge++;
   continue;
  }
  const { session, cwd, rows } = sessionRows(readFileSync(f.path, "utf8").split("\n"), !o.full, o.workPattern);
  if (!session || !cwd || rows.length === 0) continue;
  const remote = remoteOf(cwd);
  if (o.project && !`${cwd} ${remote ?? ""}`.toLowerCase().includes(o.project.toLowerCase())) continue;
  read++;
  const label = poolLabel(o.pool, cwd);
  const g = groups.get(label) ?? { label, roots: new Set<string>(), sessions: [] };
  g.roots.add(normalizeRoot(cwd));
  g.sessions.push({ session, cwd, start: rows[0]!.ts, rows: pooledRows(o.pool, rows) });
  groups.set(label, g);
 }
 for (const g of groups.values()) g.sessions.sort((a, b) => a.start - b.start);
 return { groups: [...groups.values()].sort((a, b) => b.sessions.length - a.sessions.length), files: files.length, read, skippedLarge };
}
