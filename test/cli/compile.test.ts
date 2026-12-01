import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCliMain } from "../../src/cli/main.ts";
import { skipWithoutBuild } from "../built-artifact.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const BUILT_CLI = join(REPO_ROOT, "dist", "reflex-cli.js");

const temps: string[] = [];

function makeTempDir(prefix = "reflex-cli-compile-"): string {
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
    timeout: 15_000,
  });
}

const VALID_DEPLOY_SKILL = `---
name: deploy-checklist
description: Safe production deployment checklist and rollback guardrails
---

# Production Deployment Checklist

Before deploying any change to staging or production environments, complete every
verification gate below in order and keep a clear audit trail for reviewers.

## Pre-Flight Verification

1. Run \`npm test\` before pushing, tagging, or starting any deployment command.
2. Check \`git status\` to ensure the working tree is completely clean with no untracked temporary artifacts.
3. Run \`npm run build\` to confirm the production bundle compiles without warnings or type errors.

## Safety & Guardrails

- Never run \`rm -rf /\` or \`git push --force\` on protected release branches.
- Do not skip smoke verification against live health probes during rollout windows.

## Post-Deploy Smoke Check

4. Always verify health endpoint \`curl -f https://app.example.com/health\` after rollout finishes.
5. Check \`git log -1\` to record the exact deployed commit SHA in the release summary.
`;

describe("reflex compile CLI", () => {
  test("--help shows usage, flags, and examples (exit 0)", async () => {
    const res = await runInProc(["compile", "--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("reflex compile");
    expect(res.stdout).toContain("--dry-run");
    expect(res.stdout).toContain("--json");
    expect(res.stdout).toContain("--state");
  });

  test("compiles valid skill deterministically with shadow default, Mermaid, and raw CRLF+BOM sha256", async () => {
    const work = makeTempDir();
    const skillPath = join(work, "SKILL.md");
    const outDir = join(work, "out");
    const rawBuf = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(VALID_DEPLOY_SKILL.replace(/\n/g, "\r\n"), "utf8"),
    ]);
    writeFileSync(skillPath, rawBuf);
    const expectedSha = createHash("sha256").update(rawBuf).digest("hex");

    const res = await runInProc([
      "compile",
      skillPath,
      "--deterministic",
      "--out",
      outDir,
    ]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("shadow");

    expect(existsSync(join(outDir, "ir.json"))).toBe(true);
    expect(existsSync(join(outDir, "compile-report.json"))).toBe(true);
    expect(existsSync(join(outDir, "SKILL.md"))).toBe(true);

    const report = JSON.parse(readFileSync(join(outDir, "compile-report.json"), "utf8"));
    expect(report.admitted).toBe(true);
    expect(report.sha256).toBe(expectedSha);

    const pointer = readFileSync(join(outDir, "SKILL.md"), "utf8");
    expect(pointer.length).toBeLessThan(rawBuf.length);

    const emittedMd = (report.files ?? []).filter((f: string) => f.endsWith(".md") && f !== "SKILL.md");
    expect(emittedMd.length).toBeGreaterThan(0);
    for (const file of emittedMd) {
      const target = existsSync(join(outDir, file)) ? join(outDir, file) : file;
      const text = readFileSync(target, "utf8");
      expect(text).toContain("state: shadow");
    }

    const mmdPath = join(outDir, `${emittedMd[0].replace(/\.md$/, "")}.mmd`);
    if (existsSync(mmdPath)) {
      const mmd = readFileSync(mmdPath, "utf8");
      expect(mmd).toContain("stateDiagram-v2");
    }
  });

  test("--dry-run performs zero filesystem writes", async () => {
    const work = makeTempDir();
    const skillPath = join(work, "SKILL.md");
    const outDir = join(work, "never-created");
    writeFileSync(skillPath, VALID_DEPLOY_SKILL, "utf8");

    const res = await runInProc([
      "compile",
      skillPath,
      "--dry-run",
      "--json",
      "--out",
      outDir,
    ]);
    expect(res.code).toBe(0);
    expect(existsSync(outDir)).toBe(false);

    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(true);
    expect(json.dryRun).toBe(true);
    expect(json.admitted).toBe(true);
    expect(Array.isArray(json.files)).toBe(true);
  });

  test("--state active emits active rules and --ir compiles from IR JSON", async () => {
    const work = makeTempDir();
    const skillPath = join(work, "SKILL.md");
    const out1 = join(work, "out1");
    const out2 = join(work, "out2");
    writeFileSync(skillPath, VALID_DEPLOY_SKILL, "utf8");

    const r1 = await runInProc([
      "compile",
      skillPath,
      "--out",
      out1,
      "--state",
      "active",
      "--json",
    ]);
    expect(r1.code).toBe(0);
    const j1 = JSON.parse(r1.stdout);
    expect(j1.state).toBe("active");

    const irPath = join(out1, "ir.json");
    const r2 = await runInProc([
      "compile",
      skillPath,
      "--ir",
      irPath,
      "--out",
      out2,
      "--state",
      "active",
      "--json",
    ]);
    expect(r2.code).toBe(0);
    const j2 = JSON.parse(r2.stdout);
    expect(j2.ok).toBe(true);
    expect(j2.admitted).toBe(true);
  });

  test("admission failure returns exit 1 and preserves prior compile-report.json and ir.json", async () => {
    const work = makeTempDir();
    const skillPath = join(work, "SKILL.md");
    const outDir = join(work, "out");
    writeFileSync(skillPath, VALID_DEPLOY_SKILL, "utf8");

    const okRes = await runInProc(["compile", skillPath, "--out", outDir]);
    expect(okRes.code).toBe(0);
    const priorReport = readFileSync(join(outDir, "compile-report.json"), "utf8");
    const priorIr = readFileSync(join(outDir, "ir.json"), "utf8");

    const failRes = await runInProc([
      "compile",
      skillPath,
      "--out",
      outDir,
      "--pointer-budget",
      "20",
      "--json",
    ]);
    expect(failRes.code).toBe(1);
    const parsed = JSON.parse(failRes.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.admitted).toBe(false);
    expect(parsed.errors.length).toBeGreaterThan(0);

    expect(readFileSync(join(outDir, "compile-report.json"), "utf8")).toBe(priorReport);
    expect(readFileSync(join(outDir, "ir.json"), "utf8")).toBe(priorIr);
  });

  test("--replay evaluates shadow-safety against trace JSONL", async () => {
    const work = makeTempDir();
    const skillPath = join(work, "SKILL.md");
    const tracePath = join(work, "trace.jsonl");
    const outDir = join(work, "out");
    writeFileSync(skillPath, VALID_DEPLOY_SKILL, "utf8");
    writeFileSync(
      tracePath,
      [
        JSON.stringify({ type: "user", message: { content: "deploy checklist: deploy to production" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false }] } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "git status" } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "clean", is_error: false }] } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t3", name: "Bash", input: { command: "npm run build" } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t3", content: "built", is_error: false }] } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t4", name: "Bash", input: { command: "curl -f https://app.example.com/health" } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t4", content: "200 OK", is_error: false }] } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t5", name: "Bash", input: { command: "git log -1" } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t5", content: "abc123", is_error: false }] } }),
      ].join("\n") + "\n",
      "utf8",
    );

    const res = await runInProc([
      "compile",
      skillPath,
      "--replay",
      tracePath,
      "--out",
      outDir,
      "--json",
    ]);
    expect(res.code).toBe(0);
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(true);
    expect(json.shadowSafety).toBeDefined();
  });

  test("invalid CLI arguments return exit 2", async () => {
    expect((await runInProc(["compile"])).code).toBe(2);
    expect((await runInProc(["compile", "a.md", "b.md"])).code).toBe(2);
    expect((await runInProc(["compile", "a.md", "--state", "bogus"])).code).toBe(2);
    expect((await runInProc(["compile", "a.md", "--pointer-budget", "0"])).code).toBe(2);
  });

  test("built dist/reflex-cli.js subprocess executes compile --json cleanly", () => {
    if (skipWithoutBuild()) return;
    const work = makeTempDir();
    const skillPath = join(work, "SKILL.md");
    const outDir = join(work, "out");
    writeFileSync(skillPath, VALID_DEPLOY_SKILL, "utf8");

    const proc = runBuiltCli(["compile", skillPath, "--out", outDir, "--json"]);
    expect(proc.status).toBe(0);
    const json = JSON.parse(proc.stdout);
    expect(json.ok).toBe(true);
    expect(json.admitted).toBe(true);
    expect(existsSync(join(outDir, "compile-report.json"))).toBe(true);
  });
});
