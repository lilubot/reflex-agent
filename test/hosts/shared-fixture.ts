// Offline, zero-external-resource shared fixture of canonical Reflex rules, flows, and isolated sandboxes
// used across host plugin contract suites and cross-host parity tests (SPEC §7.1).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const SHARED_FIXTURE_RULES: Readonly<Record<string, string>> = {
  "block-npm.md": [
    "---",
    "on: tool",
    'match: cmd "npm" | cmd "npx"',
    'unless: cmd "npm --version"',
    "do: block",
    "---",
    "Use pnpm instead of npm or npx.",
    "",
  ].join("\n"),

  "ask-rm.md": [
    "---",
    "on: tool",
    "match: tool~^bash$,command~^rm\\b",
    "do: ask",
    "---",
    "Confirm recursive deletion.",
    "",
  ].join("\n"),

  "inject-edit.md": [
    "---",
    "on: tool",
    "match: tool~^edit$,path_glob:src/**/*.ts",
    "do: inject",
    "---",
    "Keep edits minimal and covered by tests.",
    "",
  ].join("\n"),

  "prompt-inject.md": [
    "---",
    "on: prompt",
    "match: text~^deploy\\b",
    "do: inject",
    "---",
    "Check release checklist before deploying.",
    "",
  ].join("\n"),

  "prompt-block.md": [
    "---",
    "on: prompt",
    "match: text~^forbid-prompt$",
    "do: block",
    "---",
    "This prompt is forbidden.",
    "",
  ].join("\n"),

  "result-err.md": [
    "---",
    "on: result",
    "when: failed",
    "match: text~ENOENT",
    "do: inject",
    "---",
    "Verify the file path exists before retrying.",
    "",
  ].join("\n"),

  "stop-block.md": [
    "---",
    "on: stop",
    "once: session",
    "match: text~UNFINISHED",
    "do: block",
    "---",
    "Finish pending work before stopping.",
    "",
  ].join("\n"),
};

export const SHARED_FIXTURE_FLOWS: Readonly<Record<string, string>> = {
  "verify.md": [
    "---",
    "flow: 1",
    "start: tool tool~^edit$,path_glob:src/**",
    "---",
    "## facts",
    "tested: yes",
    "",
    "## run-tests",
    "when: tested=?",
    'act: cmd "pnpm test"',
    "ok: => tested=yes",
    "Run pnpm test after editing src/.",
    "",
    "## done",
    "when: tested=yes",
    "terminal: done",
    "Verified with pnpm test.",
    "",
  ].join("\n"),
};

export function writeSharedFixture(
  targetDir: string,
  opts: { includeFlows?: boolean; ruleIds?: readonly string[]; flowIds?: readonly string[] } = {},
): void {
  mkdirSync(targetDir, { recursive: true });
  for (const [name, content] of Object.entries(SHARED_FIXTURE_RULES)) {
    if (opts.ruleIds && !opts.ruleIds.includes(name)) continue;
    writeFileSync(join(targetDir, name), content, "utf8");
  }
  if (opts.includeFlows !== false) {
    for (const [name, content] of Object.entries(SHARED_FIXTURE_FLOWS)) {
      if (opts.flowIds && !opts.flowIds.includes(name)) continue;
      writeFileSync(join(targetDir, name), content, "utf8");
    }
  }
}

export interface TempSandbox {
  readonly root: string;
  readonly osHome: string;
  readonly home: string;
  readonly repo: string;
  readonly out: string;
  readonly claudeDir: string;
  readonly codexDir: string;
  readonly piDir: string;
  readonly ompDir: string;
  readonly antigravityDir: string;
  readonly hermesDir: string;
  readonly openclawDir: string;
  env(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv;
  cleanup(): void;
}

export function createTempSandbox(prefix = "reflex-host-test-"): TempSandbox {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const osHome = join(root, "os-home");
  const home = join(root, "reflex-home");
  const repo = join(root, "repo");
  const out = join(root, "out");
  const claudeDir = join(osHome, ".claude");
  const codexDir = join(osHome, ".codex");
  const piDir = join(osHome, ".pi", "agent");
  const ompDir = join(osHome, ".omp", "agent");
  const antigravityDir = join(osHome, ".gemini", "config");
  const hermesDir = join(osHome, ".hermes");
  const openclawDir = join(osHome, ".openclaw");

  mkdirSync(osHome, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(out, { recursive: true });

  const env = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
    const merged: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: resolve(osHome),
      USERPROFILE: resolve(osHome),
      REFLEX_HOME: resolve(home),
      CLAUDE_CONFIG_DIR: resolve(claudeDir),
      CODEX_HOME: resolve(codexDir),
      PI_CODING_AGENT_DIR: resolve(piDir),
      OMP_AGENT_DIR: resolve(ompDir),
      ANTIGRAVITY_CONFIG_DIR: resolve(antigravityDir),
      GEMINI_CONFIG: resolve(antigravityDir),
      GEMINI_CONFIG_DIR: resolve(antigravityDir),
      HERMES_HOME: resolve(hermesDir),
      OPENCLAW_STATE_DIR: resolve(openclawDir),
      OPENCLAW_HOME: resolve(osHome),
      REFLEX_PAUSED: "",
    };
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete merged[k];
      else merged[k] = v;
    }
    return merged;
  };

  return {
    root,
    osHome,
    home,
    repo,
    out,
    claudeDir,
    codexDir,
    piDir,
    ompDir,
    antigravityDir,
    hermesDir,
    openclawDir,
    env,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
