import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ProcessResult } from "./types.ts";

export interface RunProcessOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: string | Buffer;
  timeoutMs?: number;
  maxBytes?: number;
  shell?: boolean;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

function buildCleanEnv(env?: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  const source = env ?? process.env;
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function killProcessTree(pid: number | undefined, childKill: (sig?: NodeJS.Signals | number) => boolean): void {
  if (!pid) {
    try {
      childKill("SIGKILL");
    } catch {
      // ignore
    }
    return;
  }
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } catch {
      // fallback below
    }
    try {
      childKill("SIGKILL");
    } catch {
      // ignore
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      childKill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

export async function runProcess(
  cmd: string,
  args: readonly string[],
  opts: RunProcessOptions = {},
): Promise<ProcessResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const env = buildCleanEnv(opts.env);

  return new Promise<ProcessResult>((resolvePromise, rejectPromise) => {
    let settled = false;
    let timedOut = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const child = spawn(cmd, [...args], {
      cwd: opts.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
      ...(opts.shell !== undefined ? { shell: opts.shell } : {}),
    });

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killProcessTree(child.pid, (sig) => child.kill(sig));
          }, timeoutMs)
        : undefined;

    const appendBounded = (chunks: Buffer[], currentBytes: number, chunk: Buffer): number => {
      if (currentBytes >= maxBytes) return currentBytes;
      const remaining = maxBytes - currentBytes;
      if (chunk.length <= remaining) {
        chunks.push(chunk);
        return currentBytes + chunk.length;
      }
      chunks.push(chunk.subarray(0, remaining));
      return maxBytes;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes = appendBounded(stdoutChunks, stdoutBytes, chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes = appendBounded(stderrChunks, stderrBytes, chunk);
    });

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      rejectPromise(err);
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolvePromise({
        status: code ?? (timedOut ? 124 : 1),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
      });
    });

    if (child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE if child closes early
      });
      if (opts.stdin !== undefined) {
        child.stdin.end(opts.stdin);
      } else {
        child.stdin.end();
      }
    }
  });
}

function resolveExecutable(name: string): string {
  if (typeof Bun !== "undefined" && typeof Bun.which === "function") {
    return Bun.which(name) ?? name;
  }
  return name;
}

export async function runNodeBundle(
  repoRoot: string,
  distRelPath: string,
  args: readonly string[],
  opts: RunProcessOptions = {},
): Promise<ProcessResult> {
  const absPath = resolve(repoRoot, distRelPath);
  if (!existsSync(absPath)) {
    throw new Error(`Built bundle not found: ${absPath} (run "pnpm build" first)`);
  }
  const nodeBin = resolveExecutable("node");
  return runProcess(nodeBin, [absPath, ...args], opts);
}

export async function runBunScript(
  repoRoot: string,
  scriptRelPath: string,
  args: readonly string[],
  opts: RunProcessOptions = {},
): Promise<ProcessResult> {
  const absPath = resolve(repoRoot, scriptRelPath);
  if (!existsSync(absPath)) {
    throw new Error(`Script not found: ${absPath}`);
  }
  const bunBin = resolveExecutable("bun");
  return runProcess(bunBin, [absPath, ...args], opts);
}
