// Zero-dependency hook latency benchmark across subprocess hosts and in-process OpenClaw.
// Measures cold-start (fresh session) and warm (steady-state session) latency inside an isolated temp sandbox.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { runHookInput } from "../src/hooks/engine.ts";
import { openclawDialect } from "../src/openclaw/adapter.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const DIST_HOOK = join(REPO_ROOT, "dist", "reflex-hook.js");
const DIST_CC = join(REPO_ROOT, "dist", "reflex-cc.js");
const SAMPLE_RULE = join(REPO_ROOT, "packs", "git-safety", "block-force-push-main.md");

const BLOCKED_CMD = "git push --force origin main";

interface BenchArgs {
  iterations: number;
  json: boolean;
  nodeBin: string;
}

interface HostBenchRow {
  host: string;
  transport: "subprocess" | "in-process";
  entrypoint: string;
  coldMs: number;
  warmMinMs: number;
  warmP50Ms: number;
  warmP95Ms: number;
  warmMeanMs: number;
  iterations: number;
}

function parseArgs(argv: readonly string[]): BenchArgs {
  let iterations = 20;
  let json = false;
  let nodeBin = "node";

  const parsePositiveInt = (raw: string, flag: string): number => {
    if (!/^\d+$/.test(raw)) {
      throw new Error(`Invalid ${flag} value: ${raw}`);
    }
    const n = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new Error(`Invalid ${flag} value: ${raw}`);
    }
    return n;
  };

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "--json") {
      json = true;
    } else if (tok === "--iterations") {
      const next = argv[++i];
      if (next === undefined || next.startsWith("-")) {
        throw new Error("Missing value for --iterations");
      }
      iterations = parsePositiveInt(next, "--iterations");
    } else if (tok.startsWith("--iterations=")) {
      const val = tok.slice("--iterations=".length);
      if (!val) {
        throw new Error("Missing value for --iterations");
      }
      iterations = parsePositiveInt(val, "--iterations");
    } else if (tok === "--node") {
      const next = argv[++i];
      if (next === undefined || next.trim() === "" || next.startsWith("-")) {
        throw new Error("Missing value for --node");
      }
      nodeBin = next;
    } else if (tok.startsWith("--node=")) {
      const val = tok.slice("--node=".length);
      if (val.trim() === "") {
        throw new Error("Missing value for --node");
      }
      nodeBin = val;
    } else if (tok === "--help" || tok === "-h") {
      console.log("usage: bun scripts/bench-hooks.ts [--iterations <n>] [--node <path>] [--json]");
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${tok}`);
    }
  }
  return { iterations, json, nodeBin };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function formatMs(n: number): string {
  return `${n.toFixed(2)} ms`;
}

function detectNodeVersion(nodeBin: string): string {
  const res = spawnSync(nodeBin, ["-v"], { encoding: "utf8", windowsHide: true });
  if (res.error || res.status !== 0) {
    throw new Error(`Unable to run "${nodeBin} -v": ${res.error?.message ?? res.stderr ?? "non-zero exit"}`);
  }
  return (res.stdout ?? "").trim();
}

function buildIsolatedEnv(sandbox: string, reflexHome: string): NodeJS.ProcessEnv {
  const fakeHome = join(sandbox, "user-home");
  mkdirSync(fakeHome, { recursive: true });
  return {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    REFLEX_HOME: reflexHome,
    CLAUDE_CONFIG_DIR: join(fakeHome, ".claude"),
    CODEX_HOME: join(fakeHome, ".codex"),
    ANTIGRAVITY_CONFIG_DIR: join(fakeHome, ".gemini", "antigravity-cli"),
    HERMES_HOME: join(fakeHome, ".hermes"),
    OPENCLAW_STATE_DIR: join(fakeHome, ".openclaw"),
    OPENCLAW_HOME: fakeHome,
    PI_CODING_AGENT_DIR: join(fakeHome, ".pi"),
    OMP_AGENT_DIR: join(fakeHome, ".omp"),
  };
}

interface SubprocessTarget {
  host: string;
  entrypoint: string;
  scriptPath: string;
  args: string[];
  makePayload: (sessionId: string, cwd: string, callIdx: number) => Record<string, unknown>;
  verifyBlocked: (status: number, stdout: string, stderr: string) => void;
}

function runSubprocessOnce(
  nodeBin: string,
  target: SubprocessTarget,
  cwd: string,
  env: NodeJS.ProcessEnv,
  sessionId: string,
  callIdx: number,
): number {
  const input = JSON.stringify(target.makePayload(sessionId, cwd, callIdx));
  const t0 = performance.now();
  const res = spawnSync(nodeBin, [target.scriptPath, ...target.args], {
    cwd,
    env,
    input,
    encoding: "utf8",
    windowsHide: true,
  });
  const elapsed = performance.now() - t0;
  if (res.error) throw res.error;
  target.verifyBlocked(res.status ?? 1, res.stdout ?? "", res.stderr ?? "");
  return elapsed;
}

function assertReasonText(host: string, text: unknown): void {
  if (typeof text !== "string" || !text.includes("Force-pushing to `main`")) {
    throw new Error(`[${host}] expected force-push block reason, got: ${JSON.stringify(text)}`);
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  for (const required of [DIST_HOOK, DIST_CC, SAMPLE_RULE]) {
    if (!existsSync(required)) {
      throw new Error(`Missing required file: ${required}. Run "pnpm build" first.`);
    }
  }

  const nodeVersion = detectNodeVersion(opts.nodeBin);
  const sandbox = mkdtempSync(join(tmpdir(), "reflex-bench-hooks-"));

  try {
    const reflexHome = join(sandbox, "reflex-home");
    const projDir = join(sandbox, "project");
    mkdirSync(reflexHome, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    writeFileSync(join(projDir, "package.json"), JSON.stringify({ name: "bench-project", private: true }), "utf8");
    copyFileSync(SAMPLE_RULE, join(reflexHome, "block-force-push-main.md"));

    // Initialize an isolated git repo so `git rev-parse --show-toplevel` resolves strictly inside the sandbox.
    spawnSync("git", ["init", "-q"], { cwd: projDir, stdio: "ignore", windowsHide: true });

    const env = buildIsolatedEnv(sandbox, reflexHome);

    const targets: SubprocessTarget[] = [
      {
        host: "claude-code",
        entrypoint: "dist/reflex-cc.js hook PreToolUse",
        scriptPath: DIST_CC,
        args: ["hook", "PreToolUse"],
        makePayload: (sessionId, cwd, i) => ({
          session_id: sessionId,
          cwd,
          tool_name: "Bash",
          tool_input: { command: BLOCKED_CMD },
          tool_use_id: `cc-${i}`,
        }),
        verifyBlocked: (status, stdout) => {
          if (status !== 0) throw new Error(`[claude-code] expected exit 0, got ${status}`);
          const parsed = JSON.parse(stdout) as {
            hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
          };
          if (parsed.hookSpecificOutput?.permissionDecision !== "deny") {
            throw new Error(`[claude-code] expected permissionDecision=deny, got ${stdout}`);
          }
          assertReasonText("claude-code", parsed.hookSpecificOutput.permissionDecisionReason);
        },
      },
      {
        host: "codex",
        entrypoint: "dist/reflex-hook.js --host codex hook PreToolUse",
        scriptPath: DIST_HOOK,
        args: ["--host", "codex", "hook", "PreToolUse"],
        makePayload: (sessionId, cwd, i) => ({
          session_id: sessionId,
          cwd,
          hook_event_name: "PreToolUse",
          tool_name: "exec_command",
          tool_input: { cmd: BLOCKED_CMD },
          tool_use_id: `codex-${i}`,
        }),
        verifyBlocked: (status, _stdout, stderr) => {
          if (status !== 2) throw new Error(`[codex] expected exit 2, got ${status}`);
          assertReasonText("codex", stderr);
        },
      },
      {
        host: "antigravity",
        entrypoint: "dist/reflex-hook.js --host antigravity hook PreToolUse",
        scriptPath: DIST_HOOK,
        args: ["--host", "antigravity", "hook", "PreToolUse"],
        makePayload: (sessionId, cwd, i) => ({
          conversationId: sessionId,
          workspacePaths: [cwd],
          toolCall: { name: "run_command", args: { CommandLine: BLOCKED_CMD } },
          stepIdx: i,
        }),
        verifyBlocked: (status, stdout) => {
          if (status !== 0) throw new Error(`[antigravity] expected exit 0, got ${status}`);
          const parsed = JSON.parse(stdout) as { decision?: string; reason?: string };
          if (parsed.decision !== "deny") {
            throw new Error(`[antigravity] expected decision=deny, got ${stdout}`);
          }
          assertReasonText("antigravity", parsed.reason);
        },
      },
      {
        host: "hermes",
        entrypoint: "dist/reflex-hook.js --host hermes hook pre_tool_call",
        scriptPath: DIST_HOOK,
        args: ["--host", "hermes", "hook", "pre_tool_call"],
        makePayload: (sessionId, cwd, i) => ({
          session_id: sessionId,
          cwd,
          tool_name: "terminal",
          args: { command: BLOCKED_CMD },
          tool_call_id: `hermes-${i}`,
        }),
        verifyBlocked: (status, stdout) => {
          if (status !== 0) throw new Error(`[hermes] expected exit 0, got ${status}`);
          const parsed = JSON.parse(stdout) as { action?: string; message?: string };
          if (parsed.action !== "block") {
            throw new Error(`[hermes] expected action=block, got ${stdout}`);
          }
          assertReasonText("hermes", parsed.message);
        },
      },
    ];

    const rows: HostBenchRow[] = [];

    for (const target of targets) {
      const sessionId = `bench-${target.host}-s1`;
      const coldMs = runSubprocessOnce(opts.nodeBin, target, projDir, env, sessionId, 0);
      const warmSamples: number[] = [];
      for (let i = 1; i <= opts.iterations; i++) {
        warmSamples.push(runSubprocessOnce(opts.nodeBin, target, projDir, env, sessionId, i));
      }
      const sorted = [...warmSamples].sort((a, b) => a - b);
      rows.push({
        host: target.host,
        transport: "subprocess",
        entrypoint: target.entrypoint,
        coldMs: round2(coldMs),
        warmMinMs: round2(sorted[0] ?? 0),
        warmP50Ms: round2(percentile(sorted, 50)),
        warmP95Ms: round2(percentile(sorted, 95)),
        warmMeanMs: round2(mean(sorted)),
        iterations: opts.iterations,
      });
    }

    // OpenClaw in-process via runHookInput() against the exact same sandbox & rule.
    const ocSession = "bench-openclaw-s1";
    const runOpenClawOnce = async (callIdx: number): Promise<number> => {
      const payload = {
        sessionKey: ocSession,
        workspaceDir: projDir,
        toolName: "exec",
        params: { command: BLOCKED_CMD },
        toolCallId: `oc-${callIdx}`,
      };
      const t0 = performance.now();
      const res = await runHookInput(openclawDialect, "before_tool_call", payload, { home: reflexHome });
      const elapsed = performance.now() - t0;
      const out = res.stdout as { block?: boolean; blockReason?: string } | undefined;
      if (res.exitCode !== 0 || out?.block !== true) {
        throw new Error(`[openclaw] expected block=true, got ${JSON.stringify(res)}`);
      }
      assertReasonText("openclaw", out.blockReason);
      return elapsed;
    };

    const ocColdMs = await runOpenClawOnce(0);
    const ocWarmSamples: number[] = [];
    for (let i = 1; i <= opts.iterations; i++) {
      ocWarmSamples.push(await runOpenClawOnce(i));
    }
    const ocSorted = [...ocWarmSamples].sort((a, b) => a - b);
    rows.push({
      host: "openclaw",
      transport: "in-process",
      entrypoint: "runHookInput(openclawDialect, ...)",
      coldMs: round2(ocColdMs),
      warmMinMs: round2(ocSorted[0] ?? 0),
      warmP50Ms: round2(percentile(ocSorted, 50)),
      warmP95Ms: round2(percentile(ocSorted, 95)),
      warmMeanMs: round2(mean(ocSorted)),
      iterations: opts.iterations,
    });

    const subP50s = rows
      .filter((r) => r.transport === "subprocess")
      .map((r) => r.warmP50Ms)
      .sort((a, b) => a - b);
    const medianSubP50 = percentile(subP50s, 50);
    const openclawRow = rows.find((r) => r.host === "openclaw")!;
    const speedup = openclawRow.warmP50Ms > 0 ? round2(medianSubP50 / openclawRow.warmP50Ms) : 0;

    const cpuInfo = cpus()[0]?.model?.trim() || "unknown CPU";
    const report = {
      platform: `${process.platform}/${process.arch}`,
      cpu: `${cpuInfo} (${cpus().length} cores)`,
      nodeVersion,
      bunVersion: typeof Bun !== "undefined" ? Bun.version : undefined,
      rule: "packs/git-safety/block-force-push-main.md",
      command: BLOCKED_CMD,
      iterations: opts.iterations,
      inProcessSpeedupVsSubprocessP50: speedup,
      results: rows,
    };

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    console.log("Reflex Hook Latency Benchmark");
    console.log(
      `Environment: ${report.platform} | Node ${report.nodeVersion}${report.bunVersion ? ` | Bun ${report.bunVersion}` : ""} | ${opts.iterations} warm iterations/host`,
    );
    console.log(`Rule: ${report.rule} (verdict: block on "${BLOCKED_CMD}")\n`);
    console.log("| Host | Transport | Cold (1st call) | Warm min | Warm p50 | Warm p95 | Warm mean |");
    console.log("| --- | --- | ---: | ---: | ---: | ---: | ---: |");
    for (const r of rows) {
      console.log(
        `| \`${r.host}\` | ${r.transport} | ${formatMs(r.coldMs)} | ${formatMs(r.warmMinMs)} | ${formatMs(r.warmP50Ms)} | ${formatMs(r.warmP95Ms)} | ${formatMs(r.warmMeanMs)} |`,
      );
    }
    console.log(
      `\nIn-process OpenClaw warm p50 (${formatMs(openclawRow.warmP50Ms)}) is ~${speedup}x faster than median subprocess warm p50 (${formatMs(medianSubP50)}).`,
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

await main();
