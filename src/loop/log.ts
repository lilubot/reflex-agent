import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { LogRow, LogTruncation } from "../types";
import { readBounded } from "../core/load";
import { normalizeRoot } from "../core/project";
import { scrub, scrubRow } from "./scrub";
import { atomicHomeWrite } from "./trust";
import { agentFields, validWorkFields, WORK_KINDS } from "./work";
import { usageFields, validCostBasis, validModel, validUsageNumber } from "./usage";

const HEX = /^[a-f0-9]{64}$/;
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const usd = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const modelId = (value: unknown): boolean => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(value) && scrub(value) === value;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const hex = (value: unknown): boolean => typeof value === "string" && HEX.test(value);
const JUDGE_KEYS: Record<string, true> = { hash: true, signal_hash: true, status: true, elapsed_ms: true, cached: true, model: true, tokens_in: true, tokens_out: true, cost_usd: true };
const JUDGE_STATUS: Record<string, true> = { true: true, false: true, disabled: true, disallowed: true, timeout: true, error: true, budget: true, prefilter: true };
const NO_REQUEST: Record<string, true> = { disabled: true, disallowed: true, budget: true, prefilter: true };
const FORECAST_KEYS: Record<string, true> = { hash: true, flow_hash: true, step: true, state_hash: true, status: true, expected_value_usd: true };

function validJudge(value: unknown): boolean {
 if (!object(value) || Object.keys(value).some((key) => !Object.hasOwn(JUDGE_KEYS, key)) ||
  !hex(value.hash) || !hex(value.signal_hash) || typeof value.status !== "string" || !Object.hasOwn(JUDGE_STATUS, value.status) ||
  !integer(value.elapsed_ms) || typeof value.cached !== "boolean") return false;
 if (value.model !== undefined && !modelId(value.model)) return false;
 if ((value.tokens_in !== undefined && !integer(value.tokens_in)) ||
  (value.tokens_out !== undefined && !integer(value.tokens_out)) ||
  (value.cost_usd !== undefined && !usd(value.cost_usd))) return false;
 const usage = value.tokens_in !== undefined || value.tokens_out !== undefined || value.cost_usd !== undefined;
 if (Object.hasOwn(NO_REQUEST, value.status) && (value.elapsed_ms !== 0 || value.cached || usage)) return false;
 if (value.cached && (value.elapsed_ms !== 0 || usage || (value.status !== "true" && value.status !== "false"))) return false;
 return true;
}

function validForecast(value: unknown): boolean {
 if (!object(value) || Object.keys(value).some((key) => !Object.hasOwn(FORECAST_KEYS, key)) ||
  !hex(value.hash) || !hex(value.flow_hash) || !hex(value.state_hash) ||
  typeof value.step !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/.test(value.step) || !["pass", "below", "unavailable"].includes(value.status as string)) return false;
 if (value.expected_value_usd !== undefined && (typeof value.expected_value_usd !== "number" || !Number.isFinite(value.expected_value_usd))) return false;
 return value.status === "unavailable" ? value.expected_value_usd === undefined : value.expected_value_usd !== undefined;
}

// Writer-side cap: every free-text field is bounded so one runaway command
// can't bloat the per-project JSONL file. 300 matches the contract in types.ts.
const CAP = 300;
const cap = (s: string): string => (s.length > CAP ? s.slice(0, CAP) : s);
/** The LAST CAP units: an offer ends the message, so a stop row keeps the tail, never the head. A lone low surrogate left at the cut is dropped. */
const tail = (s: string): string => {
 if (s.length <= CAP) return s;
 const t = s.slice(-CAP);
 const first = t.charCodeAt(0);
 return first >= 0xdc00 && first <= 0xdfff ? t.slice(1) : t;
};

const KINDS: Record<string, true> = { session: true, prompt: true, stop: true, end: true, tool: true, result: true, fired: true, override: true, verdict: true, flow: true };
/** §9 `args`: sorted top-level argument key names, never values. Cap: 32 keys of ≤40 chars (longer keys are dropped, then the sorted first 32 are kept). Non-object or empty input yields undefined — unobservable, not empty. */
export function argKeys(input: unknown): string[] | undefined {
 if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
 const keys = Object.keys(input as Record<string, unknown>)
  .filter((k) => k.length > 0 && k.length <= 40)
  .sort();
 return keys.length > 0 ? keys.slice(0, 32) : undefined;
}

/** The writer's field caps; harvest reuses them so imported rows match live ones (§9). */
export function capRow(row: LogRow): LogRow {
 return capFields(scrubRow(row), row);
}

/** §9 delivery policy for mined rows: always secret-scrubbed; `cap` adds the live 300-char writer cap. Both harvest readers use it. */
export const scrubbedRow = (row: LogRow, cap: boolean): LogRow => (cap ? capRow(row) : scrubRow(row));

/** Field caps over an already-scrubbed row, so the writer's append path scrubs exactly once. `source` is the row before scrubbing: a stop row's `sourceTruncated` is derived from it (scrubbing can lengthen or shorten text) and a caller can only add to it. */
function capFields(row: LogRow, source: LogRow): LogRow {
 switch (row.kind) {
  case "stop": {
   const original = source.kind === "stop" ? source : row;
   return { ...row, text: tail(row.text), sourceTruncated: original.sourceTruncated === true || original.text.length > CAP || row.text.length > CAP, session: row.session === undefined ? undefined : cap(row.session) };
  }
  case "end":
   {
    const { tokens_in: _in, tokens_out: _out, cost_usd: _cost, cost_basis: _basis, elapsed_ms: _elapsed, model: _model, ...base } = row;
    return { ...base, ...usageFields(source), session: cap(row.session) };
   }
  case "prompt":
   return { ...row, text: cap(row.text), session: row.session === undefined ? undefined : cap(row.session) };
  case "tool":
   return {
    ...row,
    command: row.command === undefined ? undefined : cap(row.command),
    path: row.path === undefined ? undefined : cap(row.path),
    call: row.call === undefined ? undefined : cap(row.call),
    session: row.session === undefined ? undefined : cap(row.session),
   };
  case "result":
   return {
    ...row,
    text: cap(row.text),
    call: row.call === undefined ? undefined : cap(row.call),
    session: row.session === undefined ? undefined : cap(row.session),
   };
  case "fired":
   return {
    ...row,
    snippet: cap(row.snippet),
    call: row.call === undefined ? undefined : cap(row.call),
    session: row.session === undefined ? undefined : cap(row.session),
   };
  case "verdict":
   return { ...row, reason: cap(row.reason), session: row.session === undefined ? undefined : cap(row.session) };
  case "flow":
   return { ...row, reason: row.reason === undefined ? undefined : cap(row.reason), call: row.call === undefined ? undefined : cap(row.call) };
  default:
   return row;
 }
}

export const MAX_LOG_BYTES = 16 * 1024 * 1024;
export const MAX_LOG_FILES = 4;
export const MAX_TOMBSTONES_BYTES = 16 * 1024 * 1024;

export interface OpenLogOptions {
 maxBytes?: number;
 maxFiles?: number;
}

export interface ParsedLogFilename {
 key: string;
 rotated: boolean;
 ts?: number;
 seq?: number;
}

export interface TombstoneEntry {
 identity: string;
 project: string;
 reflex: string;
 hash: string;
 reason: string;
 ts: number;
 root?: string;
 session?: string;
}

export interface TombstoneIndexV1 {
 version: 1;
 tombstones: TombstoneEntry[];
}

const ROTATED_RE = /^(.+)\.(\d{13,}-\d{4,})\.jsonl$/;

export function parseLogFilename(name: string): ParsedLogFilename | undefined {
 if (!name || name.startsWith(".") || !name.endsWith(".jsonl") || name.length <= 6) return undefined;
 const m = ROTATED_RE.exec(name);
 if (m) {
  const [tsStr, seqStr] = m[2]!.split("-");
  const ts = Number(tsStr);
  const seq = Number(seqStr);
  if (!Number.isSafeInteger(ts) || !Number.isSafeInteger(seq)) return undefined;
  return { key: m[1]!, rotated: true, ts, seq };
 }
 const key = name.slice(0, -6);
 return key ? { key, rotated: false } : undefined;
}

interface LogSegment {
 name: string;
 parsed: ParsedLogFilename;
}

function compareSegments(a: LogSegment, b: LogSegment): number {
 if (a.parsed.rotated !== b.parsed.rotated) return a.parsed.rotated ? -1 : 1;
 if (a.parsed.rotated && b.parsed.rotated) {
  const tsDiff = (a.parsed.ts ?? 0) - (b.parsed.ts ?? 0);
  if (tsDiff !== 0) return tsDiff;
  const seqDiff = (a.parsed.seq ?? 0) - (b.parsed.seq ?? 0);
  if (seqDiff !== 0) return seqDiff;
 }
 return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

export function listProjectLogSegments(dir: string, projectKey: string): LogSegment[] {
 const segments: LogSegment[] = [];
 for (const name of readdirSync(dir)) {
  const parsed = parseLogFilename(name);
  if (parsed && parsed.key === projectKey) segments.push({ name, parsed });
 }
 segments.sort(compareSegments);
 return segments;
}

function groupLogSegments(dir: string): Map<string, LogSegment[]> {
 const groups = new Map<string, LogSegment[]>();
 for (const name of readdirSync(dir)) {
  const parsed = parseLogFilename(name);
  if (!parsed) continue;
  const list = groups.get(parsed.key);
  const seg = { name, parsed };
  if (list) list.push(seg);
  else groups.set(parsed.key, [seg]);
 }
 for (const list of groups.values()) list.sort(compareSegments);
 return groups;
}

const RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

function renameWithRetry(from: string, to: string): void {
 const wait = new Int32Array(new SharedArrayBuffer(4));
 const deadline = Date.now() + 500;
 for (; ;) {
  try { renameSync(from, to); return; }
  catch (e) {
   if (!RETRY_CODES.has((e as NodeJS.ErrnoException).code ?? "") || Date.now() >= deadline) throw e;
   Atomics.wait(wait, 0, 0, 10);
  }
 }
}

function withDirLock<T>(lockDir: string, fn: () => T, timeoutMs = 2000): T {
 const wait = new Int32Array(new SharedArrayBuffer(4));
 const deadline = Date.now() + timeoutMs;
 for (; ;) {
  try { mkdirSync(lockDir); break; }
  catch (e) {
   const code = (e as NodeJS.ErrnoException).code;
   if (code !== "EEXIST" && code !== "EPERM") throw e;
   if (Date.now() >= deadline) throw new Error(`lock held at ${lockDir}`);
   Atomics.wait(wait, 0, 0, 10);
  }
 }
 try {
  try { writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now() })); } catch { }
  return fn();
 } finally {
  try { rmSync(lockDir, { recursive: true, force: true }); } catch { }
 }
}

const tombstonesPath = (home: string): string => join(home, "tombstones.json");

function tombstonesExists(home: string): boolean {
 try { lstatSync(tombstonesPath(home)); return true; }
 catch (e) { return (e as NodeJS.ErrnoException).code !== "ENOENT"; }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
 return v !== null && typeof v === "object" && !Array.isArray(v);
}

function validTombstoneEntry(v: unknown): v is TombstoneEntry {
 if (!isPlainObject(v)) return false;
 if (typeof v.identity !== "string" || !v.identity) return false;
 if (typeof v.project !== "string" || !v.project) return false;
 if (typeof v.reflex !== "string") return false;
 if (typeof v.hash !== "string") return false;
 if (typeof v.reason !== "string") return false;
 if (typeof v.ts !== "number" || !Number.isFinite(v.ts)) return false;
 if (v.root !== undefined && typeof v.root !== "string") return false;
 if (v.session !== undefined && typeof v.session !== "string") return false;
 return true;
}

export function loadTombstones(home: string): { index: TombstoneIndexV1; error?: string } {
 const empty: TombstoneIndexV1 = { version: 1, tombstones: [] };
 const file = tombstonesPath(home);
 let st;
 try {
  st = lstatSync(file);
 } catch (e) {
  if ((e as NodeJS.ErrnoException).code === "ENOENT") return { index: empty };
  return { index: empty, error: "tombstones.json is unreadable" };
 }
 if (st.isSymbolicLink() || !st.isFile()) {
  return { index: empty, error: "tombstones.json is not a regular file" };
 }
 const read = readBounded(file, MAX_TOMBSTONES_BYTES);
 if (read.err || !read.content) {
  return { index: empty, error: `tombstones.json: ${read.err ?? "unreadable"}` };
 }
 let parsed: unknown;
 try {
  parsed = JSON.parse(read.content.toString("utf8"));
 } catch {
  return { index: empty, error: "tombstones.json: malformed JSON" };
 }
 if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.tombstones)) {
  return { index: empty, error: "tombstones.json: invalid index schema" };
 }
 const tombstones: TombstoneEntry[] = [];
 for (const item of parsed.tombstones) {
  if (!validTombstoneEntry(item)) return { index: empty, error: "tombstones.json: invalid tombstone entry" };
  tombstones.push(item);
 }
 return { index: { version: 1, tombstones } };
}

const tombstoneDedupeKey = (project: string, identity: string, root?: string): string =>
 `${project}\u0000${identity}\u0000${root === undefined ? "" : normalizeRoot(root)}`;

function toTombstoneEntry(row: Extract<LogRow, { kind: "verdict" }>, project: string): TombstoneEntry {
 return {
  identity: row.identity,
  project,
  reflex: typeof row.reflex === "string" ? row.reflex : "",
  hash: typeof row.hash === "string" ? row.hash : "",
  reason: typeof row.reason === "string" ? row.reason : "",
  ts: row.ts,
  ...(row.root !== undefined ? { root: row.root } : {}),
  ...(row.session !== undefined ? { session: row.session } : {}),
 };
}

function mergeTombstones(home: string, incoming: TombstoneEntry[]): boolean {
 if (incoming.length === 0) return true;
 const file = tombstonesPath(home);
 const lock = join(home, "tombstones.lock");
 try {
  mkdirSync(home, { recursive: true });
  return withDirLock(lock, () => {
   const loaded = loadTombstones(home);
   if (loaded.error) return false;
   const byKey = new Map<string, TombstoneEntry>();
   for (const entry of loaded.index.tombstones) {
    const key = tombstoneDedupeKey(entry.project, entry.identity, entry.root);
    const prev = byKey.get(key);
    if (!prev || entry.ts > prev.ts) byKey.set(key, entry);
   }
   let changed = false;
   for (const entry of incoming) {
    if (!entry.identity || !entry.project) continue;
    const key = tombstoneDedupeKey(entry.project, entry.identity, entry.root);
    const prev = byKey.get(key);
    if (!prev || entry.ts > prev.ts) {
     byKey.set(key, entry);
     changed = true;
    }
   }
   if (!changed && existsSync(file)) return true;
   const tombstones = [...byKey.values()].sort(
    (a, b) => a.ts - b.ts
     || (a.project < b.project ? -1 : a.project > b.project ? 1 : 0)
     || (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0)
     || ((a.root ?? "") < (b.root ?? "") ? -1 : (a.root ?? "") > (b.root ?? "") ? 1 : 0),
   );
   atomicHomeWrite(file, `${JSON.stringify({ version: 1, tombstones }, null, 2)}\n`);
   return true;
  });
 } catch {
  return false;
 }
}

function scanVerdictRows(path: string, project: string): TombstoneEntry[] {
 const entries: TombstoneEntry[] = [];
 let fd: number | undefined;
 try {
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isFile()) return entries;
  fd = openSync(path, "r");
  const buf = Buffer.allocUnsafe(VERDICT_CHUNK);
  let pending: Buffer | null = null;
  let skippingOversized = false;
  const parse = (text: string): void => {
   if (!text) return;
   try {
    const row = JSON.parse(text) as LogRow;
    if (row && typeof row.ts === "number" && Number.isFinite(row.ts) && row.kind === "verdict" && typeof row.identity === "string" && row.identity) {
     entries.push(toTombstoneEntry(row, project));
    }
   } catch {
    // torn or malformed line: ignore, keep scanning
   }
  };
  for (; ;) {
   const n = readSync(fd, buf, 0, buf.length, null);
   if (n === 0) break;
   const data: Buffer = pending === null ? buf.subarray(0, n) : Buffer.concat([pending, buf.subarray(0, n)], pending.length + n);
   pending = null;
   let start = 0;
   if (skippingOversized) {
    const nl = data.indexOf(10, start);
    if (nl === -1) continue;
    skippingOversized = false;
    start = nl + 1;
   }
   while (start < data.length) {
    while (start < data.length && (data[start] === 10 || data[start] === 13)) start++;
    if (start >= data.length) break;
    const nl = data.indexOf(10, start);
    if (nl === -1) {
     if (data.length - start + 1 > MAX_VERDICT_LINE) {
      skippingOversized = true;
     } else {
      pending = Buffer.from(data.subarray(start));
     }
     break;
    }
    if (nl + 1 - start <= MAX_VERDICT_LINE) {
     parse(data.subarray(start, nl).toString("utf8").trim());
    }
    start = nl + 1;
   }
  }
  if (!skippingOversized && pending !== null && pending.length + 1 <= MAX_VERDICT_LINE) {
   parse(pending.toString("utf8").trim());
  }
 } catch {
  // unreadable file: return collected entries so far
 } finally {
  if (fd !== undefined) closeSync(fd);
 }
 return entries;
}

function createStampGenerator(dir: string, projectKey: string): () => string {
 let maxTs = -1;
 let maxSeq = 0;
 try {
  for (const seg of listProjectLogSegments(dir, projectKey)) {
   if (!seg.parsed.rotated) continue;
   const ts = seg.parsed.ts ?? 0;
   const seq = seg.parsed.seq ?? 0;
   if (ts > maxTs) {
    maxTs = ts;
    maxSeq = seq;
   } else if (ts === maxTs && seq > maxSeq) {
    maxSeq = seq;
   }
  }
 } catch { }
 return (): string => {
  const now = Date.now();
  const ts = Math.max(now, maxTs);
  const seq = ts === maxTs ? maxSeq + 1 : 1;
  maxTs = ts;
  maxSeq = seq;
  return `${String(ts).padStart(13, "0")}-${String(seq).padStart(4, "0")}`;
 };
}

function createFreshActiveLog(path: string): void {
 try {
  writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  chmodSync(path, 0o600);
 } catch {
  // lost create race or chmod unsupported
 }
}

function splitStreamToSegments(sourcePath: string, dir: string, projectKey: string, maxBytes: number, nextStamp: () => string): void {
 const fd = openSync(sourcePath, "r");
 const readBuf = Buffer.allocUnsafe(VERDICT_CHUNK);
 let pending: Buffer | null = null;
 let segFd: number | undefined;
 let segBytes = 0;
 let oversizedLineInProgress = false;

 const openSeg = (): void => {
  const segPath = join(dir, `${projectKey}.${nextStamp()}.jsonl`);
  segFd = openSync(segPath, "wx", 0o600);
  try { chmodSync(segPath, 0o600); } catch { }
  segBytes = 0;
 };
 const closeSeg = (): void => {
  if (segFd !== undefined) {
   closeSync(segFd);
   segFd = undefined;
   segBytes = 0;
  }
 };
 const writeChunk = (buf: Buffer): void => {
  if (buf.length === 0) return;
  if (segFd === undefined) openSeg();
  let off = 0;
  while (off < buf.length) {
   off += writeSync(segFd!, buf, off, buf.length - off);
  }
  segBytes += buf.length;
 };

 try {
  for (; ;) {
   const n = readSync(fd, readBuf, 0, readBuf.length, null);
   if (n === 0) break;
   let data: Buffer = pending === null
    ? readBuf.subarray(0, n)
    : Buffer.concat([pending, readBuf.subarray(0, n)], pending.length + n);
   pending = null;

   if (oversizedLineInProgress) {
    const nl = data.indexOf(10);
    if (nl === -1) {
     writeChunk(data);
     continue;
    }
    writeChunk(data.subarray(0, nl + 1));
    closeSeg();
    oversizedLineInProgress = false;
    data = data.subarray(nl + 1);
    if (data.length === 0) continue;
   }

   while (data.length > 0) {
    const avail = maxBytes - segBytes;
    if (avail <= 0) {
     closeSeg();
     continue;
    }
    if (data.length <= avail) {
     const lastNl = data.lastIndexOf(10);
     if (lastNl >= 0) {
      writeChunk(data.subarray(0, lastNl + 1));
      if (lastNl + 1 < data.length) {
       pending = Buffer.from(data.subarray(lastNl + 1));
      }
     } else {
      pending = Buffer.from(data);
     }
     break;
    }
    const cut = avail > 0 ? data.lastIndexOf(10, avail - 1) : -1;
    if (cut >= 0) {
     writeChunk(data.subarray(0, cut + 1));
     closeSeg();
     data = data.subarray(cut + 1);
     continue;
    }
    if (segBytes > 0) {
     closeSeg();
     continue;
    }
    const firstNl = data.indexOf(10);
    if (firstNl >= 0) {
     writeChunk(data.subarray(0, firstNl + 1));
     closeSeg();
     data = data.subarray(firstNl + 1);
     continue;
    }
    writeChunk(data);
    oversizedLineInProgress = true;
    break;
   }
  }
  if (pending !== null && pending.length > 0) {
   if (segBytes > 0 && segBytes + pending.length > maxBytes) closeSeg();
   writeChunk(pending);
  }
  closeSeg();
 } finally {
  closeSeg();
  closeSync(fd);
 }
}

function rotateLocked(home: string, dir: string, projectKey: string, maxBytes: number, maxFiles: number): void {
 const path = join(dir, `${projectKey}.jsonl`);
 const keepRotated = Math.max(0, maxFiles - 1);
 let activeStat;
 try {
  activeStat = lstatSync(path);
 } catch (e) {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") return;
 }
 if (activeStat && (activeStat.isSymbolicLink() || !activeStat.isFile())) return;

 const existingRotated = listProjectLogSegments(dir, projectKey).filter((s) => s.parsed.rotated);
 const excessCount = Math.max(0, existingRotated.length - keepRotated);
 const extracted: TombstoneEntry[] = [];
 if (activeStat && activeStat.size > 0) {
  extracted.push(...scanVerdictRows(path, projectKey));
 }
 for (let i = 0; i < excessCount; i++) {
  extracted.push(...scanVerdictRows(join(dir, existingRotated[i]!.name), projectKey));
 }
 const persistOk = mergeTombstones(home, extracted);

 if (activeStat && activeStat.size > 0) {
  const nextStamp = createStampGenerator(dir, projectKey);
  if (activeStat.size <= maxBytes) {
   const segPath = join(dir, `${projectKey}.${nextStamp()}.jsonl`);
   renameWithRetry(path, segPath);
   createFreshActiveLog(path);
  } else {
   const tmpSplit = join(dir, `${projectKey}.${process.pid}.${randomUUID()}.splitting`);
   renameWithRetry(path, tmpSplit);
   createFreshActiveLog(path);
   try {
    splitStreamToSegments(tmpSplit, dir, projectKey, maxBytes, nextStamp);
    rmSync(tmpSplit, { force: true });
   } catch (e) {
    // Keep tmpSplit if splitting failed so no data is lost
    throw e;
   }
  }
 }

 const rotatedNow = listProjectLogSegments(dir, projectKey).filter((s) => s.parsed.rotated);
 const toPrune = Math.max(0, rotatedNow.length - keepRotated);
 for (let i = 0; i < toPrune; i++) {
  const segPath = join(dir, rotatedNow[i]!.name);
  let segStat;
  try { segStat = lstatSync(segPath); } catch { continue; }
  if (segStat.isSymbolicLink() || !segStat.isFile()) continue;
  const segVerdicts = scanVerdictRows(segPath, projectKey);
  if (segVerdicts.length > 0 && (!persistOk || !mergeTombstones(home, segVerdicts))) {
   continue; // NEVER delete a verdict-bearing segment if tombstones.json cannot be persisted
  }
  try { rmSync(segPath, { force: true }); } catch { }
 }
}

/** Append-only JSONL log per project with chronological rotation. `read()` tolerates malformed lines (power loss mid-write). */
export interface ReflexLogHandle {
 append(row: LogRow): void;
 read(): LogRow[];
 rotate(): void;
 path: string;
}

function isValidProjectKey(projectKey: string): boolean {
 if (!projectKey || projectKey === "." || projectKey === ".." || projectKey.startsWith(".")) return false;
 if (projectKey.includes("\0") || projectKey.includes("/") || projectKey.includes("\\")) return false;
 return true;
}

const NOOP_LOG_HANDLE: ReflexLogHandle = {
 append() {},
 read: () => [],
 rotate() {},
 path: "",
};

/** Append-only JSONL log per project. `read()` tolerates malformed lines (power loss mid-write). */
export function openLog(home: string, projectKey: string, opts?: OpenLogOptions): ReflexLogHandle {
 if (!isValidProjectKey(projectKey)) return NOOP_LOG_HANDLE;
 const dir = join(home, "log");
 const path = join(dir, `${projectKey}.jsonl`);
 if (dirname(resolve(path)) !== resolve(dir)) return NOOP_LOG_HANDLE;
 const maxBytes = opts?.maxBytes === Infinity
  ? Infinity
  : typeof opts?.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes >= 1
   ? Math.floor(opts.maxBytes)
   : MAX_LOG_BYTES;
 const maxFiles = typeof opts?.maxFiles === "number" && Number.isInteger(opts.maxFiles) && opts.maxFiles >= 1
  ? opts.maxFiles
  : MAX_LOG_FILES;
 mkdirSync(dir, { recursive: true });
 const rotateLock = join(dir, `${projectKey}.rotate.lock`);
 if (!existsSync(path)) {
  // best-effort owner-only modes at creation (POSIX; Windows ACLs are not covered).
  // Not retroactive: pre-existing files and directories keep their current modes.
  try {
   chmodSync(dir, 0o700);
   // "wx" is exclusive: a concurrent writer that created the file between the existence
   // check and here keeps its bytes — this opener never truncates a log it did not create
   // (EEXIST falls through to the catch below).
   writeFileSync(path, "", { flag: "wx", mode: 0o600 });
   chmodSync(path, 0o600);
  } catch {
   // lost the create race, or mode-setting failed: hardening, not a precondition
  }
 }
 return {
  path,
  append(row: LogRow): void {
   const scrubbed = scrubRow(row);
   const capped = capFields(scrubbed, row); // capRow would scrub a second time
   let serialized: LogRow;
   if (row.kind === "stop") { // the tail cap and `sourceTruncated` replace the shared head-cap metadata
    serialized = { ...capped, truncated: undefined } as LogRow;
   } else {
    const truncated: LogTruncation = { ...row.truncated };
    for (const field of ["text", "command", "path", "call", "session", "snippet", "reason"] as const) {
     const value = (scrubbed as unknown as Record<string, unknown>)[field];
     if (typeof value === "string" && value.length > CAP) truncated[field] = { originalLength: value.length, omittedChars: value.length - CAP };
    }
    serialized = Object.keys(truncated).length ? { ...capped, truncated } : capped;
   }
   const line = `${JSON.stringify(serialized)}\n`;
   const lineBytes = Buffer.byteLength(line, "utf8");

   let st;
   try { st = lstatSync(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return;
   }
   if (st && (st.isSymbolicLink() || !st.isFile())) return;

   const needsRotate = st !== undefined && st.size > 0 && (st.size >= maxBytes || st.size + lineBytes > maxBytes);
   if (needsRotate || row.kind === "verdict") {
    try {
     withDirLock(rotateLock, () => {
      let cur;
      try { cur = lstatSync(path); } catch (e) {
       if ((e as NodeJS.ErrnoException).code !== "ENOENT") return;
      }
      if (cur && (cur.isSymbolicLink() || !cur.isFile())) return;
      if (cur && cur.size > 0 && (cur.size >= maxBytes || cur.size + lineBytes > maxBytes)) {
       try { rotateLocked(home, dir, projectKey, maxBytes, maxFiles); } catch { }
      }
      if (!existsSync(path)) createFreshActiveLog(path);
      appendFileSync(path, line, { mode: 0o600 });
      if (serialized.kind === "verdict" && tombstonesExists(home)) {
       mergeTombstones(home, [toTombstoneEntry(serialized, projectKey)]);
      }
     });
    } catch {
     // If lock cannot be acquired, still try appending to active log without throwing
     try {
      let cur;
      try { cur = lstatSync(path); } catch { }
      if (!cur || (!cur.isSymbolicLink() && cur.isFile())) {
       appendFileSync(path, line, { mode: 0o600 });
       if (serialized.kind === "verdict" && tombstonesExists(home)) {
        mergeTombstones(home, [toTombstoneEntry(serialized, projectKey)]);
       }
      }
     } catch { }
    }
    return;
   }

   try {
    appendFileSync(path, line, { mode: 0o600 });
   } catch {
    // non-throwing runtime handle
   }
  },
  read(): LogRow[] {
   const res = readProjectLogs(home, projectKey);
   if (res.err) throw new Error(res.err); // incomplete evidence must not look like idle history
   return res.rows;
  },
  rotate(): void {
   try {
    withDirLock(rotateLock, () => {
     rotateLocked(home, dir, projectKey, maxBytes, maxFiles);
    });
   } catch {
    // non-throwing runtime handle
   }
  },
 };
}

export function readProjectLogs(home: string, projectKey: string): { rows: LogRow[]; hasFiles: boolean; err?: string; tombstoneError?: string } {
 const dir = join(home, "log");
 const rows: LogRow[] = [];
 let hasFiles = false;
 let dirStat;
 try {
  dirStat = lstatSync(dir);
 } catch (e) {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
   return { rows, hasFiles: false, err: "project log directory is unreadable" };
  }
 }
 if (dirStat) {
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
   return { rows, hasFiles: false, err: "project log directory is not a real directory" };
  }
  let segments: LogSegment[];
  try {
   segments = listProjectLogSegments(dir, projectKey);
  } catch {
   return { rows, hasFiles: false, err: "project log directory is unreadable" };
  }
  hasFiles = segments.length > 0;
  for (const seg of segments) {
   const segPath = join(dir, seg.name);
   let st;
   try { st = lstatSync(segPath); } catch { continue; }
   if (st.isSymbolicLink() || !st.isFile()) return { rows, hasFiles, err: "not a regular project log" };
   const read = readRowsBounded(segPath);
   if (read.err) return { rows, hasFiles, err: read.err };
   rows.push(...read.rows);
  }
 }
 const tomb = loadTombstones(home);
 if (tomb.error) {
  return { rows, hasFiles, tombstoneError: tomb.error };
 }
 const seen = new Set<string>();
 for (const r of rows) {
  if (r.kind !== "verdict") continue;
  seen.add(tombstoneDedupeKey(projectKey, r.identity, r.root));
 }
 for (const entry of tomb.index.tombstones) {
  if (entry.project !== projectKey) continue;
  const k = tombstoneDedupeKey(entry.project, entry.identity, entry.root);
  if (seen.has(k)) continue;
  seen.add(k);
  rows.push({
   ts: entry.ts,
   kind: "verdict",
   reflex: entry.reflex,
   hash: entry.hash,
   identity: entry.identity,
   reason: entry.reason,
   ...(entry.session !== undefined ? { session: entry.session } : {}),
   ...(entry.root !== undefined ? { root: entry.root } : {}),
  });
 }
 return { rows, hasFiles };
}

/** Throws unless `row` is a well-formed log row; the pool's strictness, shared by full and incremental reads. */
export function checkRow(row: LogRow): void {
 if (!row || !Number.isFinite(row.ts) || typeof row.kind !== "string") throw new Error("invalid log row");
 if (!Object.hasOwn(KINDS, row.kind)) throw new Error(`unknown kind "${row.kind}"`); // a version-skew kind (e.g. stop/end on an older runtime) is obvious from the notice
 if (row.kind === "prompt" && typeof row.text !== "string") throw new Error("invalid prompt");
 if (row.kind === "stop" && (typeof row.text !== "string" || typeof row.sourceTruncated !== "boolean")) throw new Error("invalid stop");
 if (row.kind === "end" && typeof row.session !== "string") throw new Error("invalid end");
 if (row.kind === "end") {
  for (const key of ["tokens_in", "tokens_out", "cost_usd", "elapsed_ms"] as const) {
   if (Object.hasOwn(row, key) && !validUsageNumber(row[key], key !== "cost_usd")) throw new Error("invalid end usage");
  }
  if (Object.hasOwn(row, "model") && !validModel(row.model)) throw new Error("invalid end model");
  if (Object.hasOwn(row, "cost_basis") && (!validCostBasis(row.cost_basis) || !validUsageNumber(row.cost_usd, false))) throw new Error("invalid end cost basis");
 }
 if ((row.kind === "tool" || row.kind === "result") && typeof row.tool !== "string") throw new Error("invalid tool");
 if (row.kind === "tool" && ((row.command !== undefined && typeof row.command !== "string") ||
  (row.path !== undefined && typeof row.path !== "string") ||
  (row.args !== undefined && (!Array.isArray(row.args) || row.args.some((arg) => typeof arg !== "string"))))) throw new Error("invalid tool fields");
 if (row.kind === "result" && (typeof row.text !== "string" || typeof row.error !== "boolean")) throw new Error("invalid result");
 if (row.kind === "prompt" || row.kind === "tool" || row.kind === "result" || row.kind === "stop") {
  if (row.judges !== undefined && (!Array.isArray(row.judges) || row.judges.length > 40 || !row.judges.every(validJudge))) throw new Error("invalid judges");
  if (row.judges_truncated !== undefined && typeof row.judges_truncated !== "boolean") throw new Error("invalid judges truncation");
  if (row.forecast_checks !== undefined && (!Array.isArray(row.forecast_checks) || row.forecast_checks.length > 40 || !row.forecast_checks.every(validForecast))) throw new Error("invalid forecast checks");
 }
 if (row.kind === "fired" && (typeof row.hash !== "string" || typeof row.snippet !== "string")) throw new Error("invalid fire");
 if (row.kind === "verdict" && typeof row.identity !== "string") throw new Error("invalid verdict");
 if (WORK_KINDS.has(row.kind) && !validWorkFields(row as { thread?: unknown; task?: unknown })) throw new Error("invalid work fields");
 if (WORK_KINDS.has(row.kind)) {
  const id = row as { agent?: unknown; parent?: unknown };
  const fields = agentFields(id.agent, id.parent);
  // agentFields drops an invalid `agent` (with any `parent`) and a `parent` beside no valid agent: any present field it does not echo back is invalid
  if ((id.agent !== undefined || id.parent !== undefined) && (fields.agent !== id.agent || fields.parent !== id.parent)) throw new Error("invalid agent fields");
 }
 if ("call" in row && row.call !== undefined && typeof row.call !== "string") throw new Error("invalid invocation");
 if ("root" in row && row.root !== undefined && typeof row.root !== "string") throw new Error("invalid root");
}

/** Parse one pool log line for the strict readers: every parse failure is reported as `malformed JSON`, whatever the engine calls it. */
const parseRow = (text: string): LogRow => {
 try { return JSON.parse(text) as LogRow; } catch { throw new Error("malformed JSON"); }
};

/** A rejected row's notice: the 1-based line, plus the reason in parens unless it is the generic `invalid log row` itself. */
const rowError = (name: string, line: number, e: unknown): string => {
 const reason = e instanceof Error ? e.message : "invalid log row";
 return `${name}:${line}: invalid log row${reason === "invalid log row" ? "" : ` (${reason})`}`;
};

const MAX_POOL_FILE = 64 * 1024 * 1024;
const MAX_POOL = 256 * 1024 * 1024;
const PREFIX_WINDOW = 4096;
// Delivery-time verdict reads (poolVerdicts) never refuse a log for its size: the read buffers
// are chunked, though retained verdict identities still grow with the pool's distinct identities.
// One log line beyond MAX_VERDICT_LINE is corruption (writer rows are a few KB), not growth,
// and fails closed like an invalid row.
const VERDICT_CHUNK = 1024 * 1024;
const MAX_VERDICT_LINE = 4 * 1024 * 1024;
/** One bounded probe of a log head; probe bytes are not counted as incremental parsed bytes. */
const headHash = (path: string, length: number): string => {
 const buf = Buffer.allocUnsafe(length);
 const fd = openSync(path, "r");
 try { readSync(fd, buf, 0, length, 0); } finally { closeSync(fd); }
 return createHash("sha256").update(buf).digest("hex");
};

/**
 * In-memory evidence from every project log, never copied back to disk. Any error makes
 * the pool incomplete: callers must not publish or judge harness rules from partial evidence.
 * These byte caps bound this materialized read only (mining, review, dashboards); delivery-time
 * verdict reading ({@link poolVerdicts}) shares the corruption and I/O strictness but no cap,
 * so harness delivery never depends on this materialization succeeding.
 * `logDir` defaults to `<home>/log`; headroom passes `--log` through it.
 */
export function readPool(home: string, logDir = join(home, "log")): { rows: LogRow[]; projects: number; errors: string[] } {
 const out = { rows: [] as LogRow[], projects: 0, errors: [] as string[] };
 const dir = logDir;
 const isDefaultLogDir = normalizeRoot(resolve(dir)) === normalizeRoot(resolve(join(home, "log")));
 let groups = new Map<string, LogSegment[]>();
 try {
  const st = lstatSync(dir); // lstat: a broken symlink is an impostor, not an absent pool
  if (st.isSymbolicLink() || !st.isDirectory()) {
   out.errors.push("project log directory is not a real directory");
   return out;
  }
  groups = groupLogSegments(dir);
 } catch (e) {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
   out.errors.push("project log directory is unreadable");
   return out;
  }
 }
 let bytes = 0;
 const keys = [...groups.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
 for (const key of keys) {
  const segments = groups.get(key)!;
  out.projects++;
  let legacy = 0;
  for (const seg of segments) {
   const name = seg.name;
   const path = join(dir, name);
   let failedSegment = false;
   try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error("not a regular project log");
    if (st.size > MAX_POOL_FILE) throw new Error("project log exceeds 64 MiB");
    const remaining = MAX_POOL - bytes;
    const read = readBounded(path, Math.min(MAX_POOL_FILE, remaining));
    bytes += read.bytes;
    if (read.err) throw new Error(bytes > MAX_POOL ? "pooled project logs exceed 256 MiB" : read.err);
    const text = read.content!.toString("utf8");
    let lineNumber = 0;
    for (const line of text.split("\n")) {
     lineNumber++;
     if (!line.trim()) continue;
     try {
      const row = parseRow(line);
      checkRow(row);
      if (row.kind === "session") { legacy++; out.rows.push(row); continue; }
      if (row.kind === "override") { out.rows.push(row); continue; }
      if (row.session !== undefined && typeof row.session !== "string") throw new Error("invalid session");
      // JSON tagging prevents an explicit writer called "legacy:0" colliding with legacy rows.
      const session = `${key}\u0000${JSON.stringify(row.session === undefined ? ["legacy", legacy] : ["writer", row.session])}`;
      out.rows.push({ ...row, session });
     } catch (e) {
      out.errors.push(rowError(name, lineNumber, e));
      failedSegment = true;
      break; // one bad row already makes this file unusable for harness decisions
     }
    }
   } catch (e) {
    out.errors.push(`${name}: ${e instanceof Error ? e.message : "unreadable project log"}`);
    failedSegment = true;
   }
   if (bytes > MAX_POOL || failedSegment) break;
  }
  if (bytes > MAX_POOL) break; // aggregate sentinel consumed; do not read further files
 }
 if (isDefaultLogDir) {
  const tomb = loadTombstones(home);
  if (tomb.error) {
   out.errors.push(tomb.error);
  } else if (tomb.index.tombstones.length > 0) {
   const seenVerdicts = new Set<string>();
   for (const r of out.rows) {
    if (r.kind !== "verdict") continue;
    const sep = typeof r.session === "string" ? r.session.indexOf("\u0000") : -1;
    const proj = sep >= 0 ? r.session!.slice(0, sep) : "";
    seenVerdicts.add(tombstoneDedupeKey(proj, r.identity, r.root));
   }
   for (const entry of tomb.index.tombstones) {
    const k = tombstoneDedupeKey(entry.project, entry.identity, entry.root);
    if (seenVerdicts.has(k)) continue;
    seenVerdicts.add(k);
    const session = `${entry.project}\u0000${JSON.stringify(entry.session === undefined ? ["legacy", 0] : ["writer", entry.session])}`;
    out.rows.push({
     ts: entry.ts,
     kind: "verdict",
     reflex: entry.reflex,
     hash: entry.hash,
     identity: entry.identity,
     reason: entry.reason,
     session,
     ...(entry.root !== undefined ? { root: entry.root } : {}),
    });
   }
  }
 }
 return out;
}

/**
 * Streaming row read for cross-project learning evidence (§10.4): the verdict reader's
 * chunked discipline and corruption bound without its cursor — 1 MiB reads, one line
 * beyond `MAX_VERDICT_LINE` fails closed instead of being materialized. Row parsing stays
 * as lenient as `openLog().read()` (torn lines from a crash mid-append are skipped); a
 * naturally growing log is never refused for its whole size, so evidence stays complete.
 */
export function readRowsBounded(path: string): { rows: LogRow[]; err?: string } {
 const rows: LogRow[] = [];
 let fd: number | undefined;
 try {
  fd = openSync(path, "r");
  const buf = Buffer.allocUnsafe(VERDICT_CHUNK);
  let pending: Buffer | null = null; // bytes after the last newline, carried across chunks
  const tooLong = { rows, err: `log line exceeds ${MAX_VERDICT_LINE} bytes` };
  const parse = (text: string): void => {
   try {
    const row = JSON.parse(text) as LogRow;
    if ("judges" in row || "judges_truncated" in row || "forecast_checks" in row) checkRow(row);
    if (typeof row?.ts === "number" && typeof row?.kind === "string" && KINDS[row.kind]) rows.push(row);
   } catch {
    // torn/truncated line from a crash mid-append: skip, keep the rest
   }
  };
  for (; ;) {
   const n = readSync(fd, buf, 0, buf.length, null);
   if (n === 0) break;
   const data: Buffer = pending === null ? buf.subarray(0, n) : Buffer.concat([pending, buf.subarray(0, n)], pending.length + n);
   let start = 0; // first byte of the next line; 0 includes a carried pending prefix
   let nl = data.indexOf(10, start);
   // slicing at a newline is always a UTF-8 character boundary: no continuation byte is 0x0A
   if (nl === -1) {
    // measure like a terminated line (content + newline): a pending line already at the
    // bound must fail closed now, not only once its newline arrives
    if (data.length + 1 > MAX_VERDICT_LINE) return tooLong;
    pending = pending === null ? Buffer.from(data) : data; // only the scratch view needs copying
    continue;
   }
   while (nl !== -1) {
    // the bound is per line (pending prefix through this newline), never the whole block
    if (nl + 1 - start > MAX_VERDICT_LINE) return tooLong;
    if (nl > start) parse(data.subarray(start, nl).toString("utf8").trim());
    start = nl + 1;
    nl = data.indexOf(10, start);
   }
   if (start === data.length) pending = null;
   else pending = pending === null ? Buffer.from(data.subarray(start)) : data.subarray(start); // concat owns its bytes
  }
  if (pending !== null) {
   // unterminated final line: a write in progress, still evidence once parseable
   if (pending.length + 1 > MAX_VERDICT_LINE) return tooLong;
   parse(pending.toString("utf8").trim());
  }
  return { rows };
 } catch (e) {
  return { rows, err: e instanceof Error ? e.message : "unreadable project log" };
 } finally {
  if (fd !== undefined) closeSync(fd);
 }
}

/** Per-log read position for {@link poolVerdicts}; keep one per process and pass it to every call. */
export type VerdictCursor = Map<string, { ino: number; birth: number; offset: number; lines: number; identities: Set<string>; error?: string; errorSize?: number; errorMtime?: number; mtime: number | null; prefix: string | null; window: number }>;

/**
 * Verdict identities across every project log, read incrementally: only bytes appended since the
 * cursor's last call are parsed, so delivery-time freshness costs a `stat` plus one bounded
 * prefix probe per log instead of the whole pool (#57: re-reading 42 MB took ~230 ms per tool
 * event); probe bytes are not counted in `bytesRead`, which stays "incremental parsed bytes".
 * Unlike {@link readPool} nothing is materialized here — only verdict identities are kept — so
 * no per-file or aggregate byte cap applies: a naturally growing append-only log never disables
 * delivery, and a process's first call re-scans existing bytes once in chunks of
 * `VERDICT_CHUNK` (bounded-size read buffers; it retains distinct verdict identities rather
 * than all rows). Corruption and I/O
 * still fail closed exactly like the full pool: an invalid row, a non-regular file, an
 * unreadable log, or one line longer than `MAX_VERDICT_LINE` makes the pool incomplete.
 * `logDir` defaults to `<home>/log`, the same override as `readPool`.
 * A shrunk, replaced or in-place-rewritten log is re-read from the start: the cursor stores
 * the mtime observed while its offset last advanced (a no-growth mtime change is a rewrite)
 * and a sha256 of the first min(offset, 4 KiB) consumed bytes (a changed
 * head is a rewrite, grown or not). A rewrite that keeps its inode, preserves those first 4 KiB
 * byte-for-byte and regrows past the old offset is indistinguishable from an append without a
 * full re-read; accepted ceiling. A removed log forgets its verdicts; an unterminated final
 * line is a write in progress and waits for the next call.
 */
export function poolVerdicts(home: string, cursor: VerdictCursor, logDir = join(home, "log")): { identities: Set<string>; errors: string[]; bytesRead: number } {
 const out = { identities: new Set<string>(), errors: [] as string[], bytesRead: 0 };
 const dir = logDir;
 const isDefaultLogDir = normalizeRoot(resolve(dir)) === normalizeRoot(resolve(join(home, "log")));
 let names: string[] = [];
 try {
  const st = lstatSync(dir); // lstat: a broken symlink is an impostor, not an absent pool
  if (st.isSymbolicLink() || !st.isDirectory()) {
   cursor.clear();
   out.errors.push("project log directory is not a real directory");
   return out;
  }
  names = readdirSync(dir).filter((name) => parseLogFilename(name) !== undefined).sort();
 } catch (e) {
  cursor.clear();
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
   out.errors.push("project log directory is unreadable");
   return out;
  }
 }
 for (const name of cursor.keys()) if (!names.includes(name)) cursor.delete(name);
 let scratch: Buffer | undefined;
 for (const name of names) {
  const path = join(dir, name);
  try {
   const st = lstatSync(path);
   if (!st.isFile() || st.isSymbolicLink()) throw new Error("not a regular project log");
   let entry = cursor.get(name);
   // birthtime is 0 on Linux, so replace/shrink alone is not enough: the stored mtime
   // (no-growth change) and the 4 KiB prefix fingerprint catch in-place rewrites
   if (!entry || entry.ino !== st.ino || entry.birth !== st.birthtimeMs || st.size < entry.offset
    || (entry.error !== undefined // error implies errorSize/errorMtime: assigned with it. A
     // rewrite (shrink or same-size replacement) clears a sticky error even at offset 0; pure
     // growth keeps it sticky, so an append-only writer never pays a full re-read per event while
     // corrupt. Ceiling: an in-place rewrite of a corrupt log to a LARGER size never clears the
     // error (recovery: shrink, same-size rewrite, removal, or a fresh cursor).
     && (st.size < entry.errorSize! || (st.size === entry.errorSize! && st.mtimeMs !== entry.errorMtime!)))
    || (entry.offset > 0 && (headHash(path, Math.min(entry.offset, PREFIX_WINDOW)) !== entry.prefix
     || (st.size === entry.offset && st.mtimeMs !== entry.mtime)))) {
    entry = { ino: st.ino, birth: st.birthtimeMs, offset: 0, lines: 0, identities: new Set(), mtime: null, prefix: null, window: 0 };
    cursor.set(name, entry);
   }
   if (entry.error === undefined && st.size > entry.offset) {
    const buf = scratch ??= Buffer.allocUnsafe(VERDICT_CHUNK);
    const fd = openSync(path, "r");
    let pending: Buffer | null = null; // bytes after the last complete line, carried across chunks
    let complete = 0; // bytes through the last complete line in this window
    let windowLines = 0; // complete lines in this window, blank ones included; a line's 1-based number is entry.lines + windowLines
    let eof = false; // short read before the observed size: a partial snapshot is not evidence
    try {
     const logLineTooLong = `${name}: log line exceeds ${MAX_VERDICT_LINE} bytes`;
     for (let pos = entry.offset; pos < st.size;) {
      const n = readSync(fd, buf, 0, Math.min(VERDICT_CHUNK, st.size - pos), pos);
      if (n <= 0) { out.errors.push(`${name}: unexpected end of log`); eof = true; break; }
      out.bytesRead += n;
      pos += n;
      const data: Buffer = pending === null ? buf.subarray(0, n) : Buffer.concat([pending, buf.subarray(0, n)], pending.length + n);
      let start = 0; // first byte of the next line; 0 includes a carried pending prefix
      let nl = data.indexOf(10, start);
      // slicing at a newline is always a UTF-8 character boundary: no continuation byte is 0x0A
      if (nl === -1) {
       // measure like a terminated line (content + newline): a pending line already at the
       // bound must fail closed now, not only once its newline arrives
       if (data.length + 1 > MAX_VERDICT_LINE) { entry.error = logLineTooLong; break; }
       pending = pending === null ? Buffer.from(data) : data; // only the scratch view needs copying
       continue;
      }
      let invalid = false;
      while (nl !== -1) {
       // the line bound is per line (pending prefix through this newline), never the whole block
       if (nl + 1 - start > MAX_VERDICT_LINE) { entry.error = logLineTooLong; invalid = true; break; }
       windowLines++;
       const text = data.subarray(start, nl).toString("utf8");
       if (text.trim()) {
        try {
         const row = parseRow(text);
         checkRow(row);
         if (row.kind === "verdict") entry.identities.add(row.identity);
        } catch (e) {
         entry.error = rowError(name, entry.lines + windowLines, e);
         invalid = true;
         break;
        }
       }
       start = nl + 1;
       nl = data.indexOf(10, start);
      }
      if (invalid) break;
      complete += start;
      if (start === data.length) pending = null;
      else if (pending === null) pending = Buffer.from(data.subarray(start));
      else pending = data.subarray(start); // concat owns its bytes; retain the unconsumed suffix
     }
    } finally { closeSync(fd); }
    if (!eof && entry.error === undefined && complete > 0) {
     entry.offset += complete;
     entry.lines += windowLines;
     entry.mtime = st.mtimeMs; // observed while the offset advanced
     const window = Math.min(entry.offset, PREFIX_WINDOW);
     if (window !== entry.window) {
      entry.prefix = headHash(path, window);
      entry.window = window;
     }
    }
   }
   if (entry.error !== undefined) {
    if (entry.errorSize === undefined) {
     entry.errorSize = st.size; // the state the error was first observed on: only a rewrite may clear it
     entry.errorMtime = st.mtimeMs;
    }
    out.errors.push(entry.error);
   }
   for (const id of entry.identities) out.identities.add(id);
  } catch (e) {
   out.errors.push(`${name}: ${e instanceof Error ? e.message : "unreadable project log"}`);
  }
 }
 if (isDefaultLogDir) {
  const tomb = loadTombstones(home);
  if (tomb.error) out.errors.push(tomb.error);
  else for (const entry of tomb.index.tombstones) out.identities.add(entry.identity);
 }
 return out;
}
