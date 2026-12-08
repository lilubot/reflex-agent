// Home-trusted HostProvider module loader and bounded exec helper for hook-engine hosts (SPEC §12.2, §17.1).
// Zero runtime dependencies: Node builtins only. Never reads provider paths from repo-local `.reflex/` files.
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_PROVIDER_TIMEOUT_MS, runBounded } from "../runtime/providers.ts";
import type { HostExecResult, HostProvider, HostProviderContext } from "../types.ts";
import { reflexHome } from "./constants.ts";

export const MAX_PROVIDER_MODULES = 16;
export const MIN_PROVIDER_TIMEOUT_MS = 100;
export const MAX_PROVIDER_TIMEOUT_MS = 15_000;

export interface HookProviderConfig {
  readonly modules: readonly string[];
  readonly timeoutMs?: number;
}

export interface LoadedHookProviders {
  readonly providers: HostProvider[];
  readonly errors: string[];
}

export interface LoadHookProviderOptions {
  /** Maximum time in ms for each provider module's import + factory call. Default: `DEFAULT_PROVIDER_TIMEOUT_MS` (3000). */
  readonly timeoutMs?: number;
  /** Trusted Reflex home directory; `.reflex` inside this exact home is allowed while project-local `.reflex/` paths are refused. */
  readonly home?: string;
  /** Project root directories whose `.reflex/` subdirectories are explicitly refused. */
  readonly projectRoots?: readonly string[];
}

function isValidProviderPath(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0") && isAbsolute(value.trim());
}

function isValidProvider(value: unknown): value is HostProvider {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const id = (value as Record<string, unknown>).id;
    return typeof id === "string" && id.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Read optional home-only `providerModules` and `providerTimeoutMs` from `<home>/config.json`.
 * Never inspects repo-local files; corrupt/missing config fails open to empty defaults.
 */
export function readHookProviderConfig(home: string): HookProviderConfig {
  const file = join(home, "config.json");
  if (!existsSync(file)) return { modules: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { modules: [] };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { modules: [] };
  const obj = raw as Record<string, unknown>;

  const modules: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(obj.providerModules)) {
    for (const item of obj.providerModules) {
      if (modules.length >= MAX_PROVIDER_MODULES) break;
      if (!isValidProviderPath(item)) continue;
      const normalized = resolve(item.trim());
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      modules.push(normalized);
    }
  }

  let timeoutMs: number | undefined;
  const rawTimeout = obj.providerTimeoutMs;
  if (typeof rawTimeout === "number" && Number.isFinite(rawTimeout)) {
    timeoutMs = Math.min(MAX_PROVIDER_TIMEOUT_MS, Math.max(MIN_PROVIDER_TIMEOUT_MS, Math.floor(rawTimeout)));
  }

  return { modules, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
}

function extractProviders(candidate: unknown): HostProvider[] {
  if (Array.isArray(candidate)) return candidate.filter(isValidProvider);
  if (isValidProvider(candidate)) return [candidate];
  return [];
}

function normalizeComparePath(p: string): string {
  const resolved = resolve(p);
  let canonical = resolved;
  try {
    canonical = realpathSync(resolved);
  } catch {
    // non-existent path falls back to resolved form
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function isWithinDirectory(candidate: string, dir: string): boolean {
  const rel = relative(dir, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isProjectLocalReflexPath(absPath: string, home: string, projectRoots: readonly string[]): boolean {
  const normalizedHome = normalizeComparePath(home);
  const candidates = new Set<string>([
    process.platform === "win32" ? resolve(absPath).toLowerCase() : resolve(absPath),
    normalizeComparePath(absPath),
  ]);

  for (const candidate of candidates) {
    let dir = dirname(candidate);
    for (;;) {
      const seg = basename(dir);
      if ((process.platform === "win32" ? seg.toLowerCase() : seg) === ".reflex") {
        if (normalizeComparePath(dir) !== normalizedHome) return true;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }

    for (const root of projectRoots) {
      const projReflex = join(root, ".reflex");
      const normProjReflex = normalizeComparePath(projReflex);
      if (normProjReflex === normalizedHome) continue;
      const rawProjReflex = process.platform === "win32" ? resolve(projReflex).toLowerCase() : resolve(projReflex);
      if (isWithinDirectory(candidate, rawProjReflex) || isWithinDirectory(candidate, normProjReflex)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Dynamically import trusted absolute ESM/CJS `HostProvider` modules.
 * Refuses relative paths, symlinks, non-regular files, and project-local `.reflex/` paths;
 * bounds both module import and factory calls, failing open per module so a broken provider never crashes or hangs the host.
 */
export async function loadHookProviderModules(
  paths: readonly string[],
  options: LoadHookProviderOptions = {},
): Promise<LoadedHookProviders> {
  const providers: HostProvider[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  const home = options.home ?? reflexHome();
  const projectRoots = options.projectRoots ?? [process.cwd()];
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
      ? Math.min(MAX_PROVIDER_TIMEOUT_MS, Math.max(1, Math.floor(options.timeoutMs)))
      : DEFAULT_PROVIDER_TIMEOUT_MS;

  for (const rawPath of paths) {
    if (seen.size >= MAX_PROVIDER_MODULES) break;
    if (!isValidProviderPath(rawPath)) {
      errors.push(`provider path must be absolute: ${String(rawPath)}`);
      continue;
    }
    const absPath = resolve(rawPath.trim());
    if (seen.has(absPath)) continue;
    seen.add(absPath);

    try {
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) {
        errors.push(`refusing symlinked provider module: ${absPath}`);
        continue;
      }
      if (!st.isFile()) {
        errors.push(`provider module is not a regular file: ${absPath}`);
        continue;
      }
    } catch (err) {
      errors.push(`provider module unreadable (${absPath}): ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    if (isProjectLocalReflexPath(absPath, home, projectRoots)) {
      errors.push(`refusing project-local .reflex/ provider module: ${absPath}`);
      continue;
    }

    const loadResult = await runBounded<
      { ok: true; value: unknown } | { ok: false; error: unknown } | { timeout: true }
    >(
      async () => {
        try {
          const mod = (await import(pathToFileURL(absPath).href)) as Record<string, unknown>;
          let resolved: unknown;
          if (typeof mod.createProvider === "function") {
            resolved = await (mod.createProvider as () => unknown)();
          } else if (typeof mod.default === "function") {
            resolved = await (mod.default as () => unknown)();
          } else if (mod.default !== undefined) {
            resolved = mod.default;
          } else if (mod.provider !== undefined) {
            resolved = mod.provider;
          } else if (mod.providers !== undefined) {
            resolved = mod.providers;
          }
          return { ok: true, value: resolved };
        } catch (error) {
          return { ok: false, error };
        }
      },
      timeoutMs,
      { timeout: true },
    );

    if ("timeout" in loadResult) {
      errors.push(`timed out loading provider module (${absPath}) after ${timeoutMs}ms`);
      continue;
    }
    if (!loadResult.ok) {
      const err = loadResult.error;
      errors.push(`failed to load provider module (${absPath}): ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const extracted = extractProviders(loadResult.value);
    if (extracted.length === 0) {
      errors.push(`provider module exported no valid HostProvider: ${absPath}`);
      continue;
    }
    providers.push(...extracted);
  }

  return { providers, errors };
}

/** Bounded shell-free `execFile` helper exposed on `HostProviderContext.exec` for hook-engine providers. */
export function createBoundedExec(defaultCwd: string): NonNullable<HostProviderContext["exec"]> {
  return (cmd, args, opts) =>
    new Promise<HostExecResult>((resolveResult) => {
      const timeout =
        typeof opts?.timeout === "number" && Number.isFinite(opts.timeout)
          ? Math.min(MAX_PROVIDER_TIMEOUT_MS, Math.max(1, Math.floor(opts.timeout)))
          : 3_000;
      try {
        execFile(
          cmd,
          [...args],
          {
            cwd: opts?.cwd ?? defaultCwd,
            timeout,
            signal: opts?.signal,
            windowsHide: true,
            encoding: "utf8",
            maxBuffer: 256 * 1024,
          },
          (error, stdout, stderr) => {
            if (!error) {
              resolveResult({ code: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
              return;
            }
            const err = error as NodeJS.ErrnoException & { code?: string | number; killed?: boolean };
            resolveResult({
              code: typeof err.code === "number" ? err.code : null,
              stdout: stdout ?? "",
              stderr: stderr ?? "",
              ...(err.killed ? { killed: true } : {}),
            });
          },
        );
      } catch {
        resolveResult({ code: null, stdout: "", stderr: "" });
      }
    });
}
