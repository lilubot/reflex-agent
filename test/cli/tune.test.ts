import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCliMain } from "../../src/cli/main.ts";
import { skipWithoutBuild } from "../built-artifact.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const BUILT_CLI = join(REPO_ROOT, "dist", "reflex-cli.js");

const temps: string[] = [];

function makeTempDir(prefix = "reflex-cli-tune-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function runInProc(
  argv: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  let stdout = "";
  let stderr = "";
  const code = await runCliMain(argv, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: { ...process.env, REFLEX_HOME: makeTempDir("reflex-home-"), ...opts.env },
    stdinIsTTY: false,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

function runBuiltCli(
  argv: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  return spawnSync("node", [BUILT_CLI, ...argv], {
    cwd: opts.cwd ?? REPO_ROOT,
    env: { ...process.env, REFLEX_HOME: makeTempDir("reflex-home-"), ...opts.env },
    encoding: "utf8",
    timeout: 20_000,
  });
}

describe("reflex tune CLI", () => {
  test("--help shows usage, flags, and examples (exit 0)", async () => {
    const res = await runInProc(["tune", "--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("reflex tune");
    expect(res.stdout).toContain("--dry-run");
    expect(res.stdout).toContain("--offline");
    expect(res.stdout).toContain("--json");
  });

  test("--offline --rounds 2 --no-benchmark --json completes with zero regressions and shadow state", async () => {
    const outDir = makeTempDir("reflex-tune-out-");
    const res = await runInProc([
      "tune",
      "--offline",
      "--rounds",
      "2",
      "--no-benchmark",
      "--out",
      outDir,
      "--json",
    ]);
    expect(res.code).toBe(0);
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(true);
    expect(json.state).toBe("shadow");
    expect(json.summary.zeroRegressions).toBe(true);
    expect(json.summary.allAreasPassed).toBe(true);
    expect(existsSync(join(outDir, "recursive-tune-report.json"))).toBe(true);
  });

  test("--dry-run performs zero filesystem writes", async () => {
    const work = makeTempDir();
    const outDir = join(work, "never-written");

    const res = await runInProc([
      "tune",
      "--offline",
      "--rounds",
      "1",
      "--no-benchmark",
      "--dry-run",
      "--out",
      outDir,
      "--json",
    ]);
    expect(res.code).toBe(0);
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(true);
    expect(json.dryRun).toBe(true);
    expect(existsSync(outDir)).toBe(false);
  });

  test("--markdown prints markdown report", async () => {
    const outDir = makeTempDir("reflex-tune-md-");
    const res = await runInProc([
      "tune",
      "--offline",
      "--rounds",
      "1",
      "--no-benchmark",
      "--dry-run",
      "--markdown",
      "--out",
      outDir,
    ]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("# Reflex");
  });

  test("targeted --flow + --runs tunes against run transcripts cleanly", async () => {
    const work = makeTempDir();
    const runsBase = join(work, "runs-base");
    const runsSub = join(runsBase, "runs");
    const outDir = join(work, "out");
    mkdirSync(runsSub, { recursive: true });

    const flowPath = join(work, "guard-flow.md");
    writeFileSync(
      flowPath,
      `---
flow: 1
start: prompt edit
state: shadow
---
## facts
edited: done
tested: pass

## ok
when: tested=pass
terminal: done
Verified.

## edit-step
when: edited=?
act: tool~^edit$
ok: => edited=done
Edit file first.

## test-step
when: edited=done, tested=?
act: tool~^bash$,command~bun test
ok: => tested=pass
Run tests after edit.
`,
      "utf8",
    );

    writeFileSync(
      join(runsBase, "results.jsonl"),
      [
        JSON.stringify({ id: "run-1", pass: true, prompt: "edit and test" }),
        JSON.stringify({ id: "run-2", pass: false, prompt: "edit and test" }),
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(runsSub, "run-1.jsonl"),
      [
        JSON.stringify({ type: "user", message: { content: "edit and test" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "a.ts" } }] } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "bun test" } }] } }),
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(runsSub, "run-2.jsonl"),
      [
        JSON.stringify({ type: "user", message: { content: "edit and test" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t3", name: "Bash", input: { command: "git push" } }] } }),
      ].join("\n") + "\n",
      "utf8",
    );

    const res = await runInProc([
      "tune",
      "--flow",
      flowPath,
      "--runs",
      runsBase,
      "--out",
      outDir,
      "--json",
    ]);
    expect(res.code).toBe(0);
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(true);
    expect(json.targetedCorpus.passing).toBe(1);
    expect(json.targetedCorpus.failing).toBe(1);
    expect(existsSync(join(outDir, "recursive-tune-report.json"))).toBe(true);
  });

  test("returns exit 1 on missing targeted inputs and exit 2 on invalid flags", async () => {
    const work = makeTempDir();
    expect((await runInProc(["tune", "--offline", "--live", "cc"])).code).toBe(2);
    expect((await runInProc(["tune", "--rounds", "0"])).code).toBe(2);
    expect((await runInProc(["tune", "--iterations", "-1"])).code).toBe(2);
    expect((await runInProc(["tune", "--flow", join(work, "missing.md")])).code).toBe(1);
    expect((await runInProc(["tune", "--runs", join(work, "missing-runs")])).code).toBe(1);
  });

  test("built dist/reflex-cli.js subprocess runs tune --offline --dry-run --json cleanly", () => {
    if (skipWithoutBuild()) return;
    const work = makeTempDir();
    const outDir = join(work, "out");
    const proc = runBuiltCli([
      "tune",
      "--offline",
      "--rounds",
      "1",
      "--no-benchmark",
      "--dry-run",
      "--out",
      outDir,
      "--json",
    ]);
    expect(proc.status).toBe(0);
    const json = JSON.parse(proc.stdout);
    expect(json.ok).toBe(true);
    expect(json.dryRun).toBe(true);
    expect(existsSync(outDir)).toBe(false);
  });
});
