import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCliMain } from "../../src/cli/main.ts";
import { skipWithoutBuild } from "../built-artifact.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const BUILT_CLI = join(REPO_ROOT, "dist", "reflex-cli.js");

const temps: string[] = [];

function makeTempDir(prefix = "reflex-cli-graph-"): string {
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

const STANDALONE_FLOW = `---
flow: 1
start: prompt deploy
state: active
---
## facts
tested: pass

## ready
when: tested=pass
terminal: done
Deployment verified.

## run-tests
when: tested=?
act: tool~^bash$,command~npm test
ok: => tested=pass
Run tests first.
`;

const UNREACHABLE_FLOW = `---
flow: 1
start: prompt ship
state: active
---
## facts
step: orphan | done

## done
when: step=done
terminal: done
Finished.

## go
when: step=?
act: tool~^bash$,command~npm test
ok: => step=done
Run tests.

## dead
when: step=orphan
act: tool~^bash$,command~echo unreachable
ok: => step=done
Never reached.
`;

describe("reflex flow graph CLI", () => {
  test("--help shows usage, flags, and examples (exit 0)", async () => {
    const res = await runInProc(["flow", "graph", "--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("reflex flow graph");
    expect(res.stdout).toContain("--format");
    expect(res.stdout).toContain("--scope");
    expect(res.stdout).toContain("--json");
  });

  test("emits stateDiagram-v2 by default and flowchart TD with --format flowchart", async () => {
    const work = makeTempDir();
    const flowPath = join(work, "simple-flow.md");
    writeFileSync(flowPath, STANDALONE_FLOW, "utf8");

    const r1 = await runInProc(["flow", "graph", flowPath]);
    expect(r1.code).toBe(0);
    expect(r1.stdout).toContain("stateDiagram-v2");
    expect(r1.stdout).toContain("run-tests");
    expect(r1.stdout).toContain("ready --> [*]");

    const r2 = await runInProc(["flow", "graph", flowPath, "--format", "flowchart"]);
    expect(r2.code).toBe(0);
    expect(r2.stdout).toContain("flowchart TD");
    expect(r2.stdout).toContain("run-tests");
    expect(r2.stdout).toContain("ready");
  });

  test("Director flow graph expands pack/tdd-child and pack/preflight-check with --json", async () => {
    const home = makeTempDir("reflex-home-packs-");
    mkdirSync(join(home, "packs", "tdd-rail"), { recursive: true });
    mkdirSync(join(home, "packs", "release-subroutines"), { recursive: true });
    mkdirSync(join(home, "packs", "ship-director"), { recursive: true });

    writeFileSync(
      join(home, "packs", "tdd-rail", "tdd-child.md"),
      `---
flow: 1
start: parent
---
## facts
phase: red | green

## passed
when: phase=green
terminal: done
TDD passed.

## repro
when: phase=?
act: tool~^bash$,command~bun test
ok: => phase=green
fail: => phase=red
Run failing test.

## green
when: phase=red
act: tool~^bash$,command~bun test
ok: => phase=green
Make test pass.
`,
      "utf8",
    );
    writeFileSync(
      join(home, "packs", "release-subroutines", "preflight-check.md"),
      `---
flow: 1
start: parent
---
## facts
checks: pass

## preflight-ok
when: checks=pass
terminal: done
Preflight ok.

## run-checks
when: checks=?
act: tool~^bash$,command~pnpm check
ok: => checks=pass
Run checks.
`,
      "utf8",
    );
    const directorPath = join(home, "packs", "ship-director", "ship-director.md");
    writeFileSync(
      directorPath,
      `---
flow: 1
start: prompt ship
state: active
---
## facts
checkpoint: ok
shipped: yes

## ship-done
when: shipped=yes
terminal: done
Shipped!

## tdd
when: tdd-child=?
run: pack/tdd-child
TDD child passed.

## checkpoint
when: tdd-child=done, checkpoint=?
act: tool~^bash$,command~git status
ok: => checkpoint=ok
Check status.

## preflight
when: tdd-child=done, checkpoint=ok, preflight-check=?
run: pack/preflight-check
Preflight subroutine passed.

## ship
when: tdd-child=done, checkpoint=ok, preflight-check=done, shipped=?
act: tool~^bash$,command~git push
ok: => shipped=yes
Push release.
`,
      "utf8",
    );

    const res = await runInProc(["flow", "graph", directorPath, "--home", home, "--json"]);
    expect(res.code).toBe(0);
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(true);
    expect(json.flow.id).toBe("ship-director");
    expect(json.mermaid).toContain("stateDiagram-v2");
    expect(json.mermaid).toContain("tdd");
    expect(json.mermaid).toContain("checkpoint");
    expect(json.mermaid).toContain("preflight");
    expect(json.mermaid).toContain("ship-done");
    const subKeys = json.graph.subflows.map((s: { baseKey: string }) => s.baseKey);
    expect(subKeys).toContain("pack/tdd-child");
    expect(subKeys).toContain("pack/preflight-check");
  });

  test("returns exit 1 on unreachable flow state (E2), missing file, or non-flow rule", async () => {
    const work = makeTempDir();
    const broken = join(work, "broken.md");
    const nonFlow = join(work, "rule.md");
    writeFileSync(broken, UNREACHABLE_FLOW, "utf8");
    writeFileSync(nonFlow, "---\non: tool\ndo: inject\nmatch: tool~^bash$\n---\nNot a flow.\n", "utf8");

    const rBroken = await runInProc(["flow", "graph", broken, "--json"]);
    expect(rBroken.code).toBe(1);
    const jBroken = JSON.parse(rBroken.stdout);
    expect(jBroken.ok).toBe(false);
    expect(jBroken.errors.some((e: { code: string }) => e.code === "E3")).toBe(true);

    const rMissing = await runInProc(["flow", "graph", join(work, "missing.md")]);
    expect(rMissing.code).toBe(1);

    const rRule = await runInProc(["flow", "graph", nonFlow]);
    expect(rRule.code).toBe(1);
  });

  test("returns exit 2 on invalid arguments", async () => {
    expect((await runInProc(["flow", "graph"])).code).toBe(2);
    expect((await runInProc(["flow", "graph", "a.md", "--format", "dot"])).code).toBe(2);
    expect((await runInProc(["flow", "graph", "a.md", "--scope", "global"])).code).toBe(2);
  });

  test("built dist/reflex-cli.js subprocess runs flow graph cleanly", () => {
    if (skipWithoutBuild()) return;
    const work = makeTempDir();
    const flowPath = join(work, "simple-flow.md");
    writeFileSync(flowPath, STANDALONE_FLOW, "utf8");

    const proc = runBuiltCli(["flow", "graph", flowPath, "--json"]);
    expect(proc.status).toBe(0);
    const json = JSON.parse(proc.stdout);
    expect(json.ok).toBe(true);
    expect(json.mermaid).toContain("stateDiagram-v2");
  });
});
