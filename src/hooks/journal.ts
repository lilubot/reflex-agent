// Host-neutral journal I/O, lockfile, path helpers, verdict cursor, and replay/spend helpers
// for process-per-hook runtimes (Claude Code, Codex CLI, etc.).
import { randomUUID } from "node:crypto";
import {
 appendFileSync,
 closeSync,
 fstatSync,
 linkSync,
 mkdirSync,
 openSync,
 readdirSync,
 readFileSync,
 readSync,
 renameSync,
 rmSync,
 statSync,
 writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sha256 } from "../core/index.ts";
import { atomicHomeWrite, type VerdictCursor } from "../loop/index.ts";
import { FLOW_TYPE, SPENT_TYPE } from "../runtime/index.ts";
import type { Reflex, ReflexEvent } from "../types.ts";
import { reflexHome } from "./constants.ts";

export { reflexHome };

export interface Entry {
 type: "custom";
 customType: string;
 data?: unknown;
}

export interface HookJournalTypes {
 start: string;
 end: string;
 project: string;
 prompt: string;
 round: string;
 batch: string;
 call: string;
 spentTurn: string;
 stopInject: string;
 bind: string;
 unbind: string;
 resulted: string;
 ask: string;
 asked: string;
 notice: string;
 work: string;
 judgeGeneration: string;
 deferInject: string;
 deferFlush: string;
 subkind: string;
}

export function journalTypes(prefix: string): HookJournalTypes {
 return {
  start: `${prefix}.start`,
  end: `${prefix}.end`,
  project: `${prefix}.project`,
  prompt: `${prefix}.prompt`,
  round: `${prefix}.round`,
  batch: `${prefix}.batch`,
  call: `${prefix}.call`,
  spentTurn: `${prefix}.spentturn`,
  stopInject: `${prefix}.stopinject`,
  bind: `${prefix}.bind`,
  unbind: `${prefix}.unbind`,
  resulted: `${prefix}.resulted`,
  ask: `${prefix}.ask`,
  asked: `${prefix}.asked`,
  notice: `${prefix}.notice`,
  work: `${prefix}.work`,
  judgeGeneration: `${prefix}.judge-generation`,
  deferInject: `${prefix}.deferinject`,
  deferFlush: `${prefix}.deferflush`,
  subkind: `${prefix}.subkind`,
 };
}

/** `REFLEX_PAUSED` set to anything but empty, `0`, `false`, `no` or `off` pauses this process like the global flag. */
export function envPaused(value = process.env.REFLEX_PAUSED): boolean {
 return value !== undefined && !["", "0", "false", "no", "off"].includes(value.trim().toLowerCase());
}

export const pausedFlag = (home: string, stateDir = "claude-code"): string => join(home, stateDir, "paused");
export const judgeEpoch = (home: string, stateDir = "claude-code"): string => join(home, stateDir, "judge-generation");
export const verdictCursorPath = (home: string, stateDir = "claude-code"): string => join(home, stateDir, "verdict-cursor.json");
export const sessionsDir = (home: string, stateDir = "claude-code"): string => join(home, stateDir, "sessions");

/** Hook-session journal identity: session id (or `<session_id>:<agent_id>`). */
export function journalPath(home: string, key: string, stateDir = "claude-code"): string {
 // Simple names stay readable; anything lossy or reserved on Windows is hashed in full (SPEC §14.1).
 const safe = [...key].map((c) => ("abcdefghijklmnopqrstuvwxyz0123456789-_".includes(c) ? c : "_")).join("").slice(0, 120);
 const reserved = ["con", "prn", "aux", "nul"].includes(safe) || /^(com|lpt)\d$/.test(safe);
 const name = safe !== key || reserved || safe === "" ? `session.${sha256(key)}` : safe;
 return join(sessionsDir(home, stateDir), `${name}.jsonl`);
}

/** Default for host journal retention days: journals idle this long are swept. */
export const JOURNAL_DAYS = 14;

export function journalDays(home: string, configKey = "claudeCodeJournalDays"): number {
 try {
  const v = (JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, unknown>)[configKey];
  if (typeof v === "number" && Number.isInteger(v) && v >= 1) return v;
 } catch {
  // absent or corrupt config: the default
 }
 return JOURNAL_DAYS;
}

/**
 * Age-based sweep: delete session journals (and their leftover locks) not modified for `days`.
 * The current journal and its lock are never touched. Runs at SessionStart only.
 */
export function sweepJournals(home: string, current: string, days: number, stateDir = "claude-code", now = Date.now()): string[] {
 const dir = sessionsDir(home, stateDir);
 const removed: string[] = [];
 let names: string[];
 try {
  names = readdirSync(dir);
 } catch {
  return removed;
 }
 const keep = new Set([current, `${current}.lock`]);
 const cutoff = now - days * 86_400_000;
 for (const name of names) {
  if (!name.endsWith(".jsonl") && !name.endsWith(".jsonl.lock")) continue;
  const path = join(dir, name);
  if (keep.has(path)) continue;
  try {
   const st = statSync(path);
   if (!st.isFile() || st.mtimeMs >= cutoff) continue;
   rmSync(path, { force: true });
   removed.push(name);
  } catch {
   // a sibling hook raced us, or the entry is not ours to remove
  }
 }
 return removed;
}

/** Every well-formed entry; a torn or foreign line is skipped, never fatal. CRLF-tolerant. */
export function readJournal(path: string): Entry[] {
 let raw: string;
 try {
  raw = readFileSync(path, "utf8");
 } catch {
  return [];
 }
 const out: Entry[] = [];
 for (const line of raw.split(/\r?\n/)) {
  if (!line.trim()) continue;
  try {
   const e = JSON.parse(line) as Entry;
   if (e && typeof e === "object" && e.type === "custom" && typeof e.customType === "string") out.push(e);
  } catch {
   // a torn tail from a killed hook: skip it
  }
 }
 return out;
}

/** One entry per line, one write per entry. Throws on I/O failure; callers decide what that costs. */
export function appendJournal(path: string, entry: Entry): void {
 mkdirSync(dirname(path), { recursive: true });
 // The leading newline isolates this entry from a torn line a killed writer may have left.
 appendFileSync(path, `\n${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

const STALE_MS = 15_000;
const WAIT_MS = 3_000;
const CORPSE_MS = 5 * STALE_MS;
const TOKEN = /^([1-9][0-9]*)(?: \S+)?$/;

function alive(pid: number): boolean {
 try {
  process.kill(pid, 0);
  return true;
 } catch (e) {
  return (e as NodeJS.ErrnoException).code !== "ESRCH";
 }
}

const readToken = (lock: string): string | undefined => {
 try {
  return readFileSync(lock, "utf8");
 } catch {
  return undefined;
 }
};

function inspect(path: string): { age: number; token: string } | undefined {
 let fd: number | undefined;
 try {
  fd = openSync(path, "r");
  const st = fstatSync(fd);
  if (!st.isFile()) return undefined;
  const buf = Buffer.alloc(Math.min(st.size, 256));
  const n = readSync(fd, buf, 0, buf.length, 0);
  return { age: Date.now() - st.mtimeMs, token: buf.toString("utf8", 0, n) };
 } catch {
  return undefined;
 } finally {
  if (fd !== undefined) closeSync(fd);
 }
}

const reclaimable = (lock: { age: number; token: string }): boolean => {
 if (lock.age > CORPSE_MS) return true;
 const m = TOKEN.exec(lock.token);
 return lock.age > STALE_MS && m !== null && !alive(Number(m[1]));
};

function reclaim(lock: string): boolean {
 const seen = inspect(lock);
 if (seen === undefined || !reclaimable(seen)) return false;
 const gate = `${lock}.reclaim`;
 try {
  closeSync(openSync(gate, "wx", 0o600));
 } catch (e) {
  if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  const holder = inspect(gate);
  if (holder !== undefined && holder.age > STALE_MS) rmSync(gate, { force: true });
  return false;
 }
 try {
  const now = inspect(lock);
  if (now === undefined || !reclaimable(now)) return false;
  const claimed = `${lock}.${process.pid}.${randomUUID()}.stale`;
  renameSync(lock, claimed);
  const moved = inspect(claimed);
  if (moved !== undefined && moved.token === now.token && reclaimable(moved)) {
   rmSync(claimed, { force: true });
   return true;
  }
  try {
   linkSync(claimed, lock);
  } catch (e) {
   if ((e as NodeJS.ErrnoException).code !== "EEXIST" && moved !== undefined) {
    try {
     const fd = openSync(lock, "wx", 0o600);
     try { writeSync(fd, moved.token); } finally { closeSync(fd); }
    } catch {
     // held again meanwhile
    }
   }
  }
  rmSync(claimed, { force: true });
  return false;
 } finally {
  rmSync(gate, { force: true });
 }
}

/**
 * Serialize the hooks of one session. A lock older than 15 s whose owner is gone is reclaimed.
 * If the lock cannot be taken within 3 s the hook proceeds unlocked.
 */
export function withLock<T>(path: string, body: () => T): T {
 const lock = `${path}.lock`;
 const token = `${process.pid} ${randomUUID()}`;
 let held = false;
 try {
  mkdirSync(dirname(path), { recursive: true });
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + WAIT_MS;
  for (; ;) {
   try {
    const fd = openSync(lock, "wx", 0o600);
    try { writeSync(fd, token); } finally { closeSync(fd); }
    held = true;
    break;
   } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const pending = process.platform === "win32" && (code === "EPERM" || code === "EACCES");
    if (code !== "EEXIST" && !pending) break;
    try {
     if (code === "EEXIST" && reclaim(lock)) continue;
    } catch (s) {
     if ((s as NodeJS.ErrnoException).code === "ENOENT") continue;
    }
    if (Date.now() >= deadline) break;
    Atomics.wait(wait, 0, 0, 5);
   }
  }
 } catch {
  // locking is best-effort
 }
 const release = () => {
  if (held && readToken(lock) === token) {
   try { rmSync(lock, { force: true }); } catch {
    // a leftover lock goes stale and is reclaimed
   }
  }
 };
 try {
  const result = body();
  if (result instanceof Promise) return result.finally(release) as T;
  release();
  return result;
 } catch (error) {
  release();
  throw error;
 }
}

const asyncLocks = new Map<string, Promise<void>>();

/**
 * Non-blocking async lock for in-process multi-session hosts (e.g. OpenClaw) and async hook runners.
 * Serializes concurrent in-process callers on the same path via a promise queue, then acquires the
 * `<path>.lock` file using `setTimeout` backoff instead of blocking the event loop with `Atomics.wait`.
 */
export async function withAsyncLock<T>(path: string, body: () => Promise<T>): Promise<T> {
 const key = resolve(path);
 const prev = asyncLocks.get(key) ?? Promise.resolve();
 let releaseQueue!: () => void;
 const gate = new Promise<void>((r) => {
  releaseQueue = r;
 });
 const tail = prev.then(() => gate, () => gate);
 asyncLocks.set(key, tail);
 await prev;
 try {
  const lock = `${path}.lock`;
  const token = `${process.pid} ${randomUUID()}`;
  let held = false;
  try {
   mkdirSync(dirname(path), { recursive: true });
   const deadline = Date.now() + WAIT_MS;
   for (; ;) {
    try {
     const fd = openSync(lock, "wx", 0o600);
     try { writeSync(fd, token); } finally { closeSync(fd); }
     held = true;
     break;
    } catch (e) {
     const code = (e as NodeJS.ErrnoException).code;
     const pending = process.platform === "win32" && (code === "EPERM" || code === "EACCES");
     if (code !== "EEXIST" && !pending) break;
     try {
      if (code === "EEXIST" && reclaim(lock)) continue;
     } catch (s) {
      if ((s as NodeJS.ErrnoException).code === "ENOENT") continue;
     }
     if (Date.now() >= deadline) break;
     await new Promise((r) => setTimeout(r, 5));
    }
   }
  } catch {
   // locking is best-effort
  }
  try {
   return await body();
  } finally {
   if (held && readToken(lock) === token) {
    try {
     rmSync(lock, { force: true });
    } catch {
     // a leftover lock goes stale and is reclaimed
    }
   }
  }
 } finally {
  if (asyncLocks.get(key) === tail) asyncLocks.delete(key);
  releaseQueue();
 }
}

// ---- verdict cursor persistence (harness rules only) ----

type CursorEntry = VerdictCursor extends Map<string, infer V> ? V : never;

export function loadCursor(path: string): VerdictCursor {
 const cursor: VerdictCursor = new Map();
 try {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, Omit<CursorEntry, "identities"> & { identities: string[] }>;
  for (const [name, e] of Object.entries(raw)) {
   if (!e || typeof e !== "object" || !Array.isArray(e.identities) || typeof e.offset !== "number" || typeof e.lines !== "number") continue;
   cursor.set(name, { ...e, identities: new Set(e.identities.filter((x) => typeof x === "string")) });
  }
 } catch {
  // absent or damaged: a full re-scan is always correct
 }
 return cursor;
}

export function saveCursor(path: string, cursor: VerdictCursor): void {
 try {
  const out: Record<string, unknown> = {};
  for (const [name, e] of cursor) out[name] = { ...e, identities: [...e.identities] };
  atomicHomeWrite(path, JSON.stringify(out));
 } catch {
  // the next hook re-scans
 }
}

// ---- replay & spend helpers ----

export function entryData(e: Entry): Record<string, unknown> {
 return e.data && typeof e.data === "object" && !Array.isArray(e.data) ? (e.data as Record<string, unknown>) : {};
}

export function sinceType(entries: readonly Entry[], ...types: string[]): number {
 for (let i = entries.length - 1; i >= 0; i--) if (types.includes(entries[i]!.customType)) return i + 1;
 return 0;
}

export const spendKeyOf = (r: Pick<Reflex, "path">): string => r.path.replace(/\\/g, "/");

export function readSpentSession(entries: readonly Entry[]): Set<string> {
 const spent = new Set<string>();
 for (const e of entries) {
  if (e.customType !== SPENT_TYPE) continue;
  const d = entryData(e);
  if (typeof d.key === "string") spent.add(d.key.replace(/\\/g, "/"));
  else if (typeof d.hash === "string") spent.add(d.hash);
 }
 return spent;
}

export function readSpentTurn(entries: readonly Entry[], types: HookJournalTypes, freshTurn: boolean): Set<string> {
 const spentTurn = new Set<string>();
 if (freshTurn) return spentTurn;
 for (const e of entries.slice(sinceType(entries, types.prompt, types.round, types.batch))) {
  const h = entryData(e).hash;
  if (e.customType === types.spentTurn && typeof h === "string") spentTurn.add(h);
 }
 return spentTurn;
}

export function readSessionTools(entries: readonly Entry[], types: HookJournalTypes): { i: number; line: string }[] {
 return entries.flatMap((e, i) => {
  const line = e.customType === types.call ? entryData(e).line : undefined;
  return typeof line === "string" && line ? [{ i, line }] : [];
 });
}

export function countToolCalls(entries: readonly Entry[], types: HookJournalTypes): number {
 return entries.reduce((n, e) => n + (e.customType === types.call ? 1 : 0), 0);
}

export function readOpenBindings(entries: readonly Entry[], types: HookJournalTypes): Map<string, unknown> {
 const from = sinceType(entries, types.prompt, types.round, types.batch);
 const open = new Map<string, unknown>();
 for (const e of entries.slice(from)) {
  const d = entryData(e);
  if (typeof d.call !== "string") continue;
  if (e.customType === types.bind) open.set(d.call, d.data);
  else if (e.customType === types.unbind) open.delete(d.call);
 }
 return open;
}

export interface DeferredDelivery {
 reflex: string;
 hash: string;
 key: string;
 event: ReflexEvent;
 action: Reflex["do"];
 snippet: string;
 once?: Reflex["once"];
 call?: string;
}

export interface DeferredInjectEntry {
 text: string;
 index: number;
 deliveries: DeferredDelivery[];
}

function parseDeferredDelivery(raw: unknown): DeferredDelivery | undefined {
 if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
 const r = raw as Record<string, unknown>;
 if (
  typeof r.reflex !== "string" ||
  typeof r.hash !== "string" ||
  typeof r.key !== "string" ||
  (r.event !== "prompt" && r.event !== "tool" && r.event !== "result" && r.event !== "stop") ||
  (r.action !== "inject" && r.action !== "block" && r.action !== "ask") ||
  typeof r.snippet !== "string"
 ) {
  return undefined;
 }
 const once = r.once === "session" || r.once === "turn" ? r.once : undefined;
 const call = typeof r.call === "string" ? r.call : undefined;
 return {
  reflex: r.reflex,
  hash: r.hash,
  key: r.key.replace(/\\/g, "/"),
  event: r.event,
  action: r.action,
  snippet: r.snippet,
  ...(once !== undefined ? { once } : {}),
  ...(call !== undefined ? { call } : {}),
 };
}

export function readDeferredInjectEntries(entries: readonly Entry[], types: HookJournalTypes): DeferredInjectEntry[] {
 const from = sinceType(entries, types.deferFlush, types.end, types.start);
 const out: DeferredInjectEntry[] = [];
 for (let i = from; i < entries.length; i++) {
  const e = entries[i]!;
  if (e.customType !== types.deferInject) continue;
  const d = entryData(e);
  const text = d.text;
  if (typeof text !== "string" || text.length === 0) continue;
  const deliveries: DeferredDelivery[] = [];
  if (Array.isArray(d.deliveries)) {
   for (const item of d.deliveries) {
    const parsed = parseDeferredDelivery(item);
    if (parsed) deliveries.push(parsed);
   }
  }
  out.push({ text, index: i, deliveries });
 }
 return out;
}

export function readDeferredInjects(entries: readonly Entry[], types: HookJournalTypes): string[] {
 return readDeferredInjectEntries(entries, types).map((e) => e.text);
}

export function readLastFlowSnapshots(
 entries: readonly Entry[],
): Map<string, { run: { hash?: unknown; active?: unknown }; frames: { key?: unknown; run?: { hash?: unknown } }[] }> {
 const last = new Map<string, { run: { hash?: unknown; active?: unknown }; frames: { key?: unknown; run?: { hash?: unknown } }[] }>();
 for (const e of entries) {
  if (e.customType !== FLOW_TYPE) continue;
  const d = entryData(e);
  if (typeof d.key === "string" && d.run && typeof d.run === "object") {
   const stack = d.stack as { frames?: unknown } | undefined;
   last.set(d.key, { run: d.run as { hash?: unknown; active?: unknown }, frames: Array.isArray(stack?.frames) ? stack.frames : [] });
  }
 }
 return last;
}
