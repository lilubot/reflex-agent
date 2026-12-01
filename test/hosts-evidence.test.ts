import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

test("unknown host capabilities retain raw evidence without enforcement", () => {
 // A separate process keeps the synthetic rulebook out of the shared module cache.
 const result = spawnSync(process.execPath, ["--eval", `
  import assert from "node:assert/strict";
  import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
  import { tmpdir } from "node:os";
  import { join } from "node:path";
  import source from "./data/hosts.json";
  source.rules.length = 0;
  // Dynamic imports must follow the replacement so module initialization sees the synthetic rulebook.
  const { default: reflex } = await import("./src/omp/index.ts");
  const { makePi } = await import("./test/omp/fake-host.ts");
  const { runHook } = await import("./src/claude-code/hook.ts");
  const root = mkdtempSync(join(tmpdir(), "reflex-unknown-host-"));
  const rows = home => readdirSync(join(home, "log")).flatMap(name => readFileSync(join(home, "log", name), "utf8").trim().split("\\n").map(JSON.parse));
  try {
   const home = join(root, "omp");
   process.env.REFLEX_HOME = home;
   const fake = makePi(root);
   reflex(fake.pi);
   await fake.emit("session_start", {});
   await fake.emit("tool_result", { toolName: "bash", isError: true, content: [{ type: "text", text: "failed" }] });
   assert.equal(await fake.emit("session_stop", { text: "finished", reason: "stop" }), undefined);
   assert.equal(rows(home).find(row => row.kind === "result").error, true);
   assert.equal(rows(home).find(row => row.kind === "stop").text, "finished");
   assert.deepEqual(fake.messages, []);
   const ccHome = join(root, "cc");
   const hook = (event, extra = {}) => runHook(event, JSON.stringify({ session_id: "unknown", cwd: root, ...extra }), { home: ccHome, git: () => undefined });
   await hook("SessionStart");
   assert.equal(await hook("UserPromptSubmit", { prompt: "/ship" }), undefined);
   assert.equal(await hook("Stop", { last_assistant_message: "finished" }), undefined);
   assert.deepEqual(rows(ccHome).filter(row => ["prompt", "stop"].includes(row.kind)).map(row => [row.kind, row.text]), [["prompt", "/ship"], ["stop", "finished"]]);
  } finally { rmSync(root, { recursive: true, force: true }); }
 `], { cwd: join(import.meta.dir, ".."), encoding: "utf8" });
 expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
});
test("postmerge: unknown prompt capability keeps raw prompt evidence but never injects, spends, or starts flows", () => {
 // Same isolation as above: the empty rulebook must be in place before module initialization.
 const result = spawnSync(process.execPath, ["--eval", `
  import assert from "node:assert/strict";
  import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
  import { tmpdir } from "node:os";
  import { join } from "node:path";
  import source from "./data/hosts.json";
  source.rules.length = 0;
  const { default: reflex } = await import("./src/omp/index.ts");
  const { makePi } = await import("./test/omp/fake-host.ts");
  const root = mkdtempSync(join(tmpdir(), "reflex-unknown-prompt-"));
  const rows = home => readdirSync(join(home, "log")).flatMap(name => readFileSync(join(home, "log", name), "utf8").trim().split("\\n").map(JSON.parse));
  try {
   const home = join(root, "omp");
   mkdirSync(join(home, "packs", "p"), { recursive: true });
   process.env.REFLEX_HOME = home;
   writeFileSync(join(home, "hint.md"), "---\\non: prompt\\nmatch: ^go$\\ndo: inject\\nonce: session\\n---\\nPrompt checklist.\\n");
   writeFileSync(join(home, "packs", "p", "work.md"), "---\\nflow: 1\\nstart: prompt text~^go$\\n---\\n## facts\\nx: yes\\n## work\\nwhen: x=?\\nact: command~^tool work$\\nok: => x=yes\\nFlow step.\\n## fin\\nwhen: x=yes\\nterminal: done\\nDone.\\n");
   const fake = makePi(root);
   reflex(fake.pi);
   await fake.emit("session_start", {});
   assert.equal(await fake.emit("input", { text: "go" }), undefined);
   // Neither the rule injection nor the flow step may be returned.
   assert.equal(await fake.emit("before_agent_start", { prompt: "go", systemPrompt: "" }), undefined);
   assert.deepEqual(rows(home).filter(row => row.kind === "prompt").map(row => row.text), ["go"]);
   assert.deepEqual(rows(home).filter(row => row.kind === "fired" || row.kind === "flow"), []);
   assert.deepEqual(fake.entries().filter(entry => entry.customType === "dev.reflex.spent"), []);
   assert.deepEqual(fake.messages, []);
   // The prompt-capability gate leaves tool and stop evidence-only behavior as it was.
   assert.equal(await fake.emit("tool_call", { toolName: "bash", toolCallId: "c1", input: { command: "other" } }), undefined);
   assert.equal(await fake.emit("session_stop", { text: "finished", reason: "stop" }), undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
 `], { cwd: join(import.meta.dir, ".."), encoding: "utf8" });
 expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
});
