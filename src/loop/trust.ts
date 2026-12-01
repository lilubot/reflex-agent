import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

type Trust = { hashes: Record<string, "allow" | "deny"> };

const trustPath = (home: string): string => join(home, "trust.json");
function ownerNote(lock: string): string {
 const file = join(lock, "owner.json");
 let raw: string;
 try { raw = readFileSync(file, "utf8"); }
 catch { return "owner.json missing or unreadable"; }
 try {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object") return "owner.json malformed";
  const rec = parsed as { pid?: unknown; startedAt?: unknown };
  // Defensive owner facts: booleans and huge integers make the whole note malformed;
  // fractional numbers, strings and negatives are ignored so an independent valid
  // field is still reported.
  const parts: string[] = [];
  for (const key of ["pid", "startedAt"] as const) {
   if (!(key in rec)) continue;
   const value = rec[key];
   if (typeof value === "boolean") return "owner.json malformed";
   if (typeof value === "number") {
    if (!Number.isInteger(value)) continue;
    if (!Number.isSafeInteger(value)) return "owner.json malformed";
    if (value >= 0) parts.push(`${key} ${value}`);
   }
  }
  return parts.length > 0 ? `owner ${parts.join(" ")}` : "owner.json malformed";

 } catch { return "owner.json malformed"; }
}

/** Missing or corrupt trust.json → empty trust (nothing is trusted until the user says so). */
export function loadTrust(home: string): Trust {
 return readTrust(home, false);
}

function readTrust(home: string, strict: boolean): Trust {
 const file = trustPath(home);
 if (!existsSync(file)) return { hashes: {} };
 try {
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!raw || typeof raw !== "object" || !("hashes" in raw) || typeof raw.hashes !== "object" || raw.hashes === null) {
   if (strict) throw new Error("Invalid trust document; refusing to overwrite it");
   return { hashes: {} };
  }
  const hashes: Record<string, "allow" | "deny"> = {};
  for (const [hash, value] of Object.entries(raw.hashes)) {
   if (value === "allow" || value === "deny") hashes[hash] = value;
  }
  return { hashes };
 } catch (e) {
  if (strict) throw e;
  return { hashes: {} };
 }
}

export function isTrusted(trust: Trust, hash: string): boolean {
 return trust.hashes[hash] === "allow";
}

/**
 * Owner-only atomic replace for a home state file: write a 0600 temp file, then rename it
 * into place, retrying while Windows holds a stale handle. A crash mid-write never leaves a
 * truncated file behind — readers see either the old content or the new one.
 */
export function atomicHomeWrite(file: string, content: string): void {
 const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
 const wait = new Int32Array(new SharedArrayBuffer(4));
 try {
  writeFileSync(tmp, content, { mode: 0o600 });
  const deadline = Date.now() + 500;
  for (; ;) {
   try { renameSync(tmp, file); return; }
   catch (e) {
    if (!["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "") || Date.now() >= deadline) throw e;
    Atomics.wait(wait, 0, 0, 10);
   }
  }
 } finally {
  try { rmSync(tmp, { force: true }); } catch { }
 }
}

/** Marks hashes as allowed, preserving existing entries. Temp-file + rename so a crash never truncates trust.json. */
export function trustHashes(home: string, hashes: string[]): void {
 mkdirSync(home, { recursive: true });
 const lock = join(home, "trust.lock");
 const wait = new Int32Array(new SharedArrayBuffer(4));
 const deadline = Date.now() + 2000;
 // Serialize read/merge/replace. Never steal a possibly live writer's lock.
 for (; ;) {
  try { mkdirSync(lock); break; }
  catch (e) {
   const code = (e as NodeJS.ErrnoException).code;
   // Windows reports EPERM (not EEXIST) while a released trust.lock dir is still pending deletion.
   if (code !== "EEXIST" && code !== "EPERM") throw e;
   // ponytail: names recorded owner fields only; a dead pid is not permission to remove the lock
   if (Date.now() >= deadline) throw new Error(`trust.lock held at ${lock} (${ownerNote(lock)}). Inspect owner.json, confirm no live writer, remove only that lock, and retry. See docs/SPEC.md. Locks are never stolen automatically.`);
   Atomics.wait(wait, 0, 0, 10);
  }
 }
 const file = trustPath(home);
 try {
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  const trust = readTrust(home, true);
  for (const hash of hashes) trust.hashes[hash] = "allow";
  atomicHomeWrite(file, `${JSON.stringify(trust, null, 2)}\n`);
 } finally {
  rmSync(lock, { recursive: true });
 }
}
