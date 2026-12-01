import { expect, test } from "bun:test";
import { join } from "node:path";
import { startOmpDriver } from "../e2e/lib/omp-driver.ts";
import { createSandbox } from "../e2e/lib/sandbox.ts";

test("host denies absolute, relative, and bare writes outside .cursor but allows its check command", async () => {
 const sb = createSandbox();
 try {
  sb.writePackFile("bindings", "outside.md", "---\non: tool\nmatch: outside~(?:^|\\n)(?:edit|write)\\s\ndo: block\n---\nOutside the bound host root.\n");
  const check = sb.writeRepoFile(".cursor/check.cjs", 'console.log("cursor check ran");\n');
  const cwd = join(sb.repo, ".cursor");
  const omp = await startOmpDriver({
   cwd: sb.repo, home: sb.home, sessionId: "read-only-host",
   agent: { kind: "sub", id: "CursorCheck", name: "task", depth: 1, parentId: "Main" },
   branch: [{ type: "session_init", task: `Run the check.\nreflex-bind: write=${cwd}` }],
  });
  for (const path of [join(sb.root, "outside.ts"), "../outside.ts", "outside.ts"]) {
   const call = await omp.toolCall("write", { path, content: "x" });
   expect(call.result).toMatchObject({ block: true, reason: expect.stringContaining("Outside the bound host root.") });
  }
  expect((await omp.toolCall("write", { path: check, content: "x" })).result).toBeUndefined();
  expect((await omp.toolCall("bash", { command: "node .cursor/check.cjs" })).result).toBeUndefined();
  const run = Bun.spawnSync(["node", ".cursor/check.cjs"], { cwd: sb.repo });
  expect(run.exitCode).toBe(0);
  expect(run.stdout.toString().trim()).toBe("cursor check ran");
 } finally { sb.cleanup(); }
});
