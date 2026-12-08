// Zero-dependency project, home, and host-directory resolution for the unified Reflex CLI.
// Keeps src/cli/ free of src/hooks/engine.ts, src/claude-code/{cli,hook}.ts, src/codex/index.ts, and src/omp/.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { learnedDirOf, loadReflexes, projectKey } from "../core/index.ts";
import type { LoadResult } from "../core/load.ts";
import { HOST_REGISTRY, implementedHosts, resolveOsHome } from "../hosts/registry.ts";
import { isTrusted, loadConfig, loadTrust } from "../loop/index.ts";
import type { Config, KnownHostName, Project } from "../types.ts";

export { resolveOsHome };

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
  host: KnownHostName;
  dir: string;
  detected: boolean;
  local?: boolean;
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

/** Resolve target config/agent directories and auto-detection status for all registered hosts. */
export function hostDirs(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  local = false,
): Partial<Record<KnownHostName, HostDetection>> {
  const out: Partial<Record<KnownHostName, HostDetection>> = {};
  for (const host of implementedHosts()) {
    const descriptor = HOST_REGISTRY[host];
    if (!descriptor) continue;
    const detection = descriptor.detect(env, cwd, local);
    out[host] = { host, ...detection };
  }
  return out;
}
