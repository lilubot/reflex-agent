// Zero-dependency project, home, and host-directory resolution for the unified Reflex CLI.
// Keeps src/cli/ free of src/hooks/engine.ts, src/claude-code/{cli,hook}.ts, src/codex/index.ts, and src/omp/.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { learnedDirOf, loadReflexes, projectKey } from "../core/index.ts";
import type { LoadResult } from "../core/load.ts";
import { isTrusted, loadConfig, loadTrust } from "../loop/index.ts";
import type { Config, Project } from "../types.ts";

export interface ResolvedProject extends Project {
  root: string;
}

export interface ProjectContext {
  home: string;
  osHome: string;
  project: ResolvedProject;
  config: Config;
  loaded: LoadResult;
}

export interface HostDetection {
  host: "claude-code" | "codex" | "pi" | "omp";
  dir: string;
  detected: boolean;
  local?: boolean;
}

/**
 * Resolve OS home directory, preferring HOME / USERPROFILE over os.homedir()
 * because Bun on POSIX resolves os.homedir() from /etc/passwd rather than env.HOME.
 */
export function resolveOsHome(env: NodeJS.ProcessEnv = process.env): string {
  const candidate =
    process.platform === "win32"
      ? env.USERPROFILE?.trim() || env.HOME?.trim()
      : env.HOME?.trim() || env.USERPROFILE?.trim();
  if (candidate) return resolve(candidate);
  return homedir();
}

/** Resolve REFLEX_HOME (defaults to <osHome>/.reflex). */
export function resolveReflexHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.REFLEX_HOME?.trim();
  return override ? resolve(override) : join(resolveOsHome(env), ".reflex");
}

export function git(args: string[], cwd: string): string | undefined {
  try {
    return (
      execFileSync("git", args, {
        cwd,
        timeout: 5_000,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
        windowsHide: true,
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

export function resolveProject(dir: string): ResolvedProject {
  const abs = resolve(dir);
  const root = git(["rev-parse", "--show-toplevel"], abs) ?? abs;
  const remote = git(["remote", "get-url", "origin"], root);
  const key = projectKey(root, remote);
  return { key, root, ...(remote !== undefined ? { remote } : {}) };
}

export function loadProjectContext(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): ProjectContext {
  const osHome = resolveOsHome(env);
  const home = resolveReflexHome(env);
  const project = resolveProject(dir);
  const config = loadConfig(home);
  const trust = loadTrust(home);
  const loaded = loadReflexes({
    root: project.root,
    home,
    userHome: osHome,
    project,
    learnedDir: learnedDirOf(home, project.key, project.root, config.learnedInRepo),
    isTrusted: (h) => isTrusted(trust, h),
  });
  return { home, osHome, project, config, loaded };
}

/**
 * Locate the built `dist/` directory whether running from `dist/reflex-cli.js` (or split chunk)
 * or directly from TypeScript source in `src/cli/`.
 */
export function distDir(): string {
  let here: string;
  try {
    here = dirname(realpathSync(fileURLToPath(import.meta.url)));
  } catch {
    here = dirname(fileURLToPath(import.meta.url));
  }
  if (
    existsSync(join(here, "hosts.json")) ||
    existsSync(join(here, "reflex-cc.js")) ||
    existsSync(join(here, "reflex-cli.js"))
  ) {
    return here;
  }
  const fromSrc = resolve(here, "..", "..", "dist");
  if (existsSync(fromSrc)) return fromSrc;
  return here;
}

/** Resolve target config/agent directories and auto-detection status for all 4 hosts. */
export function hostDirs(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  local = false,
): Record<"claude-code" | "codex" | "pi" | "omp", HostDetection> {
  const osHome = resolveOsHome(env);
  const absCwd = resolve(cwd);

  const ccOverride = env.CLAUDE_CONFIG_DIR?.trim();
  const ccUserDir = ccOverride ? resolve(ccOverride) : join(osHome, ".claude");
  const ccLocalDir = join(absCwd, ".claude");
  const ccUseLocal = local || (!ccOverride && !existsSync(ccUserDir) && existsSync(join(ccLocalDir, "settings.json")));
  const ccDir = ccUseLocal ? ccLocalDir : ccUserDir;
  const ccDetected = ccUseLocal ? existsSync(ccLocalDir) : existsSync(ccUserDir);

  const codexOverride = env.CODEX_HOME?.trim();
  const codexUserDir = codexOverride ? resolve(codexOverride) : join(osHome, ".codex");
  const codexLocalDir = join(absCwd, ".codex");
  const codexUseLocal = local || (!codexOverride && !existsSync(codexUserDir) && existsSync(join(codexLocalDir, "hooks.json")));
  const codexDir = codexUseLocal ? codexLocalDir : codexUserDir;
  const codexDetected = codexUseLocal ? existsSync(codexLocalDir) : existsSync(codexUserDir);

  const piOverride = env.PI_CODING_AGENT_DIR?.trim();
  const piDir = piOverride ? resolve(piOverride) : join(osHome, ".pi", "agent");
  const piDetected =
    !local &&
    (existsSync(piDir) || (!piOverride && existsSync(join(osHome, ".pi"))));

  const ompOverride = env.OMP_AGENT_DIR?.trim();
  const ompDir = ompOverride ? resolve(ompOverride) : join(osHome, ".omp", "agent");
  const ompDetected =
    !local &&
    (existsSync(ompDir) || (!ompOverride && existsSync(join(osHome, ".omp"))));

  return {
    "claude-code": { host: "claude-code", dir: ccDir, detected: ccDetected, ...(ccUseLocal ? { local: true } : {}) },
    codex: { host: "codex", dir: codexDir, detected: codexDetected, ...(codexUseLocal ? { local: true } : {}) },
    pi: { host: "pi", dir: piDir, detected: piDetected },
    omp: { host: "omp", dir: ompDir, detected: ompDetected },
  };
}
