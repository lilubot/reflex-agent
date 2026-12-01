/**
 * Capture process output and terminate its owned process tree on timeout, output overrun or abort.
 * Windows: contained by a Bun-hosted Job Object supervisor (`smoke-process-job.mjs`), for Bun and Node parents alike.
 * Never rejects; returns within about `timeoutMs` plus one 8 s kill/verify/drain allowance.
 */
export function runProcess(
 command: string,
 args: string[],
 opts: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Per-stream byte budgets (default unbounded). Crossing one stops retention, kills the owned tree and sets `outputLimit`. */
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  discardOutput?: boolean;
  /** Aborting terminates the owned tree like a timeout and resolves `{ aborted: true }`; an already-aborted signal launches nothing. */
  signal?: AbortSignal;
 },
 /** Test seam: replaces `child_process.spawn` (a fake child proves lifecycle transitions without starting a process). */
 launch?: (...args: any[]) => any,
): Promise<{
 code: number;
 stdout: string;
 stderr: string;
 timedOut: boolean;
 /** Windows: true only with the supervisor's job-empty receipt, after a natural exit as well as after a kill. POSIX: after a runner-initiated kill, true only when the process group was observed gone; a run that ends on its own reports true without a group check. False means survivors may remain. */
 cleanupVerified: boolean;
 /** Which stream crossed its byte budget, when one did. */
 outputLimit?: "stdout" | "stderr";
 /** Set on a launch failure (on Windows also when Bun, which hosts the job supervisor, is unavailable: nothing was started; `cleanupVerified` is then true) OR on a process-control failure after the process existed (e.g. a failed kill): that error does not by itself verify cleanup (POSIX: false; Windows: verified only if the supervisor's empty receipt and exit still arrive, with `error` retained). */
 error?: string;
 /** True when `opts.signal` aborted the run: the owned tree was terminated like on a timeout; never a success. */
 aborted?: boolean;
}>;
