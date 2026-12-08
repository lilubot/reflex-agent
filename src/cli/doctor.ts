// `reflex doctor` — read-only environment, runtime parity, host install, project, and dry-fire diagnostics.
// Zero runtime dependencies: Node builtins and in-repo modules only. Windows-first (node:path, CRLF-tolerant).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { antigravityDialect } from "../antigravity/adapter.ts";
import { claudeCodeDialect } from "../claude-code/adapter.ts";
import { isReflexHookCommand, parseClaudeSettings } from "../claude-code/settings.ts";
import { codexDialect } from "../codex/adapter.ts";
import { isReflexCodexCommand, parseHooksDocument } from "../codex/settings.ts";
import { evaluate, learnedDirOf, loadReflexes, parseReflex } from "../core/index.ts";
import { hermesDialect } from "../hermes/adapter.ts";
import type { HookDialect, HookProcessResult } from "../hooks/engine.ts";
import { envPaused, pausedFlag } from "../hooks/journal.ts";
import { extractToolFields, plainObject } from "../hooks/tools.ts";
import { HOST_REGISTRY, implementedHosts } from "../hosts/registry.ts";
import { isTrusted, loadConfig, loadTrust } from "../loop/index.ts";
import { openclawDialect } from "../openclaw/adapter.ts";
import { DEFAULT_CONFIG, type Config, type KnownHostName, type Reflex, type Signal } from "../types.ts";
import { distDir, resolveOsHome, resolveProject, resolveReflexHome } from "./project.ts";
import type { CliErrorDetail, CliOptionSpec, CliRegistry } from "./registry.ts";

export type DoctorSeverity = "ok" | "warn" | "error";

export interface DoctorIssue {
  severity: "warn" | "error";
  code: string;
  section: "node" | "home" | "bundles" | "hosts" | "project" | "probes";
  file?: string;
  message: string;
  hint?: string;
}

export interface DoctorNodeCheck {
  status: DoctorSeverity;
  current: string;
  required: string;
  runtime: "node" | "bun";
  bunVersion?: string;
  ok: boolean;
  message: string;
}

export interface DoctorHomeCheck {
  status: DoctorSeverity;
  path: string;
  exists: boolean;
  symlinked: boolean;
  runtimeDir: {
    path: string;
    exists: boolean;
    symlinked: boolean;
  };
  config: {
    path: string;
    exists: boolean;
    status: DoctorSeverity;
    message: string;
  };
  trust: {
    path: string;
    exists: boolean;
    status: DoctorSeverity;
    allowed: number;
    denied: number;
    message: string;
  };
  lockHeld: boolean;
  envPaused: boolean;
}

export type BundleParityStatus =
  | "match"
  | "mismatch"
  | "missing-installed"
  | "missing-dist"
  | "stale-installed"
  | "symlink";

export interface DoctorBundleEntry {
  file: string;
  distPath: string;
  installedPath: string;
  distSha256?: string;
  installedSha256?: string;
  status: BundleParityStatus;
}

export interface DoctorBundlesCheck {
  status: DoctorSeverity;
  distDir: string;
  runtimeDir: string;
  distAvailable: boolean;
  runtimeInstalled: boolean;
  packageModuleOk: boolean;
  files: DoctorBundleEntry[];
  message: string;
}

export interface DoctorHostCheck {
  host: KnownHostName;
  displayName: string;
  kind: "hook" | "extension" | "plugin";
  dir: string;
  detected: boolean;
  local: boolean;
  installed: boolean;
  paused: boolean;
  status: DoctorSeverity;
  detail: string;
  configPath?: string;
  bundleParity?: "match" | "mismatch" | "missing-installed" | "missing-dist" | "n/a";
  issues: DoctorIssue[];
}

export interface DoctorProjectCheck {
  status: DoctorSeverity;
  root: string;
  key: string;
  remote?: string;
  rules: {
    total: number;
    active: number;
    shadow: number;
  };
  flows: number;
  untrusted: {
    total: number;
    rules: number;
    flows: number;
    profiles: number;
  };
  invalid: number;
  stopped: string[];
  errors: { path: string; message: string }[];
}

export interface DoctorProbeEntry {
  host: KnownHostName;
  event: string;
  mappedEvent?: string;
  command: string;
  normalizedTool?: string;
  extractedCommand?: string;
  projectAction: "allow" | "inject" | "ask" | "block" | "not-evaluated";
  matchedRules: string[];
  syntheticAction: "block" | "failed";
  wireFormatOk: boolean;
  status: DoctorSeverity;
  message: string;
}

export interface DoctorReport {
  ok: boolean;
  exitCode: 0 | 1;
  status: DoctorSeverity;
  node: DoctorNodeCheck;
  home: DoctorHomeCheck;
  bundles: DoctorBundlesCheck;
  hosts: DoctorHostCheck[];
  project: DoctorProjectCheck;
  probes: DoctorProbeEntry[];
  issues: DoctorIssue[];
  errors: CliErrorDetail[];
  summary: {
    errors: number;
    warnings: number;
  };
}

export interface DoctorOptions {
  cwd: string;
  dir?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  distDir?: string;
  nodeVersion?: string;
  enginesNode?: string;
}

const CORE_RUNTIME_FILES = ["reflex-cc.js", "reflex-hook.js", "hosts.json"] as const;
const DEFAULT_ENGINES_NODE = ">=22";
const PROBE_COMMANDS = ["git push --force", "npm install"] as const;

const SYNTHETIC_PROBE_RULE_MD = [
  "---",
  "on: tool",
  'match: cmd "git push --force" | cmd "npm install"',
  "do: block",
  "---",
  "Synthetic doctor dry-fire probe rule.",
  "",
].join("\n");

export interface DialectProbeSpec {
  readonly dialect: HookDialect;
  readonly event: string;
  readonly buildPayload: (cwd: string, command: string) => Record<string, unknown>;
  readonly checkBlockWire: (res: HookProcessResult) => boolean;
}

const DIALECT_PROBES: Partial<Record<KnownHostName, DialectProbeSpec>> = {
  "claude-code": {
    dialect: claudeCodeDialect,
    event: "PreToolUse",
    buildPayload: (cwd, command) => ({
      session_id: "reflex-doctor-probe",
      cwd,
      tool_name: "Bash",
      tool_input: { command },
    }),
    checkBlockWire: (res) => {
      const hso = plainObject(res.stdout?.hookSpecificOutput);
      return res.exitCode === 0 && hso?.hookEventName === "PreToolUse" && hso?.permissionDecision === "deny";
    },
  },
  codex: {
    dialect: codexDialect,
    event: "PreToolUse",
    buildPayload: (cwd, command) => ({
      session_id: "reflex-doctor-probe",
      cwd,
      tool_name: "shell",
      tool_input: { command },
    }),
    checkBlockWire: (res) => res.exitCode === 2 && typeof res.stderr === "string" && res.stderr.length > 0,
  },
  antigravity: {
    dialect: antigravityDialect,
    event: "PreToolUse",
    buildPayload: (cwd, command) => ({
      conversationId: "reflex-doctor-probe",
      workspacePaths: [cwd],
      toolCall: { name: "run_command", args: { CommandLine: command } },
    }),
    checkBlockWire: (res) => res.exitCode === 0 && res.stdout?.decision === "deny",
  },
  hermes: {
    dialect: hermesDialect,
    event: "pre_tool_call",
    buildPayload: (cwd, command) => ({
      session_id: "reflex-doctor-probe",
      cwd,
      tool_name: "terminal",
      args: { command },
    }),
    checkBlockWire: (res) => res.exitCode === 0 && res.stdout?.action === "block",
  },
  openclaw: {
    dialect: openclawDialect,
    event: "before_tool_call",
    buildPayload: (cwd, command) => ({
      sessionKey: "reflex-doctor-probe",
      workspaceDir: cwd,
      toolName: "exec",
      params: { command },
    }),
    checkBlockWire: (res) => res.exitCode === 0 && res.stdout?.block === true,
  },
};

function stripBom(raw: string): string {
  return raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
}

function sha256File(filePath: string): string | undefined {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return undefined;
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
  } catch {
    return undefined;
  }
}

type PathKind = "missing" | "file" | "dir" | "symlink" | "other" | "error";

function inspectPath(targetPath: string): { kind: PathKind; error?: string } {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) return { kind: "symlink" };
    if (st.isDirectory()) return { kind: "dir" };
    if (st.isFile()) return { kind: "file" };
    return { kind: "other" };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "error", error: err instanceof Error ? err.message : String(err) };
  }
}

function parseSemverTuple(raw: string): [number, number, number] | undefined {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw.trim());
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function satisfiesComparator(cur: [number, number, number], token: string): boolean | undefined {
  const m = /^(>=|<=|>|<|=|\^|~)?v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(token);
  if (!m) return undefined;
  const op = m[1] ?? "=";
  const major = Number(m[2]);
  const hasMinor = m[3] !== undefined;
  const hasPatch = m[4] !== undefined;
  const minor = hasMinor ? Number(m[3]) : 0;
  const patch = hasPatch ? Number(m[4]) : 0;
  const target: [number, number, number] = [major, minor, patch];

  switch (op) {
    case ">=":
      return compareSemver(cur, target) >= 0;
    case ">":
      if (!hasMinor) return compareSemver(cur, [major + 1, 0, 0]) >= 0;
      if (!hasPatch) return compareSemver(cur, [major, minor + 1, 0]) >= 0;
      return compareSemver(cur, target) > 0;
    case "<":
      return compareSemver(cur, target) < 0;
    case "<=":
      if (!hasMinor) return compareSemver(cur, [major + 1, 0, 0]) < 0;
      if (!hasPatch) return compareSemver(cur, [major, minor + 1, 0]) < 0;
      return compareSemver(cur, target) <= 0;
    case "=":
      if (!hasMinor) return cur[0] === major;
      if (!hasPatch) return cur[0] === major && cur[1] === minor;
      return compareSemver(cur, target) === 0;
    case "^": {
      const upper: [number, number, number] =
        major > 0
          ? [major + 1, 0, 0]
          : hasMinor && minor > 0
            ? [0, minor + 1, 0]
            : hasPatch
              ? [0, 0, patch + 1]
              : hasMinor
                ? [0, 1, 0]
                : [1, 0, 0];
      return compareSemver(cur, target) >= 0 && compareSemver(cur, upper) < 0;
    }
    case "~": {
      const upper: [number, number, number] = hasMinor ? [major, minor + 1, 0] : [major + 1, 0, 0];
      return compareSemver(cur, target) >= 0 && compareSemver(cur, upper) < 0;
    }
    default:
      return undefined;
  }
}

/** Evaluate a standard semver range (`||` and whitespace-AND comparators); returns `undefined` on unsupported syntax. */
function satisfiesNodeRange(cur: [number, number, number], range: string): boolean | undefined {
  const trimmed = range.trim();
  if (!trimmed) return undefined;
  const branches = trimmed.split("||");
  let matchedAny = false;
  for (const rawBranch of branches) {
    const tokens = rawBranch.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return undefined;
    let branchOk = true;
    for (const token of tokens) {
      const res = satisfiesComparator(cur, token);
      if (res === undefined) return undefined;
      if (!res) branchOk = false;
    }
    if (branchOk) matchedAny = true;
  }
  return matchedAny;
}

function readPackageEnginesNode(dist: string): string {
  const candidates: string[] = [resolve(dist, "..", "package.json")];
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    candidates.push(resolve(here, "..", "..", "package.json"));
  } catch {
    // ignore
  }
  for (const pkgPath of candidates) {
    try {
      if (!existsSync(pkgPath)) continue;
      const raw = JSON.parse(stripBom(readFileSync(pkgPath, "utf8"))) as unknown;
      const obj = plainObject(raw);
      const engines = plainObject(obj?.engines);
      if (typeof engines?.node === "string" && engines.node.trim().length > 0) {
        return engines.node.trim();
      }
    } catch {
      // fall through
    }
  }
  return DEFAULT_ENGINES_NODE;
}

function checkNodeVersion(
  dist: string,
  nodeVersionOverride?: string,
  enginesOverride?: string,
): { check: DoctorNodeCheck; issues: DoctorIssue[] } {
  const issues: DoctorIssue[] = [];
  const required = enginesOverride?.trim() || readPackageEnginesNode(dist);
  const currentRaw = (nodeVersionOverride ?? process.versions.node).replace(/^v/i, "");
  const runtime: "node" | "bun" = process.versions.bun ? "bun" : "node";
  const bunVersion = process.versions.bun;

  const curTuple = parseSemverTuple(currentRaw);
  const sat = curTuple ? satisfiesNodeRange(curTuple, required) : false;
  const ok = sat === true;

  if (!ok) {
    issues.push({
      severity: "error",
      code: "NODE_VERSION_UNSUPPORTED",
      section: "node",
      message:
        sat === undefined
          ? `Cannot verify Node.js v${currentRaw} against unsupported engines.node range "${required}"`
          : `Node.js v${currentRaw} does not satisfy required engines.node "${required}"`,
      hint: `Use a Node.js version satisfying ${required} before running Reflex CLI and hook runtimes.`,
    });
  }

  return {
    check: {
      status: ok ? "ok" : "error",
      current: currentRaw,
      required,
      runtime,
      ...(bunVersion ? { bunVersion } : {}),
      ok,
      message: ok
        ? `v${currentRaw} satisfies ${required}${bunVersion ? ` (running under Bun ${bunVersion})` : ""}`
        : sat === undefined
          ? `unsupported engines.node range "${required}" for v${currentRaw}`
          : `v${currentRaw} does not satisfy required ${required}`,
    },
    issues,
  };
}

function checkReflexHome(
  home: string,
  env: NodeJS.ProcessEnv,
): { check: DoctorHomeCheck; issues: DoctorIssue[] } {
  const issues: DoctorIssue[] = [];
  const runtimePath = join(home, "runtime");
  const configPath = join(home, "config.json");
  const trustPath = join(home, "trust.json");
  const lockPath = join(home, "trust.lock");
  const isEnvPaused = envPaused(env.REFLEX_PAUSED);

  const homeInspect = inspectPath(home);
  const homeExists = homeInspect.kind !== "missing";
  const homeSymlinked = homeInspect.kind === "symlink";

  let homeStatus: DoctorSeverity = "ok";
  if (homeInspect.kind === "symlink") {
    homeStatus = "error";
    issues.push({
      severity: "error",
      code: "SYMLINK_REFUSED",
      section: "home",
      file: home,
      message: `REFLEX_HOME is a symlink and is refused for safety: ${home}`,
      hint: "Replace the symlink with a regular directory or point REFLEX_HOME to a regular directory.",
    });
  } else if (homeInspect.kind === "file" || homeInspect.kind === "other") {
    homeStatus = "error";
    issues.push({
      severity: "error",
      code: "INVALID_HOME_DIR",
      section: "home",
      file: home,
      message: `REFLEX_HOME is not a regular directory: ${home}`,
      hint: "Remove the non-directory path or set REFLEX_HOME to a regular directory.",
    });
  } else if (homeInspect.kind === "error") {
    homeStatus = "error";
    issues.push({
      severity: "error",
      code: "READ_ERROR",
      section: "home",
      file: home,
      message: `Failed to inspect REFLEX_HOME ${home}: ${homeInspect.error ?? "unknown error"}`,
    });
  }

  let runtimeExists = false;
  let runtimeSymlinked = false;
  const configResult: DoctorHomeCheck["config"] = {
    path: configPath,
    exists: false,
    status: "ok",
    message: "not present (using defaults)",
  };
  const trustResult: DoctorHomeCheck["trust"] = {
    path: trustPath,
    exists: false,
    status: "ok",
    allowed: 0,
    denied: 0,
    message: "not present (0 trusted)",
  };
  let lockHeld = false;

  if (homeInspect.kind === "dir") {
    const rtInspect = inspectPath(runtimePath);
    runtimeExists = rtInspect.kind !== "missing";
    runtimeSymlinked = rtInspect.kind === "symlink";
    if (rtInspect.kind === "symlink" || rtInspect.kind === "file" || rtInspect.kind === "other") {
      homeStatus = "error";
      issues.push({
        severity: "error",
        code: "SYMLINK_REFUSED",
        section: "home",
        file: runtimePath,
        message:
          rtInspect.kind === "symlink"
            ? `Refusing symlinked runtime directory: ${runtimePath}`
            : `Expected regular directory at ${runtimePath}`,
        hint: `Replace ${runtimePath} with a regular directory and re-run "reflex init".`,
      });
    } else if (rtInspect.kind === "error") {
      homeStatus = "error";
      issues.push({
        severity: "error",
        code: "READ_ERROR",
        section: "home",
        file: runtimePath,
        message: `Failed to inspect runtime directory ${runtimePath}: ${rtInspect.error ?? "unknown error"}`,
      });
    }

    // config.json check
    const cfgInspect = inspectPath(configPath);
    if (cfgInspect.kind === "symlink" || cfgInspect.kind === "dir" || cfgInspect.kind === "other") {
      configResult.exists = true;
      configResult.status = "error";
      configResult.message =
        cfgInspect.kind === "symlink" ? "refused symlinked config.json" : "config.json is not a regular file";
      homeStatus = "error";
      issues.push({
        severity: "error",
        code: "SYMLINK_REFUSED",
        section: "home",
        file: configPath,
        message: `${configResult.message}: ${configPath}`,
        hint: `Replace ${configPath} with a regular JSON file.`,
      });
    } else if (cfgInspect.kind === "error") {
      configResult.exists = true;
      configResult.status = "error";
      configResult.message = `unreadable (${cfgInspect.error ?? "read error"})`;
      homeStatus = "error";
      issues.push({
        severity: "error",
        code: "READ_ERROR",
        section: "home",
        file: configPath,
        message: `Failed to inspect ${configPath}: ${cfgInspect.error ?? "unknown error"}`,
      });
    } else if (cfgInspect.kind === "file") {
      configResult.exists = true;
      try {
        const parsed: unknown = JSON.parse(stripBom(readFileSync(configPath, "utf8")));
        const obj = plainObject(parsed);
        if (!obj) {
          configResult.status = "error";
          configResult.message = "invalid root (expected JSON object)";
          homeStatus = "error";
          issues.push({
            severity: "error",
            code: "CORRUPT_CONFIG",
            section: "home",
            file: configPath,
            message: `Invalid config.json at ${configPath}: root must be a JSON object`,
            hint: `Fix or remove ${configPath} so Reflex can read configuration cleanly.`,
          });
        } else {
          configResult.status = "ok";
          configResult.message = `readable (${Object.keys(obj).length} key(s))`;
        }
      } catch (err) {
        configResult.status = "error";
        configResult.message = `corrupt JSON (${err instanceof Error ? err.message : String(err)})`;
        homeStatus = "error";
        issues.push({
          severity: "error",
          code: "CORRUPT_CONFIG",
          section: "home",
          file: configPath,
          message: `Malformed JSON in ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
          hint: `Repair or delete ${configPath} and re-run "reflex doctor".`,
        });
      }
    }

    // trust.json check
    const trustInspect = inspectPath(trustPath);
    if (trustInspect.kind === "symlink" || trustInspect.kind === "dir" || trustInspect.kind === "other") {
      trustResult.exists = true;
      trustResult.status = "error";
      trustResult.message =
        trustInspect.kind === "symlink" ? "refused symlinked trust.json" : "trust.json is not a regular file";
      homeStatus = "error";
      issues.push({
        severity: "error",
        code: "SYMLINK_REFUSED",
        section: "home",
        file: trustPath,
        message: `${trustResult.message}: ${trustPath}`,
        hint: `Replace ${trustPath} with a regular JSON file.`,
      });
    } else if (trustInspect.kind === "error") {
      trustResult.exists = true;
      trustResult.status = "error";
      trustResult.message = `unreadable (${trustInspect.error ?? "read error"})`;
      homeStatus = "error";
      issues.push({
        severity: "error",
        code: "READ_ERROR",
        section: "home",
        file: trustPath,
        message: `Failed to inspect ${trustPath}: ${trustInspect.error ?? "unknown error"}`,
      });
    } else if (trustInspect.kind === "file") {
      trustResult.exists = true;
      try {
        const parsed: unknown = JSON.parse(stripBom(readFileSync(trustPath, "utf8")));
        const obj = plainObject(parsed);
        const hashes = plainObject(obj?.hashes);
        if (!obj || !hashes) {
          trustResult.status = "error";
          trustResult.message = 'invalid schema (expected { "hashes": { ... } })';
          homeStatus = "error";
          issues.push({
            severity: "error",
            code: "CORRUPT_TRUST",
            section: "home",
            file: trustPath,
            message: `Invalid trust.json at ${trustPath}: expected an object with a "hashes" object`,
            hint: `Inspect or repair ${trustPath} before trusting project rules.`,
          });
        } else {
          let allowed = 0;
          let denied = 0;
          for (const val of Object.values(hashes)) {
            if (val === "allow") allowed++;
            else if (val === "deny") denied++;
          }
          trustResult.allowed = allowed;
          trustResult.denied = denied;
          trustResult.status = "ok";
          trustResult.message = `readable (${allowed} allowed${denied > 0 ? `, ${denied} denied` : ""})`;
        }
      } catch (err) {
        trustResult.status = "error";
        trustResult.message = `corrupt JSON (${err instanceof Error ? err.message : String(err)})`;
        homeStatus = "error";
        issues.push({
          severity: "error",
          code: "CORRUPT_TRUST",
          section: "home",
          file: trustPath,
          message: `Malformed JSON in ${trustPath}: ${err instanceof Error ? err.message : String(err)}`,
          hint: `Inspect or repair ${trustPath} and re-run "reflex doctor".`,
        });
      }
    }

    // trust.lock check
    if (existsSync(lockPath)) {
      lockHeld = true;
      if (homeStatus === "ok") homeStatus = "warn";
      issues.push({
        severity: "warn",
        code: "TRUST_LOCK_PRESENT",
        section: "home",
        file: lockPath,
        message: `trust.lock directory exists at ${lockPath}`,
        hint: "Confirm no live writer owns trust.lock before removing it manually.",
      });
    }
  } else if (homeInspect.kind === "missing") {
    configResult.message = "not present (REFLEX_HOME not initialized)";
    trustResult.message = "not present (REFLEX_HOME not initialized)";
  }

  if (isEnvPaused) {
    if (homeStatus === "ok") homeStatus = "warn";
    issues.push({
      severity: "warn",
      code: "ENV_PAUSED",
      section: "home",
      message: "REFLEX_PAUSED is set in the environment; hook actions are paused",
      hint: "Unset REFLEX_PAUSED to resume Reflex hook enforcement.",
    });
  }

  return {
    check: {
      status: homeStatus,
      path: home,
      exists: homeExists,
      symlinked: homeSymlinked,
      runtimeDir: {
        path: runtimePath,
        exists: runtimeExists,
        symlinked: runtimeSymlinked,
      },
      config: configResult,
      trust: trustResult,
      lockHeld,
      envPaused: isEnvPaused,
    },
    issues,
  };
}

function listChunkFiles(dirPath: string): string[] {
  const kind = inspectPath(dirPath).kind;
  if (kind !== "dir") return [];
  try {
    return readdirSync(dirPath)
      .filter((name) => /^chunk-.*\.js$/.test(name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function checkRuntimeBundles(
  dist: string,
  homeCheck: DoctorHomeCheck,
): { check: DoctorBundlesCheck; issues: DoctorIssue[] } {
  const issues: DoctorIssue[] = [];
  const runtimeDir = homeCheck.runtimeDir.path;
  const distExists = inspectPath(dist).kind === "dir";
  const distAvailable =
    distExists &&
    (existsSync(join(dist, "reflex-cc.js")) ||
      existsSync(join(dist, "reflex-hook.js")) ||
      existsSync(join(dist, "hosts.json")));

  const runtimeSafe = !homeCheck.symlinked && !homeCheck.runtimeDir.symlinked && homeCheck.runtimeDir.exists;
  const distChunks = distExists ? listChunkFiles(dist) : [];
  const runtimeChunks = runtimeSafe ? listChunkFiles(runtimeDir) : [];
  const allChunks = Array.from(new Set([...distChunks, ...runtimeChunks])).sort((a, b) => a.localeCompare(b));
  const candidateFiles = [...CORE_RUNTIME_FILES, ...allChunks];

  const entries: DoctorBundleEntry[] = [];
  let anySymlink = false;
  let anyMismatch = false;
  let anyStaleChunk = false;
  let anyInstalledBundle = false;
  let missingChunkWhileInstalled = false;

  for (const file of candidateFiles) {
    const distPath = join(dist, file);
    const installedPath = join(runtimeDir, file);
    const distSha = distExists ? sha256File(distPath) : undefined;
    const instInspect = runtimeSafe ? inspectPath(installedPath) : { kind: "missing" as PathKind };

    if (instInspect.kind === "symlink" || instInspect.kind === "dir" || instInspect.kind === "other") {
      anySymlink = true;
      entries.push({
        file,
        distPath,
        installedPath,
        ...(distSha ? { distSha256: distSha } : {}),
        status: "symlink",
      });
      issues.push({
        severity: "error",
        code: "SYMLINK_REFUSED",
        section: "bundles",
        file: installedPath,
        message:
          instInspect.kind === "symlink"
            ? `Refusing symlinked runtime bundle file: ${installedPath}`
            : `Expected regular file at runtime bundle path: ${installedPath}`,
        hint: `Remove ${installedPath} and re-run "reflex init".`,
      });
      continue;
    }

    const installedSha = runtimeSafe ? sha256File(installedPath) : undefined;
    if (installedSha && (file === "reflex-cc.js" || file === "reflex-hook.js")) {
      anyInstalledBundle = true;
    }

    let status: BundleParityStatus;
    if (distSha && installedSha) {
      status = distSha === installedSha ? "match" : "mismatch";
      if (status === "mismatch") anyMismatch = true;
    } else if (distSha && !installedSha) {
      status = "missing-installed";
    } else if (!distSha && installedSha) {
      if (/^chunk-.*\.js$/.test(file)) {
        status = "stale-installed";
        anyStaleChunk = true;
      } else {
        anyMismatch = true;
        status = "missing-dist";
      }
    } else {
      status = "missing-dist";
    }

    entries.push({
      file,
      distPath,
      installedPath,
      ...(distSha ? { distSha256: distSha } : {}),
      ...(installedSha ? { installedSha256: installedSha } : {}),
      status,
    });
  }

  if (anyInstalledBundle) {
    for (const entry of entries) {
      if (
        (entry.file === "hosts.json" || /^chunk-.*\.js$/.test(entry.file)) &&
        entry.status === "missing-installed"
      ) {
        missingChunkWhileInstalled = true;
      }
    }
  }

  let packageModuleOk = true;
  if (runtimeSafe && anyInstalledBundle) {
    const pkgPath = join(runtimeDir, "package.json");
    const pkgInspect = inspectPath(pkgPath);
    if (pkgInspect.kind === "symlink") {
      anySymlink = true;
      packageModuleOk = false;
      issues.push({
        severity: "error",
        code: "SYMLINK_REFUSED",
        section: "bundles",
        file: pkgPath,
        message: `Refusing symlinked runtime package.json: ${pkgPath}`,
        hint: `Remove ${pkgPath} and re-run "reflex init".`,
      });
    } else if (pkgInspect.kind !== "file") {
      packageModuleOk = false;
      issues.push({
        severity: "warn",
        code: "RUNTIME_PACKAGE_JSON_INVALID",
        section: "bundles",
        file: pkgPath,
        message: `Missing ${pkgPath} (required for ESM runtime loading)`,
        hint: 'Re-run "reflex init" to recreate <home>/runtime/package.json.',
      });
    } else {
      try {
        const parsed = plainObject(JSON.parse(stripBom(readFileSync(pkgPath, "utf8"))));
        if (parsed?.type !== "module") {
          packageModuleOk = false;
          issues.push({
            severity: "warn",
            code: "RUNTIME_PACKAGE_JSON_INVALID",
            section: "bundles",
            file: pkgPath,
            message: `${pkgPath} does not declare "type": "module"`,
            hint: 'Re-run "reflex init" to repair <home>/runtime/package.json.',
          });
        }
      } catch {
        packageModuleOk = false;
        issues.push({
          severity: "warn",
          code: "RUNTIME_PACKAGE_JSON_INVALID",
          section: "bundles",
          file: pkgPath,
          message: `Malformed JSON in ${pkgPath}`,
          hint: 'Re-run "reflex init" to repair <home>/runtime/package.json.',
        });
      }
    }
  }

  let status: DoctorSeverity = "ok";
  let message = "runtime bundles match dist/";

  if (anySymlink) {
    status = "error";
    message = "symlinked runtime bundle refused";
  } else if (!distAvailable) {
    status = "warn";
    message = "built dist/ bundles not found";
    issues.push({
      severity: "warn",
      code: "DIST_NOT_BUILT",
      section: "bundles",
      file: dist,
      message: `Built runtime bundles not found in ${dist}`,
      hint: 'Run "pnpm build" to build dist/ bundles and verify runtime SHA-256 parity.',
    });
  } else if (!runtimeSafe || !anyInstalledBundle) {
    status = "ok";
    message = "dist/ built; no hook runtime installed in REFLEX_HOME yet";
  } else if (anyMismatch || anyStaleChunk || missingChunkWhileInstalled) {
    status = "warn";
    message = "installed runtime bundles differ from dist/";
    issues.push({
      severity: "warn",
      code: "BUNDLE_PARITY_MISMATCH",
      section: "bundles",
      file: runtimeDir,
      message: `Installed runtime bundles in ${runtimeDir} do not match built ${dist}`,
      hint: 'Re-run "reflex init" to synchronize <home>/runtime/ with dist/.',
    });
  } else if (!packageModuleOk) {
    status = "warn";
    message = "runtime package.json needs repair";
  }

  return {
    check: {
      status,
      distDir: dist,
      runtimeDir,
      distAvailable,
      runtimeInstalled: runtimeSafe && anyInstalledBundle,
      packageModuleOk,
      files: entries,
      message,
    },
    issues,
  };
}

function checkSafeDirChain(dirs: readonly string[], host: KnownHostName, issues: DoctorIssue[]): boolean {
  for (const d of dirs) {
    const info = inspectPath(d);
    if (info.kind === "missing") return true;
    if (info.kind === "symlink" || info.kind !== "dir") {
      issues.push({
        severity: "error",
        code: "SYMLINK_REFUSED",
        section: "hosts",
        file: d,
        message:
          info.kind === "symlink"
            ? `[${host}] Refusing symlinked directory: ${d}`
            : `[${host}] Expected regular directory at ${d}`,
        hint: `Replace ${d} with a regular directory.`,
      });
      return false;
    }
  }
  return true;
}

function checkSafeRegularFile(filePath: string, host: KnownHostName, issues: DoctorIssue[]): PathKind {
  const info = inspectPath(filePath);
  if (info.kind === "symlink" || info.kind === "dir" || info.kind === "other") {
    issues.push({
      severity: "error",
      code: "SYMLINK_REFUSED",
      section: "hosts",
      file: filePath,
      message:
        info.kind === "symlink"
          ? `[${host}] Refusing symlinked file: ${filePath}`
          : `[${host}] Expected regular file at ${filePath}`,
      hint: `Replace ${filePath} with a regular file.`,
    });
  } else if (info.kind === "error") {
    issues.push({
      severity: "error",
      code: "READ_ERROR",
      section: "hosts",
      file: filePath,
      message: `[${host}] Failed to inspect ${filePath}: ${info.error ?? "unknown error"}`,
    });
  }
  return info.kind;
}

function hasClaudeReflexHook(doc: Record<string, unknown>): boolean {
  const hooks = plainObject(doc.hooks);
  if (!hooks) return false;
  for (const groups of Object.values(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      const g = plainObject(group);
      if (!g || !Array.isArray(g.hooks)) continue;
      for (const item of g.hooks) {
        const h = plainObject(item);
        if (h && isReflexHookCommand(h.command)) return true;
      }
    }
  }
  return false;
}

function hasCodexReflexHook(doc: Record<string, unknown>): boolean {
  const hooks = plainObject(doc.hooks);
  if (!hooks) return false;
  for (const groups of Object.values(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      const g = plainObject(group);
      if (!g || !Array.isArray(g.hooks)) continue;
      for (const item of g.hooks) {
        const h = plainObject(item);
        if (h && isReflexCodexCommand(h.command)) return true;
      }
    }
  }
  return false;
}

const ANTIGRAVITY_FLAT_EVENTS = new Set(["SessionStart", "PreInvocation", "PostInvocation", "Stop"]);
const ANTIGRAVITY_GROUPED_EVENTS = new Set(["PreToolUse", "PostToolUse"]);

function isReflexAntigravityCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  return /\breflex-hook\.js\b/i.test(command) && /\s--host\s+antigravity\s+hook\b/.test(command);
}

function isAntigravityHookCommand(entry: unknown): boolean {
  const h = plainObject(entry);
  return h !== undefined && h.type === "command" && isReflexAntigravityCommand(h.command);
}

function hasAntigravityReflexHook(doc: Record<string, unknown>): boolean {
  const reflexBlock = plainObject(doc.reflex);
  if (!reflexBlock) return false;
  for (const [eventName, entries] of Object.entries(reflexBlock)) {
    if (!Array.isArray(entries)) continue;
    if (ANTIGRAVITY_FLAT_EVENTS.has(eventName)) {
      for (const item of entries) {
        if (isAntigravityHookCommand(item)) return true;
      }
    } else if (ANTIGRAVITY_GROUPED_EVENTS.has(eventName)) {
      for (const group of entries) {
        const g = plainObject(group);
        if (!g || typeof g.matcher !== "string" || !Array.isArray(g.hooks)) continue;
        for (const item of g.hooks) {
          if (isAntigravityHookCommand(item)) return true;
        }
      }
    }
  }
  return false;
}

function scanYamlFlowAndQuotes(
  text: string,
  state: { bracketDepth: number; braceDepth: number },
): string | undefined {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote === '"') {
      if (c === "\\") {
        if (i + 1 >= text.length) return "dangling escape in double-quoted YAML string";
        i++;
      } else if (c === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (c === "'") {
        if (text[i + 1] === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (c === "#" && (i === 0 || text[i - 1] === " " || text[i - 1] === "\t")) break;
    if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "[") {
      state.bracketDepth++;
    } else if (c === "]") {
      state.bracketDepth--;
      if (state.bracketDepth < 0) return "unexpected ']' in YAML value";
    } else if (c === "{") {
      state.braceDepth++;
    } else if (c === "}") {
      state.braceDepth--;
      if (state.braceDepth < 0) return "unexpected '}' in YAML value";
    }
  }
  if (quote !== null) return "unterminated quoted YAML string";
  return undefined;
}

function stripYamlInlineComment(text: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote === '"') {
      if (c === "\\") i++;
      else if (c === '"') quote = null;
    } else if (quote === "'") {
      if (c === "'") {
        if (text[i + 1] === "'") i++;
        else quote = null;
      }
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "#" && (i === 0 || text[i - 1] === " " || text[i - 1] === "\t")) {
      return text.slice(0, i).trim();
    }
  }
  return text.trim();
}

function unquoteYamlScalar(raw: string): string | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  if (s.startsWith('"')) {
    if (s.length < 2 || !s.endsWith('"')) return undefined;
    let out = "";
    for (let i = 1; i < s.length - 1; i++) {
      const c = s[i]!;
      if (c === "\\") {
        const next = s[++i];
        if (next === undefined) return undefined;
        out += next === "n" ? "\n" : next === "r" ? "\r" : next === "t" ? "\t" : next;
      } else if (c === '"') {
        return undefined;
      } else {
        out += c;
      }
    }
    return out;
  }
  if (s.startsWith("'")) {
    if (s.length < 2 || !s.endsWith("'")) return undefined;
    let out = "";
    for (let i = 1; i < s.length - 1; i++) {
      const c = s[i]!;
      if (c === "'") {
        if (s[i + 1] === "'") {
          out += "'";
          i++;
        } else {
          return undefined;
        }
      } else {
        out += c;
      }
    }
    return out;
  }
  if (/^[\[\]{}]/.test(s)) return undefined;
  return s;
}

/** Validate a Hermes Manifest v2 `plugin.yaml` document (LF/CRLF tolerant, zero dependencies). */
function validateHermesPluginYaml(raw: string): { ok: true } | { ok: false; reason: string } {
  const normalized = stripBom(raw).replaceAll("\r\n", "\n");
  if (!normalized.trim()) return { ok: false, reason: "empty plugin.yaml" };

  const flowState = { bracketDepth: 0, braceDepth: 0 };
  const topScalars = new Map<string, string>();
  let inBlockKey: string | undefined;

  for (const line of normalized.split("\n")) {
    if (!line.trim()) continue;
    if (/^\t/.test(line)) return { ok: false, reason: "tab indentation is not valid YAML" };
    const indent = line.length - line.trimStart().length;
    const trimmed = line.slice(indent);
    if (trimmed.startsWith("#")) continue;

    if (flowState.bracketDepth > 0 || flowState.braceDepth > 0) {
      const err = scanYamlFlowAndQuotes(trimmed, flowState);
      if (err) return { ok: false, reason: err };
      continue;
    }

    if (indent === 0) {
      inBlockKey = undefined;
      const kv = /^([A-Za-z0-9_.-]+)\s*:(?:\s+(.*))?$/.exec(trimmed);
      if (!kv) return { ok: false, reason: `invalid top-level YAML entry "${trimmed.slice(0, 40)}"` };
      const key = kv[1]!;
      const rawVal = kv[2] ?? "";
      const err = scanYamlFlowAndQuotes(rawVal, flowState);
      if (err) return { ok: false, reason: err };
      const cleaned = stripYamlInlineComment(rawVal);
      if (cleaned === "") {
        inBlockKey = key;
      } else if (flowState.bracketDepth === 0 && flowState.braceDepth === 0) {
        topScalars.set(key, cleaned);
      }
    } else {
      if (!inBlockKey) return { ok: false, reason: "unexpected indentation without parent mapping key" };
      const seq = /^-(?:\s+(.*))?$/.exec(trimmed);
      if (seq) {
        const itemRaw = seq[1] ?? "";
        const err = scanYamlFlowAndQuotes(itemRaw, flowState);
        if (err) return { ok: false, reason: err };
        if (stripYamlInlineComment(itemRaw) === "") {
          return { ok: false, reason: "empty YAML sequence item" };
        }
        continue;
      }
      const nestedKv = /^([A-Za-z0-9_.-]+)\s*:(?:\s+(.*))?$/.exec(trimmed);
      if (nestedKv) {
        const err = scanYamlFlowAndQuotes(nestedKv[2] ?? "", flowState);
        if (err) return { ok: false, reason: err };
        continue;
      }
      return { ok: false, reason: `invalid indented YAML entry "${trimmed.slice(0, 40)}"` };
    }
  }

  if (flowState.bracketDepth !== 0 || flowState.braceDepth !== 0) {
    return { ok: false, reason: "unterminated YAML sequence or mapping" };
  }

  const rawName = topScalars.get("name");
  const nameVal = rawName !== undefined ? unquoteYamlScalar(rawName) : undefined;
  if (!nameVal || !nameVal.trim()) {
    return { ok: false, reason: "expected non-empty name field" };
  }

  const rawVersion = topScalars.get("manifest_version");
  if (rawVersion !== "2") {
    return { ok: false, reason: "expected manifest_version: 2" };
  }

  return { ok: true };
}

function checkHostBundleParity(
  distFile: string,
  installedFile: string,
): "match" | "mismatch" | "missing-installed" | "missing-dist" {
  const distSha = sha256File(distFile);
  const installedSha = sha256File(installedFile);
  if (distSha && installedSha) return distSha === installedSha ? "match" : "mismatch";
  if (!installedSha) return "missing-installed";
  return "missing-dist";
}

function checkAllHosts(
  env: NodeJS.ProcessEnv,
  targetDir: string,
  home: string,
  homeCheck: DoctorHomeCheck,
  bundles: DoctorBundlesCheck,
  dist: string,
): { hosts: DoctorHostCheck[]; issues: DoctorIssue[] } {
  const allIssues: DoctorIssue[] = [];
  const results: DoctorHostCheck[] = [];
  const bundleEntryByFile = new Map(bundles.files.map((f) => [f.file, f]));
  const globalEnvPaused = envPaused(env.REFLEX_PAUSED);

  for (const host of implementedHosts()) {
    const desc = HOST_REGISTRY[host];
    if (!desc) continue;

    const det = desc.detect(env, targetDir, false);
    const hostIssues: DoctorIssue[] = [];
    let installed = false;
    let configPath: string | undefined;
    let bundleParity: DoctorHostCheck["bundleParity"] = "n/a";
    let detail = det.detected ? "detected (not installed)" : "not detected";

    const paused =
      desc.hasGlobalPause &&
      (globalEnvPaused || (!homeCheck.symlinked && existsSync(pausedFlag(home, desc.stateDir ?? desc.id))));

    const checkRuntimeRef = (bundleName: "reflex-cc.js" | "reflex-hook.js"): void => {
      const entry = bundleEntryByFile.get(bundleName);
      const parity = entry?.status;
      if (parity === "match") {
        bundleParity = "match";
      } else if (parity === "mismatch") {
        bundleParity = "mismatch";
      } else if (parity === "missing-dist" && entry?.installedSha256) {
        bundleParity = "missing-dist";
      } else if (parity === "symlink") {
        bundleParity = "mismatch";
      } else {
        bundleParity = "missing-installed";
        hostIssues.push({
          severity: "error",
          code: "MISSING_RUNTIME_BUNDLE",
          section: "hosts",
          file: join(homeCheck.runtimeDir.path, bundleName),
          message: `[${host}] Hooks are configured, but ${join(homeCheck.runtimeDir.path, bundleName)} is missing`,
          hint: `Run "reflex init --host ${host} --yes" to install ${bundleName}.`,
        });
      }
    };

    if (checkSafeDirChain([det.dir], host, hostIssues)) {
      if (host === "claude-code") {
        configPath = join(det.dir, "settings.json");
        const kind = checkSafeRegularFile(configPath, host, hostIssues);
        if (kind === "file") {
          let rawSettings: string | undefined;
          try {
            rawSettings = readFileSync(configPath, "utf8");
          } catch (err) {
            hostIssues.push({
              severity: "error",
              code: "READ_ERROR",
              section: "hosts",
              file: configPath,
              message: `[${host}] Failed to read ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          if (rawSettings !== undefined) {
            const parsed = parseClaudeSettings(rawSettings, configPath);
            if (!parsed.ok) {
              hostIssues.push({
                severity: "error",
                code: "HOST_CONFIG_CORRUPT",
                section: "hosts",
                file: configPath,
                message: `[${host}] ${parsed.error}`,
                hint: `Repair malformed JSON in ${configPath}.`,
              });
            } else if (hasClaudeReflexHook(parsed.doc)) {
              installed = true;
              checkRuntimeRef("reflex-cc.js");
            }
          }
        }
      } else if (host === "codex") {
        configPath = join(det.dir, "hooks.json");
        const kind = checkSafeRegularFile(configPath, host, hostIssues);
        if (kind === "file") {
          try {
            const doc = parseHooksDocument(readFileSync(configPath, "utf8"), configPath);
            if (hasCodexReflexHook(doc)) {
              installed = true;
              checkRuntimeRef("reflex-hook.js");
            }
          } catch (err) {
            hostIssues.push({
              severity: "error",
              code: "HOST_CONFIG_CORRUPT",
              section: "hosts",
              file: configPath,
              message: `[${host}] ${err instanceof Error ? err.message : String(err)}`,
              hint: `Repair malformed JSON in ${configPath}.`,
            });
          }
        }
      } else if (host === "pi" || host === "omp") {
        const extDir = join(det.dir, "extensions");
        const scriptPath = join(extDir, "reflex.js");
        const hostsPath = join(extDir, "reflex-hosts.json");
        configPath = scriptPath;
        if (checkSafeDirChain([det.dir, extDir], host, hostIssues)) {
          const scriptKind = checkSafeRegularFile(scriptPath, host, hostIssues);
          checkSafeRegularFile(hostsPath, host, hostIssues);
          if (scriptKind === "file") {
            installed = true;
            const distBundle = join(dist, host === "pi" ? "reflex-pi.js" : "reflex.js");
            bundleParity = checkHostBundleParity(distBundle, scriptPath);
            if (bundleParity === "mismatch") {
              hostIssues.push({
                severity: "warn",
                code: "HOST_BUNDLE_STALE",
                section: "hosts",
                file: scriptPath,
                message: `[${host}] Installed extension ${scriptPath} differs from ${distBundle}`,
                hint: `Re-run "reflex init --host ${host} --yes" to update the extension bundle.`,
              });
            }
          }
        }
      } else if (host === "antigravity") {
        const pluginsDir = join(det.dir, "plugins");
        const pluginDir = join(pluginsDir, "reflex");
        const manifestPath = join(pluginDir, "plugin.json");
        const hooksPath = join(pluginDir, "hooks.json");
        configPath = hooksPath;
        if (checkSafeDirChain([det.dir, pluginsDir, pluginDir], host, hostIssues)) {
          const manifestKind = checkSafeRegularFile(manifestPath, host, hostIssues);
          const hooksKind = checkSafeRegularFile(hooksPath, host, hostIssues);
          let manifestValid = false;
          let hooksValid = false;

          if (manifestKind === "file") {
            try {
              const parsed: unknown = JSON.parse(stripBom(readFileSync(manifestPath, "utf8")));
              if (plainObject(parsed)) {
                manifestValid = true;
              } else {
                hostIssues.push({
                  severity: "error",
                  code: "HOST_CONFIG_CORRUPT",
                  section: "hosts",
                  file: manifestPath,
                  message: `[${host}] Invalid plugin.json root at ${manifestPath}: expected JSON object`,
                  hint: `Repair ${manifestPath} or re-run "reflex init --host antigravity --yes".`,
                });
              }
            } catch (err) {
              hostIssues.push({
                severity: "error",
                code: "HOST_CONFIG_CORRUPT",
                section: "hosts",
                file: manifestPath,
                message: `[${host}] Malformed JSON in ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
                hint: `Repair ${manifestPath} or re-run "reflex init --host antigravity --yes".`,
              });
            }
          }

          if (hooksKind === "file") {
            try {
              const parsed: unknown = JSON.parse(stripBom(readFileSync(hooksPath, "utf8")));
              const obj = plainObject(parsed);
              if (obj) {
                hooksValid = hasAntigravityReflexHook(obj);
              } else {
                hostIssues.push({
                  severity: "error",
                  code: "HOST_CONFIG_CORRUPT",
                  section: "hosts",
                  file: hooksPath,
                  message: `[${host}] Invalid hooks.json root at ${hooksPath}: expected JSON object`,
                  hint: `Repair ${hooksPath} or re-run "reflex init --host antigravity --yes".`,
                });
              }
            } catch (err) {
              hostIssues.push({
                severity: "error",
                code: "HOST_CONFIG_CORRUPT",
                section: "hosts",
                file: hooksPath,
                message: `[${host}] Malformed JSON in ${hooksPath}: ${err instanceof Error ? err.message : String(err)}`,
                hint: `Repair ${hooksPath} or re-run "reflex init --host antigravity --yes".`,
              });
            }
          }

          if (manifestValid && hooksValid) {
            installed = true;
            checkRuntimeRef("reflex-hook.js");
          }
        }
      } else if (host === "hermes") {
        const pluginsDir = join(det.dir, "plugins");
        const pluginDir = join(pluginsDir, "reflex");
        const yamlPath = join(pluginDir, "plugin.yaml");
        const pyPath = join(pluginDir, "__init__.py");
        configPath = yamlPath;
        if (checkSafeDirChain([det.dir, pluginsDir, pluginDir], host, hostIssues)) {
          const yamlKind = checkSafeRegularFile(yamlPath, host, hostIssues);
          const pyKind = checkSafeRegularFile(pyPath, host, hostIssues);
          let yamlValid = false;
          if (yamlKind === "file") {
            try {
              const raw = readFileSync(yamlPath, "utf8");
              const validation = validateHermesPluginYaml(raw);
              if (validation.ok) {
                yamlValid = true;
              } else {
                hostIssues.push({
                  severity: "error",
                  code: "HOST_CONFIG_CORRUPT",
                  section: "hosts",
                  file: yamlPath,
                  message: `[${host}] Invalid plugin.yaml at ${yamlPath}: ${validation.reason}`,
                  hint: `Repair ${yamlPath} or re-run "reflex init --host hermes --yes".`,
                });
              }
            } catch (err) {
              hostIssues.push({
                severity: "error",
                code: "READ_ERROR",
                section: "hosts",
                file: yamlPath,
                message: `[${host}] Failed to read ${yamlPath}: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          }
          if (yamlValid && pyKind === "file") {
            installed = true;
            checkRuntimeRef("reflex-hook.js");
          }
        }
      } else if (host === "openclaw") {
        const extsDir = join(det.dir, "extensions");
        const extDir = join(extsDir, "reflex");
        const manifestPath = join(extDir, "openclaw.plugin.json");
        const pkgPath = join(extDir, "package.json");
        const scriptPath = join(extDir, "reflex-openclaw.js");
        configPath = scriptPath;
        if (checkSafeDirChain([det.dir, extsDir, extDir], host, hostIssues)) {
          const manifestKind = checkSafeRegularFile(manifestPath, host, hostIssues);
          const pkgKind = checkSafeRegularFile(pkgPath, host, hostIssues);
          const scriptKind = checkSafeRegularFile(scriptPath, host, hostIssues);
          let manifestValid = false;
          let pkgValid = false;

          if (manifestKind === "file") {
            try {
              const parsed: unknown = JSON.parse(stripBom(readFileSync(manifestPath, "utf8")));
              if (plainObject(parsed)) {
                manifestValid = true;
              } else {
                hostIssues.push({
                  severity: "error",
                  code: "HOST_CONFIG_CORRUPT",
                  section: "hosts",
                  file: manifestPath,
                  message: `[${host}] Invalid openclaw.plugin.json at ${manifestPath}: expected JSON object`,
                });
              }
            } catch (err) {
              hostIssues.push({
                severity: "error",
                code: "HOST_CONFIG_CORRUPT",
                section: "hosts",
                file: manifestPath,
                message: `[${host}] Malformed JSON in ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          }

          if (pkgKind === "file") {
            try {
              const parsed: unknown = JSON.parse(stripBom(readFileSync(pkgPath, "utf8")));
              if (plainObject(parsed)) {
                pkgValid = true;
              } else {
                hostIssues.push({
                  severity: "error",
                  code: "HOST_CONFIG_CORRUPT",
                  section: "hosts",
                  file: pkgPath,
                  message: `[${host}] Invalid package.json at ${pkgPath}: expected JSON object`,
                });
              }
            } catch (err) {
              hostIssues.push({
                severity: "error",
                code: "HOST_CONFIG_CORRUPT",
                section: "hosts",
                file: pkgPath,
                message: `[${host}] Malformed JSON in ${pkgPath}: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          }

          if (manifestValid && pkgValid && scriptKind === "file") {
            installed = true;
            const distBundle = join(dist, "reflex-openclaw.js");
            bundleParity = checkHostBundleParity(distBundle, scriptPath);
            if (bundleParity === "mismatch") {
              hostIssues.push({
                severity: "warn",
                code: "HOST_BUNDLE_STALE",
                section: "hosts",
                file: scriptPath,
                message: `[${host}] Installed extension ${scriptPath} differs from ${distBundle}`,
                hint: 'Re-run "reflex init --host openclaw --yes" to update the extension bundle.',
              });
            }
          }
        }
      }
    }

    if (installed && paused) {
      hostIssues.push({
        severity: "warn",
        code: "HOST_PAUSED",
        section: "hosts",
        message: `[${host}] Host is currently paused; hook actions will be skipped`,
        hint: globalEnvPaused ? "Unset REFLEX_PAUSED." : `Run "reflex resume --host ${host} --yes" to resume.`,
      });
    }

    const hasError = hostIssues.some((i) => i.severity === "error");
    const hasWarn = hostIssues.some((i) => i.severity === "warn");
    const status: DoctorSeverity = hasError ? "error" : hasWarn ? "warn" : "ok";

    if (hasError) {
      detail = hostIssues.find((i) => i.severity === "error")?.message ?? "error";
    } else if (installed) {
      const notes: string[] = [];
      if (det.local) notes.push("local");
      if (paused) notes.push("paused");
      if (bundleParity === "mismatch") notes.push("stale bundle");
      detail = `installed${notes.length > 0 ? ` (${notes.join(", ")})` : ""}`;
    } else if (det.detected) {
      detail = `detected${det.local ? " (local)" : ""}, not installed`;
    } else {
      detail = "not detected";
    }

    allIssues.push(...hostIssues);
    results.push({
      host,
      displayName: desc.displayName,
      kind: desc.kind,
      dir: det.dir,
      detected: det.detected,
      local: det.local === true,
      installed,
      paused,
      status,
      detail,
      ...(configPath ? { configPath } : {}),
      bundleParity,
      issues: hostIssues,
    });
  }

  return { hosts: results, issues: allIssues };
}

function checkProjectRules(
  targetDir: string,
  home: string,
  osHome: string,
  homeCheck: DoctorHomeCheck,
): {
  check: DoctorProjectCheck;
  config: Config;
  reflexes: Reflex[];
  issues: DoctorIssue[];
} {
  const issues: DoctorIssue[] = [];
  const project = resolveProject(targetDir);

  const defaultConfig = (): Config => ({
    ...DEFAULT_CONFIG,
    sessionBoundPatterns: [...DEFAULT_CONFIG.sessionBoundPatterns],
  });

  if (homeCheck.symlinked) {
    // Avoid traversing a symlinked home.
    return {
      check: {
        status: "warn",
        root: project.root,
        key: project.key,
        ...(project.remote ? { remote: project.remote } : {}),
        rules: { total: 0, active: 0, shadow: 0 },
        flows: 0,
        untrusted: { total: 0, rules: 0, flows: 0, profiles: 0 },
        invalid: 0,
        stopped: [],
        errors: [],
      },
      config: defaultConfig(),
      reflexes: [],
      issues,
    };
  }

  const config = homeCheck.config.status === "error" ? defaultConfig() : loadConfig(home);
  const trust = homeCheck.trust.status === "error" ? { hashes: {} } : loadTrust(home);
  const loaded = loadReflexes({
    root: project.root,
    home,
    userHome: osHome,
    project,
    learnedDir: learnedDirOf(home, project.key, project.root, config.learnedInRepo),
    isTrusted: (h) => isTrusted(trust, h),
  });

  const active = loaded.reflexes.filter((r) => r.state === "active").length;
  const shadow = loaded.reflexes.length - active;
  const untrustedRules = loaded.untrusted.length;
  const untrustedFlows = loaded.untrustedFlows.length;
  const untrustedProfiles = loaded.untrustedProfiles?.length ?? 0;
  const untrustedTotal = untrustedRules + untrustedFlows + untrustedProfiles;

  let status: DoctorSeverity = "ok";
  if (untrustedTotal > 0) {
    status = "warn";
    issues.push({
      severity: "warn",
      code: "UNTRUSTED_RULES",
      section: "project",
      message: `${untrustedTotal} untrusted project item(s) (${untrustedRules} rule(s), ${untrustedFlows} flow(s), ${untrustedProfiles} profile(s))`,
      hint: 'Run "reflex trust --yes" to approve trusted project rules and flows.',
    });
  }
  if (loaded.errors.length > 0) {
    status = "warn";
    issues.push({
      severity: "warn",
      code: "INVALID_RULES",
      section: "project",
      message: `${loaded.errors.length} invalid rule/flow file(s) failed to load`,
      hint: 'Run "reflex check" to see parse and validation diagnostics.',
    });
  }
  if (loaded.stopped.length > 0) {
    status = "warn";
    issues.push({
      severity: "warn",
      code: "LOAD_CAP_REACHED",
      section: "project",
      message: `Rule loading hit cap in domain(s): ${loaded.stopped.join(", ")}`,
    });
  }

  return {
    check: {
      status,
      root: project.root,
      key: project.key,
      ...(project.remote ? { remote: project.remote } : {}),
      rules: { total: loaded.reflexes.length, active, shadow },
      flows: loaded.flows.length,
      untrusted: {
        total: untrustedTotal,
        rules: untrustedRules,
        flows: untrustedFlows,
        profiles: untrustedProfiles,
      },
      invalid: loaded.errors.length,
      stopped: loaded.stopped,
      errors: loaded.errors,
    },
    config,
    reflexes: loaded.reflexes,
    issues,
  };
}

export function runDryFireProbes(
  hosts: readonly DoctorHostCheck[],
  projectRoot: string,
  reflexes: Reflex[],
  config: Config,
  env: NodeJS.ProcessEnv,
  dialectProbes: Partial<Record<KnownHostName, DialectProbeSpec>> = DIALECT_PROBES,
): { probes: DoctorProbeEntry[]; issues: DoctorIssue[] } {
  const probes: DoctorProbeEntry[] = [];
  const issues: DoctorIssue[] = [];

  const parsedSynthetic = parseReflex(SYNTHETIC_PROBE_RULE_MD, "<doctor-synthetic-probe>", "user");
  if ("message" in parsedSynthetic) {
    issues.push({
      severity: "error",
      code: "PROBE_SETUP_ERROR",
      section: "probes",
      message: `Failed to parse internal synthetic probe rule: ${parsedSynthetic.message}`,
    });
    return { probes, issues };
  }

  const evalCtx = {
    ...(env.REFLEX_KIND?.trim() ? { kind: env.REFLEX_KIND.trim() } : {}),
    ...(env.REFLEX_MODEL?.trim() ? { model: env.REFLEX_MODEL.trim() } : {}),
    ...(env.REFLEX_ENV?.trim() ? { env: env.REFLEX_ENV.trim() } : {}),
  };

  for (const hostCheck of hosts) {
    if (!hostCheck.detected && !hostCheck.installed) continue;
    const spec = dialectProbes[hostCheck.host];
    if (!spec) continue;

    for (const command of PROBE_COMMANDS) {
      let projectAction: DoctorProbeEntry["projectAction"] = "not-evaluated";
      let matchedRules: string[] = [];
      try {
        const rawPayload = spec.buildPayload(projectRoot, command);
        const mappedEvent = spec.dialect.mapEvent ? spec.dialect.mapEvent(spec.event) : spec.event;
        if (mappedEvent !== "PreToolUse") {
          throw new Error(`Expected event "${spec.event}" to map to "PreToolUse", got "${String(mappedEvent)}"`);
        }

        const parsedInput = spec.dialect.parseInput
          ? spec.dialect.parseInput(rawPayload, mappedEvent)
          : plainObject(rawPayload);
        if (!parsedInput) {
          throw new Error(`Dialect parseInput returned undefined for "${spec.event}"`);
        }

        const toolName = typeof parsedInput.tool_name === "string" ? parsedInput.tool_name : "";
        const toolInput = plainObject(parsedInput.tool_input) ?? {};
        const fields = extractToolFields(spec.dialect.host, toolName, toolInput, spec.dialect.toolInputOptions);
        if (fields.tool !== "bash" || fields.command !== command) {
          throw new Error(
            `Expected normalized tool "bash" and command "${command}", got tool="${fields.tool}" command="${String(fields.command)}"`,
          );
        }

        const signal: Signal = {
          event: "tool",
          fields: {
            tool: fields.tool,
            command: fields.command,
          },
          args: toolInput,
        };

        // 1. Evaluate actual loaded project/user/pack/harness rules in memory (zero disk writes).
        const projectVerdict = evaluate(reflexes, signal, config, evalCtx);
        projectAction = projectVerdict.block
          ? "block"
          : projectVerdict.ask
            ? "ask"
            : projectVerdict.inject.length > 0
              ? "inject"
              : "allow";
        matchedRules = projectVerdict.fired.map((f) => `${f.reflex.scope}/${f.reflex.id}`);

        // 2. Evaluate synthetic probe rule in memory + verify host dialect wire formatter.
        const syntheticVerdict = evaluate([parsedSynthetic], signal, config);
        const syntheticBlocked = syntheticVerdict.block !== undefined;
        const formatted = spec.dialect.formatOutcome(
          { kind: "block", event: "PreToolUse", reason: parsedSynthetic.body },
          () => [],
          "PreToolUse",
        );
        const wireFormatOk = syntheticBlocked && spec.checkBlockWire(formatted);

        if (!wireFormatOk) {
          const msg = `[${hostCheck.host}] Dry-fire probe failed for "${command}" (syntheticBlocked=${syntheticBlocked})`;
          issues.push({
            severity: "error",
            code: "DRY_FIRE_PROBE_FAILED",
            section: "probes",
            message: msg,
          });
          probes.push({
            host: hostCheck.host,
            event: spec.event,
            mappedEvent,
            command,
            normalizedTool: fields.tool,
            extractedCommand: fields.command,
            projectAction,
            matchedRules,
            syntheticAction: syntheticBlocked ? "block" : "failed",
            wireFormatOk: false,
            status: "error",
            message: msg,
          });
          continue;
        }

        probes.push({
          host: hostCheck.host,
          event: spec.event,
          mappedEvent,
          command,
          normalizedTool: fields.tool,
          extractedCommand: fields.command,
          projectAction,
          matchedRules,
          syntheticAction: "block",
          wireFormatOk: true,
          status: "ok",
          message:
            matchedRules.length > 0
              ? `project verdict=${projectAction} (${matchedRules.join(", ")}); synthetic block wire OK`
              : `project verdict=${projectAction}; synthetic block wire OK`,
        });
      } catch (err) {
        const msg = `[${hostCheck.host}] Dry-fire probe error for "${command}": ${err instanceof Error ? err.message : String(err)}`;
        issues.push({
          severity: "error",
          code: "DRY_FIRE_PROBE_FAILED",
          section: "probes",
          message: msg,
        });
        probes.push({
          host: hostCheck.host,
          event: spec.event,
          command,
          projectAction,
          matchedRules,
          syntheticAction: "failed",
          wireFormatOk: false,
          status: "error",
          message: msg,
        });
      }
    }
  }

  return { probes, issues };
}

/** Run all read-only `reflex doctor` checks and return a structured diagnostic report. */
export function runDoctor(opts: DoctorOptions): DoctorReport {
  const baseEnv = opts.env ?? process.env;
  const resolvedHome = opts.home ? resolve(opts.cwd, opts.home) : resolveReflexHome(baseEnv);
  const env: NodeJS.ProcessEnv = opts.home ? { ...baseEnv, REFLEX_HOME: resolvedHome } : baseEnv;
  const osHome = resolveOsHome(env);
  const targetDir = resolve(opts.cwd, opts.dir ?? opts.cwd);
  const dist = opts.distDir ? resolve(opts.cwd, opts.distDir) : distDir();

  const nodeRes = checkNodeVersion(dist, opts.nodeVersion, opts.enginesNode);
  const homeRes = checkReflexHome(resolvedHome, env);
  const bundlesRes = checkRuntimeBundles(dist, homeRes.check);
  const hostsRes = checkAllHosts(env, targetDir, resolvedHome, homeRes.check, bundlesRes.check, dist);
  const projectRes = checkProjectRules(targetDir, resolvedHome, osHome, homeRes.check);
  const probesRes = runDryFireProbes(
    hostsRes.hosts,
    projectRes.check.root,
    projectRes.reflexes,
    projectRes.config,
    env,
  );

  const issues: DoctorIssue[] = [
    ...nodeRes.issues,
    ...homeRes.issues,
    ...bundlesRes.issues,
    ...hostsRes.issues,
    ...projectRes.issues,
    ...probesRes.issues,
  ];

  const errorIssues = issues.filter((i) => i.severity === "error");
  const warningIssues = issues.filter((i) => i.severity === "warn");
  const ok = errorIssues.length === 0;
  const status: DoctorSeverity = !ok ? "error" : warningIssues.length > 0 ? "warn" : "ok";

  const errors: CliErrorDetail[] = errorIssues.map((i) => ({
    code: i.code,
    ...(i.file ? { file: i.file } : {}),
    message: i.message,
    ...(i.hint ? { hint: i.hint } : {}),
  }));

  return {
    ok,
    exitCode: ok ? 0 : 1,
    status,
    node: nodeRes.check,
    home: homeRes.check,
    bundles: bundlesRes.check,
    hosts: hostsRes.hosts,
    project: projectRes.check,
    probes: probesRes.probes,
    issues,
    errors,
    summary: {
      errors: errorIssues.length,
      warnings: warningIssues.length,
    },
  };
}

function statusTag(s: DoctorSeverity): string {
  if (s === "error") return "ERR";
  if (s === "warn") return "WARN";
  return "OK";
}

function formatTable(headers: readonly string[], rows: readonly (readonly string[])[], indent = "  "): string[] {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
  );
  const render = (cols: readonly string[]): string =>
    `${indent}${cols.map((c, i) => (i === cols.length - 1 ? c : c.padEnd(widths[i]! + 2))).join("")}`;
  return [render(headers), ...rows.map(render)];
}

/** Format a `DoctorReport` into a concise, aligned human-readable terminal report. */
export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  const headline =
    report.status === "ok"
      ? "healthy"
      : report.status === "warn"
        ? "warnings found"
        : "blocking errors found";
  lines.push(
    `reflex doctor — ${headline} (${report.summary.errors} error(s), ${report.summary.warnings} warning(s))`,
    "",
    "Environment",
    ...formatTable(
      ["CHECK", "STATUS", "DETAIL"],
      [
        ["Node.js", statusTag(report.node.status), report.node.message],
        [
          "REFLEX_HOME",
          statusTag(report.home.symlinked ? "error" : report.home.status),
          `${report.home.path}${report.home.symlinked ? " (symlink refused)" : report.home.exists ? "" : " (not created yet)"}`,
        ],
        ["config.json", statusTag(report.home.config.status), report.home.config.message],
        ["trust.json", statusTag(report.home.trust.status), report.home.trust.message],
      ],
    ),
    "",
    `Runtime Bundles (${report.bundles.message})`,
  );

  if (report.bundles.files.length > 0) {
    lines.push(
      ...formatTable(
        ["FILE", "STATUS", "DIST SHA-256", "INSTALLED SHA-256"],
        report.bundles.files.map((f) => [
          f.file,
          f.status,
          f.distSha256 ? f.distSha256.slice(0, 12) : "-",
          f.installedSha256 ? f.installedSha256.slice(0, 12) : "-",
        ]),
      ),
    );
  } else {
    lines.push("  (no runtime bundle files found)");
  }

  lines.push(
    "",
    `Hosts (${report.hosts.length} registered)`,
    ...formatTable(
      ["HOST", "KIND", "DETECTED", "INSTALLED", "STATUS", "DETAIL"],
      report.hosts.map((h) => [
        h.host,
        h.kind,
        h.detected ? "yes" : "no",
        h.installed ? "yes" : "no",
        statusTag(h.status),
        h.detail,
      ]),
    ),
    "",
    `Project (${report.project.key} at ${report.project.root})`,
    ...formatTable(
      ["ITEM", "SUMMARY"],
      [
        [
          "Rules",
          `${report.project.rules.total} loaded (${report.project.rules.active} active, ${report.project.rules.shadow} shadow), ${report.project.untrusted.rules} untrusted, ${report.project.invalid} invalid`,
        ],
        [
          "Flows",
          `${report.project.flows} loaded${report.project.untrusted.flows > 0 ? `, ${report.project.untrusted.flows} untrusted` : ""}`,
        ],
      ],
    ),
    "",
    "Dry-Fire Probes (in-memory, read-only)",
  );

  if (report.probes.length > 0) {
    lines.push(
      ...formatTable(
        ["HOST", "EVENT", "PROBE", "TOOL", "PROJECT", "SYNTHETIC", "STATUS"],
        report.probes.map((p) => [
          p.host,
          p.event,
          p.command,
          p.normalizedTool ?? "-",
          p.projectAction,
          p.syntheticAction,
          statusTag(p.status),
        ]),
      ),
    );
  } else {
    lines.push("  (no hook hosts detected or installed; skipped dialect probes)");
  }

  if (report.issues.length > 0) {
    lines.push("", "Issues");
    for (const issue of report.issues) {
      const tag = issue.severity === "error" ? "ERR" : "WARN";
      lines.push(`  [${tag}] [${issue.code}] ${issue.message}`);
      if (issue.hint) lines.push(`        hint: ${issue.hint}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

const DOCTOR_OPTIONS: readonly CliOptionSpec[] = [
  { name: "dir", type: "string", valueName: "<path>", description: "Project directory to inspect (default: cwd)." },
  { name: "home", type: "string", valueName: "<dir>", description: "Reflex home directory override (default: REFLEX_HOME)." },
];

export function registerDoctorCommand(registry: CliRegistry): void {
  registry.register({
    name: "doctor",
    summary: "Check Node version, REFLEX_HOME safety, bundle parity, all 7 hosts, rules, and dry-fire hook probes",
    usage: "reflex doctor [--dir <path>] [--home <dir>] [--json]",
    options: DOCTOR_OPTIONS,
    examples: [
      "reflex doctor",
      "reflex doctor --json",
      "reflex doctor --dir . --home ~/.reflex --json",
    ],
    run(args, io) {
      const report = runDoctor({
        cwd: io.cwd,
        dir: args.getString("dir") ?? args.positionals[0],
        home: args.getString("home"),
        env: io.env,
      });

      if (args.json) {
        io.stdout(`${JSON.stringify(report, null, 2)}\n`);
        return report.exitCode;
      }

      io.stdout(formatDoctorReport(report));
      return report.exitCode;
    },
  });
}
