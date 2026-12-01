import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { lineReader } from "./smoke-process-job.mjs";

/** The Windows job supervisor script and the Bun that runs it (Bun itself when it is the parent; else `bun` from PATH). */
const JOB_SUPERVISOR = fileURLToPath(new URL("./smoke-process-job.mjs", import.meta.url));
const BUN = process.versions.bun ? process.execPath : "bun";

/**
 * One absolute allowance, counted from the moment the runner decides to terminate (timeout, output limit or
 * abort), shared by the kill, its verification and the final pipe drain. A call therefore returns within about
 * `timeoutMs + KILL_GRACE_MS` plus one scheduler tick, whatever the target's descendants do.
 */
const KILL_GRACE_MS = 8_000;
/** Windows: after 'close', how long the receipt on fd 3 may still trail it (Bun's 'close' does not wait for fd 3). */
const RECEIPT_GRACE_MS = 3_000;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const groupAlive = (pgid) => {
 try {
  process.kill(-pgid, 0);
  return true;
 } catch (error) {
  return error?.code === "EPERM";
 }
};

/**
 * Polls until `done()` or `ms` elapses; returns whether it became true. Asynchronous on purpose: the killed leader
 * is this process's child and stays a zombie (its group still "alive") until the event loop reaps it, so a
 * blocking wait here could never observe the group gone.
 */
async function pollUntil(done, ms) {
 const stop = Date.now() + Math.max(0, ms);
 while (!done()) {
  if (Date.now() >= stop) return false;
  await sleep(50);
 }
 return true;
}
/**
 * POSIX: kills the process tree the runner owns and VERIFIES it by observing OS liveness before `deadline`
 * (epoch ms). Returns true only when every owned process is confirmed gone; closing the output pipes
 * proves nothing about that and is never used as evidence. The child leads its own process group
 * (`detached`), and the group outlives the leader's exit, so `kill(-pgid)` reaches a surviving grandchild;
 * liveness is the group's existence. (Windows containment is the job supervisor, `smoke-process-job.mjs`.)
 */
async function terminateTree(child, deadline) {
 const pid = child.pid;
 if (!pid) return true;
 const left = () => deadline - Date.now();
 for (let round = 0; round < 3 && left() > 0; round++) {
  if (!groupAlive(pid)) return true;
  try {
   process.kill(-pid, "SIGKILL");
  } catch (error) {
   if (error?.code === "ESRCH") return true;
   child.kill("SIGKILL");
  }
  if (await pollUntil(() => !groupAlive(pid), Math.min(left(), 1_000))) return true;
 }
 return !groupAlive(pid);
}

/** Byte-accounted, streaming-UTF-8 capture of one pipe (a code point split across chunks decodes intact). */
function capture(maxBytes, discard) {
 const decoder = new StringDecoder("utf8");
 return {
  text: "",
  bytes: 0,
  /** Takes a chunk; true when this chunk crossed `maxBytes` (the excess is dropped, never retained). */
  push(chunk) {
   const before = this.bytes;
   this.bytes += chunk.length;
   const over = this.bytes > maxBytes;
   const kept = over ? chunk.subarray(0, Math.max(0, maxBytes - before)) : chunk;
   if (!discard) this.text += decoder.write(kept);
   return over && before <= maxBytes;
  },
  end() {
   if (!discard) this.text += decoder.end();
   return this.text;
  },
 };
}

/**
 * Capture process output and terminate its owned process tree on timeout, output overrun or abort.
 *
 * Options: `timeoutMs`; `signal` (AbortSignal: aborting terminates the owned tree exactly like a timeout and
 * resolves with `aborted: true`; an already-aborted signal launches nothing); `maxStdoutBytes` /
 * `maxStderrBytes` (default unbounded): the first chunk that crosses a budget stops retention at the
 * budget, kills the owned tree and sets `outputLimit`; `discardOutput`: count bytes (budgets still apply) but
 * retain no text.
 *
 * Resolves, never rejects: `{ code, stdout, stderr, timedOut, cleanupVerified, aborted?, outputLimit?, error? }`.
 * `cleanupVerified`:
 *  - Windows: true only when the supervisor's receipt (`smoke-process-job.mjs`) proves the job empty and the
 *    launcher reaped, after a natural exit as well as after a kill, so no descendant outlives a result reported
 *    verified.
 *  - POSIX: true only when the owned process group is observed gone — after a runner-initiated kill (timeout,
 *    output limit, abort) and after a natural exit alike: the leader ending on its own (pipes closed) still
 *    settles the group first, so a surviving same-group descendant is killed, never reported verified beside.
 * False means survivors may remain or the tree could not be proven gone (the pipes are released and the child
 * is unref'd so the caller can still exit). `error` is set when the process could not be launched (on Windows
 * also when Bun, which hosts the supervisor, is unavailable: nothing is started then, `cleanupVerified` true)
 * or when a process that existed reported a control failure (e.g. a failed kill): that error does not by itself
 * verify cleanup (POSIX: false; Windows: verified only if the supervisor's empty receipt and exit still arrive,
 * with `error` retained).
 * Returns within about `timeoutMs + KILL_GRACE_MS` (on Windows plus at most `RECEIPT_GRACE_MS` for a receipt that
 * trails the close event), even if a descendant survives the kill; a POSIX natural exit settles its group within
 * the same allowance.
 */
export function runProcess(command, args, { cwd, env, timeoutMs, signal, maxStdoutBytes = Infinity, maxStderrBytes = Infinity, discardOutput = false }, launch = spawn) {
 if (signal?.aborted) return Promise.resolve({ code: -1, stdout: "", stderr: "", timedOut: false, aborted: true, cleanupVerified: true });
 return new Promise((resolve) => {
  const windows = process.platform === "win32";
  const child = windows
   ? launch(BUN, [JOB_SUPERVISOR, "supervise", Buffer.from(JSON.stringify({ command, args })).toString("base64")], { cwd, env, stdio: ["pipe", "pipe", "pipe", "pipe"], windowsHide: true })
   : launch(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: true });
  let spawned = false; // the 'spawn' event: a process exists; an 'error' before it is a failed launch, after it is not
  child.on("spawn", () => {
   spawned = true;
  });
  let postSpawnError; // an error from a process that already exists (e.g. a kill that failed): never "nothing to clean up"
  let supervisorExited = false; // the exit EVENT of the exact supervisor process (not pipe close)
  child.on("exit", () => {
   supervisorExited = true;
  });
  const out = capture(maxStdoutBytes, discardOutput);
  const err = capture(maxStderrBytes, discardOutput);
  let timedOut = false;
  let aborted = false;
  let outputLimit;
  let cleanupVerified = !windows; // Windows: only a matching receipt verifies
  let receipt;
  let terminating = false;
  let terminated = false;
  let closed;
  let settled = false;
  let forced;
  let settling; // POSIX natural exit: the group settlement (set once, resolved into finish)
  let fd3Ended = !windows; // Windows: the receipt pipe (fd 3) has ended, so no receipt can still arrive
  let receiptGrace;
  const finish = (result) => {
   if (settled) return;
   settled = true;
   clearTimeout(timer);
   clearTimeout(forced);
   clearTimeout(receiptGrace);
   signal?.removeEventListener("abort", onAbort);
   if (windows && !result.nothingLaunched) cleanupVerified = receipt?.empty === true && supervisorExited;
   else if (postSpawnError !== undefined) cleanupVerified = false; // POSIX: no proof after an error from a live process
   if (!cleanupVerified) {
    // a forced or unverified resolve releases EVERY owned pipe (a referenced pipe keeps the caller alive; unref of the
    // child alone does not unref its stdio); the receipt above was read before, so nothing here can fake a verification
    for (const stream of [child.stdin, child.stdout, child.stderr, child.stdio?.[3]]) {
     stream?.destroy?.();
     stream?.unref?.();
    }
    child.unref();
   }
   const { nothingLaunched: _unused, ...rest } = result;
   resolve({
    stdout: out.end(),
    stderr: err.end(),
    timedOut,
    cleanupVerified,
    ...(aborted ? { aborted: true } : {}),
    ...(outputLimit ? { outputLimit } : {}),
    ...(postSpawnError !== undefined ? { error: postSpawnError } : {}),
    ...rest,
   });
  };
  // Windows: output is final once the supervisor exited, its receipt arrived and the pipes closed (the
  // supervisor settled the job first, so nothing still holds them). Bun emits 'close' when stdin/stdout/stderr
  // close, NOT fd 3, so the receipt line can trail 'close' under load: wait for the receipt or for fd 3 to end,
  // bounded by RECEIPT_GRACE_MS. POSIX: pipes closed AND, when we terminated, the verification finished.
  const tryFinish = () => {
   if (closed === undefined) return;
   if (windows) {
    if (!receipt && !fd3Ended) {
     receiptGrace ??= setTimeout(() => ((fd3Ended = true), tryFinish()), RECEIPT_GRACE_MS);
     return;
    }
    finish(receipt?.error !== undefined ? { code: -1, stderr: `${err.end()}${receipt.error}`, error: receipt.error } : { code: receipt ? receipt.code : closed });
   } else if (terminating) {
    if (terminated) finish({ code: closed }); // kill path: terminateTree already verified
   } else if (settling === undefined) {
    // Natural exit: closing pipes prove nothing about the rest of the owned group (a survivor keeps it
    // alive) — settle and verify before reporting, bounded by the same kill/verify allowance.
    settling = true;
    clearTimeout(timer); // the run ended on its own; the timeout is moot and must not race the settlement
    cleanupVerified = false; // until the settlement says otherwise
    terminateTree(child, Date.now() + KILL_GRACE_MS).then(
     (verified) => { cleanupVerified = verified; finish({ code: closed }); },
     () => { cleanupVerified = false; finish({ code: closed }); },
    );
   }
  };
  const terminate = () => {
   if (terminating || settled) return;
   terminating = true;
   cleanupVerified = false; // until verification says otherwise (also what a forced resolve reports)
   clearTimeout(timer);
   const deadline = Date.now() + KILL_GRACE_MS;
   forced = setTimeout(
    () => {
     if (windows) child.kill("SIGKILL"); // the kernel kills the job when the supervisor's handle closes; unverified
     finish({ code: closed ?? -1 });
    },
    Math.max(0, deadline - Date.now()),
   );
   if (windows) {
    child.stdin.end("terminate\n"); // the supervisor settles the job; the receipt arrives with its exit
    return;
   }
   terminateTree(child, deadline).then(
    (verified) => {
     cleanupVerified = verified;
     terminated = true;
     tryFinish();
    },
    () => {
     terminated = true; // verification itself failed: stays unverified
     tryFinish();
    },
   );
  };
  const onAbort = () => {
   if (receipt || settled) return;
   aborted = true;
   terminate();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
   timedOut = true;
   terminate();
  }, timeoutMs);
  const onData = (name, sink) => (data) => {
   if (sink.push(data) && !terminating) {
    outputLimit = name;
    terminate();
   }
  };
  child.stdout.on("data", onData("stdout", out));
  child.stderr.on("data", onData("stderr", err));
  if (windows) {
   child.stdin.on("error", () => { }); // the supervisor already settled and exited
   child.stdio[3].on(
    "data",
    lineReader((line) => {
     let parsed;
     try {
      parsed = JSON.parse(line);
     } catch {
      return; // not a receipt line
     }
     if (parsed?.ev === "receipt") {
      receipt = parsed;
      tryFinish(); // the receipt may be the last thing 'close' was (not) waiting for
     }
    }),
   );
   const fd3Done = () => ((fd3Ended = true), tryFinish());
   child.stdio[3].on("end", fd3Done);
   child.stdio[3].on("close", fd3Done);
  }
  child.on("error", (error) => {
   if (spawned || child.pid !== undefined) {
    // the process exists: settle through the normal path (receipt and exit on Windows), never the launch-failure shortcut
    postSpawnError ??= error.message;
    terminate();
    return;
   }
   clearTimeout(timer);
   const message = windows ? `windows job supervisor (bun) could not start: ${error.message}` : error.message;
   cleanupVerified = true; // proven before any process existed (no 'spawn', no pid): nothing to clean up
   finish({ code: -1, stderr: `${err.end()}${message}`, error: message, nothingLaunched: true });
  });
  child.on("close", (code) => {
   closed = code ?? -1;
   tryFinish();
  });
 });
}
