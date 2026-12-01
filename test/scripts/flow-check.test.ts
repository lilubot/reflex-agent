import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runFlowCheck } from "../e2e/lib/cli-driver.ts";
import { createSandbox } from "../e2e/lib/sandbox.ts";

test("flow:check rejects an invalid matcher in an otherwise valid flow", () => {
 const sb = createSandbox();
 try {
  const flow = readFileSync(join(sb.repoRoot, "test/e2e/fixtures/packs/sample-ship/ship-flow.md"), "utf8");
  const path = sb.writeFile("sample.md", flow);
  const valid = runFlowCheck([path], { cwd: sb.repo });
  expect(valid.status).toBe(0);
  expect(valid.stdout).toContain("sample.md: ok");
  sb.writeFile(path, flow.replace("text~\\bship\\b", "text~["));
  const invalid = runFlowCheck([path], { cwd: sb.repo });
  expect(invalid.status).toBe(1);
  expect(invalid.stdout).toMatch(/sample\.md: invalid.*regex/i);
 } finally { sb.cleanup(); }
});
