import { expect, test } from "bun:test";
import { CCSessionDriver, ccBlockReason, ccIsBlocked } from "../e2e/lib/cc-driver.ts";
import { createSandbox } from "../e2e/lib/sandbox.ts";

test("immediate negative gate loads and denies only its matching call", async () => {
 const sb = createSandbox();
 try {
  sb.writePackFile("gating", "deny-unsafe.md", "---\non: tool\nmatch: tool~^bash$,command~^echo deny$\ndo: block\n---\nImmediate gate refused the call.\n");
  const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "immediate-gate" });
  await cc.sessionStart();
  expect(ccIsBlocked((await cc.preToolUse("Bash", { command: "echo allow" })).output)).toBe(false);
  const blocked = await cc.preToolUse("Bash", { command: "echo deny" });
  expect(ccIsBlocked(blocked.output)).toBe(true);
  expect(ccBlockReason(blocked.output)).toContain("Immediate gate refused the call.");
  expect(sb.readLogsOfKind("fired").find((r) => r.call === blocked.callId)).toMatchObject({
   reflex: "deny-unsafe", action: "block", delivered: true, shadow: false,
  });
 } finally { sb.cleanup(); }
});
