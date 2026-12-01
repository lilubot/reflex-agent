import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const repo = resolve(dirname(import.meta.path), "..", "..");
const root = mkdtempSync(join(tmpdir(), "reflex-consumer-cleanup-"));
afterAll(() => rmSync(root, { recursive: true, force: true }), 120_000);

// A separate process owns each module mock: no change to the full suite's imported runner.
function preload(dir: string, module: string, cleanupVerified: boolean): string {
 const file = join(dir, "preload.ts");
 writeFileSync(file, `import { mock } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
mock.module(${JSON.stringify(module)}, () => ({ runProcess: async (_command, _args, { env }) => {
 if (env.REFLEX_HOME) {
  mkdirSync(join(env.REFLEX_HOME, "log"), { recursive: true });
  writeFileSync(join(env.REFLEX_HOME, "log", "fixture.jsonl"), JSON.stringify({kind:"fired",reflex:"block-npm",action:"block",delivered:true})+"\\n");
 }
 return { code:0, stdout:"", stderr:"", timedOut:false, cleanupVerified:${cleanupVerified} };
}}));
`);
 return file;
}

function fresh(label: string): string {
 const dir = join(root, label);
 mkdirSync(dir, { recursive: true });
 return dir;
}

test("the OMP smoke CLI cannot pass a valid scenario when process cleanup is unverified", () => {
 for (const verified of [true, false]) {
  const dir = fresh(`smoke-${verified}`);
  const scripts = join(dir, "scripts");
  mkdirSync(scripts);
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "reflex.js"), "// Never loaded: the OMP process boundary is injected.\n");
  // Execute unchanged production CLI bytes with an isolated dist, not the checkout's build artifact.
  for (const name of ["smoke-omp.mjs", "smoke-process.mjs"]) cpSync(join(repo, "scripts", name), join(scripts, name));
  const result = spawnSync(process.execPath, [
   "--preload", preload(dir, join(scripts, "smoke-process.mjs"), verified),
   join(scripts, "smoke-omp.mjs"), "--only", "S1",
  ], { encoding: "utf8", timeout: 60_000, env: { ...process.env, OMP_BIN: process.execPath, SMOKE_MODEL: "fixture/local" } });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(verified ? 0 : 1);
  expect(result.stdout).toMatch(verified ? /S1\s+PASS/ : /S1\s+FAIL/);
 }
}, 120_000);
