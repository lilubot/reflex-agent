// Home-trusted HostProvider module loader and bounded exec helper for hook-engine hosts (SPEC §12.2, §17.1).
// Zero runtime dependencies: Node builtins only. Never reads provider paths from repo-local `.reflex/` files.
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { HostExecResult, HostProvider, HostProviderContext } from "../types.ts";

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
  if (
    typeof rawTimeout === "number" &&
    Number.isInteger(rawTimeout) &&
    rawTimeout >= MIN_PROVIDER_TIMEOUT_MS &&
    rawTimeout <= MAX_PROVIDER_TIMEOUT_MS
  ) {
    timeoutMs = rawTimeout;
  }

  return { modules, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
}

function extractProviders(candidate: unknown): HostProvider[] {
  if (Array.isArray(candidate)) return candidate.filter(isValidProvider);
  if (isValidProvider(candidate)) return [candidate];
  return [];
}

/**
 * Dynamically import trusted absolute ESM/CJS `HostProvider` modules.
 * Refuses relative paths, symlinks, and non-regular files; fails open per module so a broken provider never crashes the host.
 */
export async function loadHookProviderModules(paths: readonly string[]): Promise<LoadedHookProviders> {
  const providers: HostProvider[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();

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
      const extracted = extractProviders(resolved);
      if (extracted.length === 0) {
        errors.push(`provider module exported no valid HostProvider: ${absPath}`);
        continue;
      }
      providers.push(...extracted);
    } catch (err) {
      errors.push(`failed to load provider module (${absPath}): ${err instanceof Error ? err.message : String(err)}`);
    }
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
