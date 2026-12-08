// Shared maintenance helpers for subprocess hook CLIs (`src/hooks/cli.ts` and `src/claude-code/cli.ts`).
// Zero runtime dependencies: Node builtins only.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalJSON, hostProfile } from "../core/hosts.ts";
import { learnedDirOf, loadReflexes, projectKey, sha256 } from "../core/index.ts";
import { isTrusted, loadConfig, loadTrust, trustHashes } from "../loop/index.ts";
import { createFlowRuntime, FLOW_TYPE, judgeUnavailable } from "../runtime/index.ts";
import { reflexHome } from "./constants.ts";
import type { HookDialect, HookOptions } from "./engine.ts";
import { envPaused, journalTypes, judgeEpoch, pausedFlag, readJournal, sessionsDir } from "./journal.ts";
import { loadHookProviderModules, readHookProviderConfig } from "./providers.ts";

const git = (args: string[], cwd: string): string | undefined => {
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
};

function loadFor(dir: string, homeOverride?: string) {
  const home = homeOverride ?? reflexHome();
  const root = git(["rev-parse", "--show-toplevel"], dir) ?? dir;
  const remote = git(["remote", "get-url", "origin"], root);
  const project = { key: projectKey(root, remote), root, ...(remote !== undefined ? { remote } : {}) };
  const config = loadConfig(home);
  const trust = loadTrust(home);
  const loaded = loadReflexes({
    root,
    home,
    project,
    learnedDir: learnedDirOf(home, project.key, root, config.learnedInRepo),
    isTrusted: (h) => isTrusted(trust, h),
  });
  return { home, project, loaded, config };
}

export function hookStatus(dir: string, dialect: Pick<HookDialect, "host" | "stateDir" | "journalPrefix">, homeOverride?: string): string {
  const { home, project, loaded, config } = loadFor(dir, homeOverride);
  const active = loaded.reflexes.filter((r) => r.state === "active").length;
  const untrustedCount = loaded.untrusted.length + (loaded.untrustedProfiles?.length ?? 0);
  const judgeDiagnostic = judgeUnavailable(config);
  const isPaused = existsSync(pausedFlag(home, dialect.stateDir));
  const lines = [
    `reflex project ${project.key} (${project.root})${isPaused ? " (paused)" : envPaused() ? " (paused by REFLEX_PAUSED)" : ""}`,
    `  home ${home}`,
    `  host capabilities ${canonicalJSON(hostProfile(dialect.host))}`,
    `  ${loaded.reflexes.length} loaded (${active} active, ${loaded.reflexes.length - active} shadow)` +
      `${untrustedCount > 0 ? `, ${untrustedCount} untrusted` : ""}${loaded.errors.length > 0 ? `, ${loaded.errors.length} invalid` : ""}`,
    ...(judgeDiagnostic ? [`  ${judgeDiagnostic}`] : []),
    ...(loaded.stopped.length > 0
      ? [`  loading stopped at a cap (${loaded.stopped.join(", ")}): later rules in that domain are absent`]
      : []),
    ...loaded.errors.slice(0, 5).map((e) => `  invalid ${e.path}: ${e.message}`),
    ...(loaded.errors.length > 5 ? [`  … ${loaded.errors.length - 5} more invalid`] : []),
    ...[...loaded.untrusted, ...loaded.untrustedFlows, ...(loaded.untrustedProfiles ?? [])].map(
      (r) => `  untrusted ${r.path}`,
    ),
    ...(loaded.packFiles === undefined
      ? ["  pack inventory unavailable — loading refused or incomplete"]
      : [...loaded.packFiles.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(
            ([pack, files]) =>
              `  pack ${pack}: ${files.length} file(s) digest ${sha256(files.length ? `${[...files].sort().join("\n")}\n` : "").slice(0, 12)}`,
          )),
    ...(loaded.flows.length + loaded.untrustedFlows.length > 0
      ? [`  ${loaded.flows.length} flow(s)${loaded.untrustedFlows.length > 0 ? `, ${loaded.untrustedFlows.length} untrusted` : ""}`]
      : []),
  ];

  const types = journalTypes(dialect.journalPrefix);
  const sessions = sessionsDir(home, dialect.stateDir);
  const subFlowKeys = new Set(
    loaded.flows.filter((f) => f.when.some((c) => c.kind === "sub")).map((f) => `${f.scope}/${f.id}`),
  );
  for (const name of existsSync(sessions) ? readdirSync(sessions).filter((n) => n.endsWith(".jsonl")).sort() : []) {
    const entries = readJournal(join(sessions, name));
    const projectEntry = [...entries].reverse().find((entry) => entry.customType === types.project);
    const savedProject = projectEntry?.data;
    if (!savedProject || typeof savedProject !== "object" || !("root" in savedProject) || savedProject.root !== project.root) {
      continue;
    }
    const isSubJournal = entries.some(
      (entry) =>
        (entry.customType === types.start &&
          typeof entry.data === "object" &&
          entry.data !== null &&
          (entry.data as { isSub?: unknown }).isSub === true) ||
        (entry.customType === FLOW_TYPE &&
          typeof entry.data === "object" &&
          entry.data !== null &&
          typeof (entry.data as { key?: unknown }).key === "string" &&
          subFlowKeys.has((entry.data as { key: string }).key)),
    );
    const runtime = createFlowRuntime({
      log: () => {},
      persist: () => {},
      notify: () => {},
      config: () => config,
      toolCalls: () => entries.filter((entry) => entry.customType === types.call).length,
      paused: () => existsSync(pausedFlag(home, dialect.stateDir)) || envPaused(),
      isSub: () => isSubJournal,
    });
    runtime.restore(entries);
    runtime.sync(loaded.flows);
    const summary = runtime.summary();
    if (summary.length) lines.push(`  session ${name.slice(0, -6)}`, ...summary.map((line) => `    ${line}`));
  }
  return lines.join("\n");
}

export function hookTrust(dir: string, homeOverride?: string): string {
  const { home, loaded } = loadFor(dir, homeOverride);
  const pending = [...loaded.untrusted, ...loaded.untrustedFlows, ...(loaded.untrustedProfiles ?? [])];
  if (pending.length === 0) return "reflex: nothing untrusted";
  trustHashes(
    home,
    pending.map((r) => r.hash),
  );
  return [`reflex: trusted ${pending.length} file(s)`, ...pending.map((r) => `  ${r.path}`)].join("\n");
}

export function hookPause(stateDir: string, displayName: string, homeOverride?: string): string {
  const home = homeOverride ?? reflexHome();
  const flag = pausedFlag(home, stateDir);
  mkdirSync(dirname(flag), { recursive: true });
  writeFileSync(flag, "");
  writeFileSync(judgeEpoch(home, stateDir), randomUUID());
  return `reflex paused in ${displayName} sessions (logging continues)`;
}

export function hookResume(stateDir: string, homeOverride?: string): string {
  const home = homeOverride ?? reflexHome();
  rmSync(pausedFlag(home, stateDir), { force: true });
  mkdirSync(dirname(judgeEpoch(home, stateDir)), { recursive: true });
  writeFileSync(judgeEpoch(home, stateDir), randomUUID());
  return "reflex resumed";
}

export function readHookStdin(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

export async function resolveHookOptions(
  opts: HookOptions = {},
  cliProviderPaths: readonly string[] = [],
  cwd?: string,
): Promise<HookOptions> {
  const home = opts.home ?? reflexHome();
  const cfg = readHookProviderConfig(home);
  const modulePaths = [...cfg.modules, ...cliProviderPaths];
  const baseCwd = cwd ? resolve(cwd) : process.cwd();
  const effectiveTimeoutMs = opts.providerTimeoutMs ?? cfg.timeoutMs;
  let loaded: { providers: NonNullable<HookOptions["providers"]>; errors: string[] } = { providers: [], errors: [] };
  if (modulePaths.length > 0) {
    const gitRoot = (opts.git ?? git)(["rev-parse", "--show-toplevel"], baseCwd);
    const projectRoots = gitRoot && resolve(gitRoot) !== baseCwd ? [resolve(gitRoot), baseCwd] : [baseCwd];
    loaded = await loadHookProviderModules(modulePaths, {
      ...(effectiveTimeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
      home,
      projectRoots,
    });
  }
  const providers = [...(opts.providers ?? []), ...loaded.providers];
  return {
    ...opts,
    home,
    ...(providers.length > 0 ? { providers } : {}),
    ...(effectiveTimeoutMs !== undefined ? { providerTimeoutMs: effectiveTimeoutMs } : {}),
  };
}
