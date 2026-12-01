import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Windows job containment for `runProcess` (smoke-process.mjs). Runs under Bun only (kernel32 through bun:ffi);
 * `runProcess` launches it from Bun or Node parents alike and refuses before any target exists when Bun is missing.
 *
 * Ownership is kernel job membership, never process-table inference:
 *   parent (runProcess) -> SUPERVISOR (outside the job; the only persistent job handle) -> HELPER -> target
 *   - the supervisor creates a uniquely named job (KILL_ON_JOB_CLOSE, no breakaway) and spawns the helper;
 *   - the helper opens the job, assigns ITSELF to it, closes its job handle, reports `joined`, and only then
 *     spawns the target, so the target and every descendant it creates are job members from birth;
 *   - the supervisor settles once, idempotently, on the helper's 'exit' event (never on pipe 'close'), a
 *     parent `terminate` request, parent-pipe EOF, or a join timeout: it reaps the exact helper process FIRST
 *     (an unjoined helper must not join and spawn later), then TerminateJobObject, then requires
 *     ActiveProcesses == 0, and only then reports `empty: true` in the receipt.
 * The receipt is one JSON line on fd 3. No receipt (supervisor killed or hung) is never a verification; the
 * kernel still kills the job when the supervisor's handle closes. Residual, explicit limit: a bootstrap
 * (supervisor or helper) that hangs before the helper joined is bounded by the join timeout while the parent
 * lives; if the parent dies in that window cleanup is requested by pipe EOF but not proven.
 */
export const JOIN_MS = 20_000;
export const REAP_MS = 2_500;
export const ACTIVE_MS = 3_000;
const JOB_PREFIX = "Local\\reflex-smoke-job-";
const JOB_OBJECT_ASSIGN_PROCESS = 0x1;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const JobObjectBasicAccountingInformation = 1;
const JobObjectExtendedLimitInformation = 9;
const ERROR_ALREADY_EXISTS = 183;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * kernel32 job primitives as one unit. All out-buffers are views of one large ArrayBuffer (no GC moves it).
 * `scripted` ({ symbols, ptr }) replaces the real kernel32 so error paths can be tested without a job.
 */
export async function loadKernel(scripted) {
 const { dlopen, FFIType: T, ptr: realPtr } = scripted ? { dlopen: undefined, FFIType: {}, ptr: scripted.ptr } : await import("bun:ffi");
 const ptr = realPtr;
 const k = scripted ? scripted.symbols : dlopen("kernel32.dll", {
  CreateJobObjectW: { args: [T.ptr, T.ptr], returns: T.ptr },
  OpenJobObjectW: { args: [T.u32, T.i32, T.ptr], returns: T.ptr },
  AssignProcessToJobObject: { args: [T.ptr, T.ptr], returns: T.i32 },
  GetCurrentProcess: { args: [], returns: T.ptr },
  SetInformationJobObject: { args: [T.ptr, T.i32, T.ptr, T.u32], returns: T.i32 },
  QueryInformationJobObject: { args: [T.ptr, T.i32, T.ptr, T.u32, T.ptr], returns: T.i32 },
  TerminateJobObject: { args: [T.ptr, T.u32], returns: T.i32 },
  CloseHandle: { args: [T.ptr], returns: T.i32 },
  GetLastError: { args: [], returns: T.u32 },
 }).symbols;
 const buffer = new ArrayBuffer(4096);
 const nameBytes = new Uint8Array(buffer, 0, 512);
 const limits = new Uint8Array(buffer, 512, 144); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (x64); LimitFlags at 16
 const limitsView = new DataView(buffer, 512, 144);
 const accounting = new Uint8Array(buffer, 1024, 48); // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION; ActiveProcesses at 40
 const accountingView = new DataView(buffer, 1024, 48);
 const putName = (name) => {
  nameBytes.fill(0);
  nameBytes.set(Buffer.from(`${name}\0`, "utf16le"));
 };
 return {
  /** Handle of a NEW job that kills its members when the last handle closes; undefined on any failure or name collision. */
  createJob(name) {
   putName(name);
   const job = k.CreateJobObjectW(null, ptr(nameBytes));
   if (!job) return undefined;
   const collided = k.GetLastError() === ERROR_ALREADY_EXISTS;
   limits.fill(0);
   limitsView.setUint32(16, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, true);
   if (collided || !k.SetInformationJobObject(job, JobObjectExtendedLimitInformation, ptr(limits), 144)) {
    k.CloseHandle(job);
    return undefined;
   }
   return job;
  },
  /** Helper side: join the named job as THIS process and drop the handle; `{ ok, error }`. ok means assigned AND the handle closed: a handle that stayed open would defeat KILL_ON_JOB_CLOSE. */
  assignSelf(name) {
   putName(name);
   const job = k.OpenJobObjectW(JOB_OBJECT_ASSIGN_PROCESS, 0, ptr(nameBytes));
   if (!job) return { ok: false, error: k.GetLastError() };
   const assigned = k.AssignProcessToJobObject(job, k.GetCurrentProcess()) !== 0;
   const error = assigned ? 0 : k.GetLastError();
   const closed = k.CloseHandle(job) !== 0;
   return { ok: assigned && closed, error: assigned && !closed ? k.GetLastError() : error };
  },
  terminate: (job) => k.TerminateJobObject(job, 1) !== 0,
  /** ActiveProcesses, or undefined when the query failed (never read as empty). */
  active(job) {
   accounting.fill(0);
   return k.QueryInformationJobObject(job, JobObjectBasicAccountingInformation, ptr(accounting), 48, null) ? accountingView.getUint32(40, true) : undefined;
  },
  close: (job) => void k.CloseHandle(job),
 };
}

/**
 * The supervisor state machine. `startHelper(name, { joined(), failed(message) })` returns
 * `{ exited: Promise<number>, kill() }` (`exited` resolves once, when the exact helper process has exited).
 * Returns `{ request(), done }`; `report(receipt)` is called exactly once with
 * `{ code, empty, error? }`: `empty` is true only when the helper is reaped, the job was terminated and
 * ActiveProcesses read 0.
 */
export function createSupervisor({ kernel, startHelper, report, name, joinMs = JOIN_MS, reapMs = REAP_MS, activeMs = ACTIVE_MS }) {
 const job = kernel.createJob(name);
 if (!job) {
  report({ code: -1, empty: true, error: "windows job could not be created" }); // no helper exists: nothing was launched
  return { request() { }, done: Promise.resolve() };
 }
 let joined = false;
 let failure;
 let exitCode;
 let helperExited = false;
 let settling;
 let resolveDone;
 const done = new Promise((resolve) => (resolveDone = resolve));
 let joinTimer;
 const helper = startHelper(name, {
  joined: () => {
   joined = true;
  },
  failed: (message) => {
   failure ??= message;
  },
 });
 helper.exited.then((code) => {
  helperExited = true;
  exitCode = code;
  request();
 });
 const settle = async () => {
  clearTimeout(joinTimer);
  let reaped = helperExited;
  if (!reaped) {
   helper.kill(); // before anything else: a helper that has not joined must not join and spawn later
   reaped = await Promise.race([helper.exited.then(() => true), sleep(reapMs).then(() => false)]);
  }
  const terminated = kernel.terminate(job);
  const stop = Date.now() + activeMs;
  let active = kernel.active(job);
  while (active !== 0 && active !== undefined && Date.now() < stop) {
   await sleep(25);
   active = kernel.active(job);
  }
  kernel.close(job);
  const empty = reaped && terminated && active === 0;
  if (reaped) await (helper.drain?.() ?? Promise.resolve()); // fd 3 lines (`joined`, `failed:`) may trail the exit event
  const error = failure ?? (joined ? undefined : "windows job helper did not join the job");
  report({ code: error ? -1 : (exitCode ?? -1), empty, ...(error ? { error } : {}) });
  resolveDone();
 };
 const request = () => (settling ??= settle());
 joinTimer = setTimeout(() => {
  if (!joined) {
   failure ??= "windows job helper did not join the job in time";
   request();
  }
 }, joinMs);
 return { request, done };
}

/** Chunk-fed line splitter: `onLine` gets only COMPLETE lines (a line split across chunks is never acted on in pieces); the retained partial line is bounded. */
export function lineReader(onLine) {
 let pending = "";
 return (chunk) => {
  const lines = (pending + chunk).split("\n");
  pending = lines.pop().slice(-4096);
  for (const line of lines) onLine(line);
 };
}

/**
 * Adapts a spawned helper ChildProcess to the supervisor's `{ exited, kill, drain }`. `exited` resolves ONLY on the
 * helper's exit event, or on a spawn error with no process (nothing ever existed); an error from a helper that
 * exists (e.g. a kill that failed) is recorded as a failure but never counts as the helper being reaped.
 */
export function helperHandle(helper, events) {
 const lines = lineReader((line) => {
  if (line === "joined") events.joined();
  else if (line.startsWith("failed:")) events.failed(line.slice(7));
 });
 helper.stdio[3].on("data", lines);
 return {
  exited: new Promise((resolve) => {
   let spawned = false;
   helper.on("spawn", () => {
    spawned = true;
   });
   helper.on("exit", (code) => resolve(code ?? -1));
   helper.on("error", (error) => {
    events.failed(error.message);
    if (!spawned && helper.pid === undefined) resolve(-1);
   });
  }),
  kill: () => void helper.kill("SIGKILL"),
  // the helper's fd 3 is the only pipe it owns (the target gets none), so it closes with the helper; bounded anyway
  drain: () => Promise.race([new Promise((resolve) => (helper.stdio[3].destroyed ? resolve() : helper.stdio[3].on("close", resolve))), sleep(500)]),
 };
}

const writeFd3 = (text) => {
 try {
  writeSync(3, text);
 } catch {
  // the parent is gone
 }
};

function superviseMain(payload) {
 // Cancellation is latched synchronously, before the kernel loads: a terminate request or parent EOF seen
 // early is honored before any helper (hence any target) can be started.
 let cancelled = false;
 let supervisor;
 const cancel = () => {
  cancelled = true;
  supervisor?.request();
 };
 process.stdin.on("data", (chunk) => {
  if (String(chunk).includes("terminate")) cancel();
 });
 process.stdin.on("end", cancel);
 process.stdin.on("error", cancel);
 loadKernel().then((kernel) => {
  if (cancelled) {
   writeFd3(`${JSON.stringify({ ev: "receipt", code: -1, empty: true, error: "cancelled before the job helper was started" })}\n`);
   process.exit(0);
  }
  supervisor = createSupervisor({
   kernel,
   name: `${JOB_PREFIX}${crypto.randomUUID()}`,
   report: (receipt) => {
    writeFd3(`${JSON.stringify({ ev: "receipt", ...receipt })}\n`);
    process.exit(0);
   },
   startHelper: (name, events) => {
    return helperHandle(spawn(process.execPath, [fileURLToPath(import.meta.url), "join", name, payload], { stdio: ["ignore", "inherit", "inherit", "pipe"], windowsHide: true }), events);
   },
  });
 }, (error) => {
  writeFd3(`${JSON.stringify({ ev: "receipt", code: -1, empty: true, error: `windows job kernel unavailable: ${error.message}` })}\n`);
  process.exit(0);
 });
}

async function helperMain(name, payload) {
 const { command, args } = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
 const { ok, error } = (await loadKernel()).assignSelf(name);
 if (!ok) {
  writeFd3(`failed:could not join the job (error ${error})\n`);
  process.exit(71);
 }
 writeFd3("joined\n");
 const target = spawn(command, args, { stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
 target.on("error", (spawnError) => {
  writeFd3(`failed:${spawnError.message}\n`);
  process.exit(127);
 });
 target.on("exit", (code) => process.exit(code ?? 1));
}

if (import.meta.main) {
 const [, , role, a, b] = process.argv;
 if (role === "supervise") superviseMain(a);
 else if (role === "join") helperMain(a, b);
}
