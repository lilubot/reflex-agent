// Demo 2: Deterministic SKILL.md compilation (`reflex compile`) and verified Mermaid flow graphs (`reflex flow graph`).
// Runs in an isolated temp directory (never touches ~/.reflex or the repo tree).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const CLI_PATH = join(REPO_ROOT, "dist", "reflex-cli.js");

function runNode(scriptPath, args, opts = {}) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ?? process.env,
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.error) throw res.error;
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function main() {
  assert.ok(existsSync(CLI_PATH), `Missing built CLI at ${CLI_PATH}. Run "pnpm build" first.`);

  const sandbox = mkdtempSync(join(tmpdir(), "reflex-demo2-"));
  try {
    const fakeUserHome = join(sandbox, "user-home");
    const reflexHome = join(sandbox, "reflex-home");
    const workDir = join(sandbox, "skill-work");
    const outDir = join(workDir, "compiled");
    mkdirSync(fakeUserHome, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const env = {
      ...process.env,
      HOME: fakeUserHome,
      USERPROFILE: fakeUserHome,
      REFLEX_HOME: reflexHome,
    };

    const skillPath = join(workDir, "SKILL.md");
    writeFileSync(
      skillPath,
      [
        "---",
        "name: release-check",
        "description: Use when preparing a package release or cutting a release tag.",
        "---",
        "",
        "# Release Check",
        "",
        "Before cutting a release tag or publishing packages, execute each verification gate in sequence so broken types, failing tests, or stale build outputs never ship:",
        "",
        "1. Run `pnpm typecheck` across all workspace packages and confirm zero TypeScript errors before continuing.",
        "2. Run `pnpm test` to execute the full unit and conformance suites; do not proceed if any suite fails or skips unexpectedly.",
        "3. Run `pnpm build` to regenerate bundled artifacts under `dist/` and verify every entrypoint compiles cleanly.",
        "",
        "Never skip steps or combine commands with `&&`. Only inspect `git status` if a previous release tag already exists on the current branch.",
        "",
      ].join("\n"),
      "utf8",
    );

    console.log("=== Demo 2: Skill-to-Flow Compilation (`reflex compile`) & Static Graph (`reflex flow graph`) ===");

    // 1. Dry-run JSON inspection
    const dryRes = runNode(
      CLI_PATH,
      ["compile", skillPath, "--out", outDir, "--deterministic", "--dry-run", "--json"],
      { cwd: workDir, env },
    );
    assert.equal(dryRes.status, 0, `reflex compile --dry-run failed: ${dryRes.stderr}`);
    const dryJson = JSON.parse(dryRes.stdout);
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.admitted, true);
    assert.equal(dryJson.state, "shadow");
    assert.equal(dryJson.shadowSafety.passed, true);
    assert.equal(dryJson.verification.deadlocks, 0);
    assert.equal(dryJson.verification.errors, 0);
    assert.ok(!existsSync(outDir), "Dry-run must not write output files");
    console.log(
      `[1/4] reflex compile --dry-run --json -> admitted=${dryJson.admitted} state=${dryJson.state} states=${dryJson.verification.states} transitions=${dryJson.verification.transitions}`,
    );

    // 2. Full compile emitting shadow flow, Mermaid diagram, thin pointer SKILL.md, and IR
    const compileRes = runNode(CLI_PATH, ["compile", skillPath, "--out", outDir], {
      cwd: workDir,
      env,
    });
    assert.equal(compileRes.status, 0, `reflex compile failed: ${compileRes.stderr}`);
    assert.match(compileRes.stdout, /ADMITTED \(state=shadow, mode=deterministic\)/);
    assert.match(compileRes.stdout, /shadow-safety: pass/);
    const compiledFlow = join(outDir, "release-check.md");
    const compiledMmd = join(outDir, "release-check.mmd");
    const thinPointer = join(outDir, "SKILL.md");
    assert.ok(existsSync(compiledFlow), "Expected compiled flow markdown");
    assert.ok(existsSync(compiledMmd), "Expected compiled Mermaid diagram");
    assert.ok(existsSync(thinPointer), "Expected thin pointer SKILL.md");
    assert.match(readFileSync(compiledFlow, "utf8"), /^state:\s*shadow$/m);
    console.log("[2/4] reflex compile audit box:\n" + compileRes.stdout.trimEnd());

    // 3. Emit Mermaid stateDiagram-v2 for the compiled flow
    const graphCompiledRes = runNode(
      CLI_PATH,
      ["flow", "graph", compiledFlow, "--format", "stateDiagram-v2"],
      { cwd: workDir, env },
    );
    assert.equal(graphCompiledRes.status, 0, `reflex flow graph (compiled) failed: ${graphCompiledRes.stderr}`);
    assert.match(graphCompiledRes.stdout, /^stateDiagram-v2\r?\n/);
    console.log(`[3/4] reflex flow graph (compiled flow) -> emitted ${graphCompiledRes.stdout.trim().split(/\r?\n/).length} Mermaid lines`);

    // 4. Emit nested Director subflow graph for built-in packs/ship-director/ship-director.md
    const shipDirectorPath = join(REPO_ROOT, "packs", "ship-director", "ship-director.md");
    const graphDirectorRes = runNode(
      CLI_PATH,
      ["flow", "graph", shipDirectorPath, "--format", "stateDiagram-v2", "--json"],
      { cwd: REPO_ROOT, env },
    );
    assert.equal(graphDirectorRes.status, 0, `reflex flow graph (ship-director) failed: ${graphDirectorRes.stderr}`);
    const graphJson = JSON.parse(graphDirectorRes.stdout);
    assert.equal(graphJson.ok, true);
    assert.equal(graphJson.check.errors.length, 0);
    assert.ok(graphJson.check.reachable > 0);
    assert.ok(graphJson.check.transitions > 0);
    assert.match(graphJson.mermaid, /stateDiagram-v2/);
    assert.match(graphJson.mermaid, /state tdd \{/);
    assert.match(graphJson.mermaid, /state preflight \{/);
    console.log(
      `[4/4] reflex flow graph packs/ship-director/ship-director.md -> reachable=${graphJson.check.reachable} transitions=${graphJson.check.transitions} errors=${graphJson.check.errors.length} (nested tdd + preflight subflows)`,
    );
    console.log("Demo 2 PASSED.");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

main();
