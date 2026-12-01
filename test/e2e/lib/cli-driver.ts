import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { lintText } from "../../../scripts/cc-skill-lint.ts";
import { checkG2Readiness, type G2Readiness } from "../../../scripts/compile/g2-readiness.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");

export interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
  missing?: boolean;
}

export interface CliOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
}

function runBunScript(scriptRelPath: string, args: readonly string[], opts: CliOptions = {}): CliResult {
  const scriptPath = resolve(REPO_ROOT, scriptRelPath);
  if (!existsSync(scriptPath)) {
    return {
      status: 127,
      stdout: "",
      stderr: `missing script: ${scriptRelPath}`,
      missing: true,
    };
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  const res = Bun.spawnSync({
    cmd: [process.execPath, scriptPath, ...args],
    cwd: opts.cwd ?? REPO_ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    status: res.exitCode,
    stdout: Buffer.from(res.stdout).toString("utf8"),
    stderr: Buffer.from(res.stderr).toString("utf8"),
  };
}

export function runFlowCheck(args: readonly string[], opts: CliOptions = {}): CliResult {
  return runBunScript("scripts/flow-check.ts", args, opts);
}

export function runCompileSkill(args: readonly string[], opts: CliOptions = {}): CliResult {
  return runBunScript("scripts/compile-skill.ts", args, opts);
}

export function runCcSkillLint(args: readonly string[], opts: CliOptions = {}): CliResult {
  return runBunScript("scripts/cc-skill-lint.ts", args, opts);
}

export function runFlowReplay(
  flowPath: string,
  resultsDir: string,
  promptPath: string,
  extraArgs: readonly string[] = [],
  opts: CliOptions = {},
): CliResult {
  return runBunScript(
    "scripts/flow-replay.ts",
    [flowPath, resultsDir, "--prompt", promptPath, ...extraArgs],
    opts,
  );
}

export function runFlowTuneSessions(
  sessionsDir: string,
  flowPath: string,
  extraArgs: readonly string[] = [],
  opts: CliOptions = {},
): CliResult {
  return runBunScript(
    "scripts/flow-tune.ts",
    ["--sessions", sessionsDir, "--flow", flowPath, ...extraArgs],
    opts,
  );
}

export function runFlowTunePack(sessionsDir: string, packPath: string): CliResult {
  return runBunScript("scripts/flow-tune.ts", ["--sessions", sessionsDir, "--pack", packPath, "--json"]);
}

export function runFlowReplayOmp(
  flowPath: string,
  sessionsDir: string,
  extraArgs: readonly string[] = [],
  opts: CliOptions = {},
): CliResult {
  return runBunScript(
    "scripts/flow-replay-omp.ts",
    [flowPath, sessionsDir, ...extraArgs],
    opts,
  );
}

export function runRecursiveTune(args: readonly string[], opts: CliOptions = {}): CliResult {
  return runBunScript("scripts/recursive-tune.ts", args, opts);
}

export function runG2ReadinessCheck(input: unknown): G2Readiness {
  return checkG2Readiness(input);
}

export function runSkillLintText(text: string, runnersFrom = text): string[] {
  return lintText(text, runnersFrom);
}

/**
 * Selects the final tuned flow `.md` file from a recursive-tune `--out` directory:
 * 1) a path reported in JSON output / `report.json` (`finalFlow` / `tunedFlow` / `outputFlow` / `flowPath`), else
 * 2) a flow `.md` file matching `basename(originalFlowPath)` or `/final|tuned/i`, else
 * 3) the lexically/numerically last flow `.md` file in `outDir` (e.g., `iter-N.md`).
 */
export function pickTunedFlowPath(
  outDir: string,
  originalFlowPath: string,
  report?: Record<string, unknown>,
): string | undefined {
  const resolveFlowCandidate = (raw: unknown): string | undefined => {
    if (typeof raw !== "string" || !raw.trim()) return undefined;
    const candidate = isAbsolute(raw) ? raw : join(outDir, raw);
    if (!existsSync(candidate) || !candidate.endsWith(".md")) return undefined;
    return /^flow:/m.test(readFileSync(candidate, "utf8")) ? candidate : undefined;
  };

  if (report) {
    for (const key of ["finalFlow", "tunedFlow", "outputFlow", "flowPath"] as const) {
      const hit = resolveFlowCandidate(report[key]);
      if (hit) return hit;
    }
    const iters = Array.isArray(report.iterations) ? report.iterations : undefined;
    const lastIter = iters?.at(-1);
    if (lastIter && typeof lastIter === "object") {
      const rec = lastIter as Record<string, unknown>;
      for (const key of ["finalFlow", "tunedFlow", "outputFlow", "flowPath"] as const) {
        const hit = resolveFlowCandidate(rec[key]);
        if (hit) return hit;
      }
    }
  }

  if (!existsSync(outDir)) return undefined;
  const flowFiles = readdirSync(outDir)
    .filter((f) => f.endsWith(".md") && /^flow:/m.test(readFileSync(join(outDir, f), "utf8")))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (flowFiles.length === 0) return undefined;

  const origBase = basename(originalFlowPath);
  if (flowFiles.includes(origBase)) return join(outDir, origBase);

  const namedTuned = [...flowFiles].reverse().find((f) => /(?:final|tuned)/i.test(f));
  if (namedTuned) return join(outDir, namedTuned);

  return join(outDir, flowFiles.at(-1)!);
}
