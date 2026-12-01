import { expect, test } from "bun:test";
import { join } from "node:path";
import { createSandbox } from "../e2e/lib/sandbox.ts";

test("E2E CLI preserves a caught case failure and exits nonzero", () => {
 const sb = createSandbox();
 try {
  const absentTemp = join(sb.root, "missing-tmp");
  const run = Bun.spawnSync([process.execPath, join(sb.repoRoot, "test/e2e/runner.ts"), "--filter", "T1-R4-01", "--json"], {
   cwd: sb.repo,
   env: { ...process.env, TMPDIR: absentTemp, TMP: absentTemp, TEMP: absentTemp },
  });
  expect(run.exitCode).toBe(1);
  expect(JSON.parse(run.stdout.toString())).toMatchObject({
   total: 1, passed: 0, failed: 1, skipped: 0,
   results: [{ id: "T1-R4-01", status: "FAIL", message: expect.stringContaining("ENOENT") }],
  });
 } finally { sb.cleanup(); }
});
