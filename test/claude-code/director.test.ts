import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { journalPath, readJournal } from "../../src/claude-code/journal.ts";
import { FLOW_TYPE, FLOW_STUCK_TYPE } from "../../src/runtime/index.ts";
import type { FlowSnapshot } from "../../src/types.ts";

const REPO = join(import.meta.dir, "..", "..");
const MAIN = join(REPO, "src", "claude-code", "main.ts");
let home = "";
let root = "";
const session = "director-process";
beforeEach(() => {
 home = mkdtempSync(join(tmpdir(), "reflex-cc-director-home-"));
 root = mkdtempSync(join(tmpdir(), "reflex-cc-director-root-"));
 for (const name of ["director-shadow.md", "review-shadow-child.md"]) {
  writeFileSync(join(home, name), readFileSync(join(REPO, "conformance", "flows", name), "utf8").replace("state: shadow\n", ""));
 }
 writeFileSync(join(home, "config.json"), JSON.stringify({ flowStuckAfter: 2, maxStopBlocks: 10 }));
});
afterEach(() => {
 rmSync(home, { recursive: true, force: true });
 rmSync(root, { recursive: true, force: true });
});

function hook(event: string, extra: Record<string, unknown> = {}) {
 const run = spawnSync(process.execPath, [MAIN, "hook", event], {
  input: JSON.stringify({ session_id: session, cwd: root, hook_event_name: event, ...extra }),
  env: { ...process.env, REFLEX_HOME: home, REFLEX_PAUSED: "0" }, encoding: "utf8",
 });
 expect(run.status).toBe(0);
 expect(existsSync(`${journalPath(home, session)}.lock`)).toBe(false);
 return run.stdout.trim() ? JSON.parse(run.stdout) as Record<string, unknown> : undefined;
}
const snapshot = (): FlowSnapshot => {
 // These fixture journal entries are emitted by the real hook process.
 return readJournal(journalPath(home, session)).filter((entry) => entry.customType === FLOW_TYPE).at(-1)!.data as FlowSnapshot;
};

describe("Director fresh Claude Code hooks", () => {
 test("keeps root/leaf admission and owner atomic across one process per event", () => {
  expect(JSON.stringify(hook("UserPromptSubmit", { prompt: "review-shadow" }))).toContain('step \\"inspect\\"');
  const initial = snapshot();
  expect(initial.stack?.frames.map((frame) => frame.key)).toEqual(["user/director-shadow", "user/review-shadow-child"]);
  hook("PreToolUse", { tool_name: "Bash", tool_use_id: "review", tool_input: { command: "tool review" } });
  const result = hook("PostToolUse", { tool_name: "Bash", tool_use_id: "review", tool_input: {}, tool_response: { stdout: "wait", stderr: "" } });
  expect(JSON.stringify(result ?? null)).not.toContain('step \\"pending\\"');
  const batch = hook("PostToolBatch", { tool_calls: [] });
  expect(JSON.stringify(batch)).toContain('step \\"await-review\\"');
  const saved = snapshot();
  expect(saved.key).toBe(initial.key);
  expect(saved.run.gen).toBe(initial.run.gen);
  expect(saved.run).toMatchObject({ hash: initial.run.hash, active: true, facts: expect.any(Object), stuck: expect.any(Number) });
  expect(saved.stack?.frames).toEqual([{ key: saved.key, run: saved.run }]);
  expect(saved.stack?.yieldOwner).toEqual({ flow: saved.key, step: "await-review", owner: "alice", terminal: "wait" });
  expect(hook("Stop", { stop_hook_active: false, last_assistant_message: "Finished." })?.decision).not.toBe("block");
  const status = spawnSync(process.execPath, [MAIN, "status", root], { env: { ...process.env, REFLEX_HOME: home }, encoding: "utf8" });
  expect(status.status).toBe(0);
  expect(status.stdout).toContain("alice");
  expect(status.stdout).toContain("await-review");
 });

 test("preserves force attempts under the journal lock and emits one machine failure", () => {
  hook("UserPromptSubmit", { prompt: "review-shadow" });
  expect(hook("Stop", { stop_hook_active: false })?.decision).toBe("block");
  expect(snapshot().stack?.force).toMatchObject({ stage: "block", attempts: 1 });
  expect(hook("Stop", { stop_hook_active: false })?.decision).toBe("block");
  expect(snapshot().stack?.force?.attempts).toBe(2);
  expect(hook("Stop", { stop_hook_active: false })?.decision).not.toBe("block");
  expect(snapshot().stack?.disposition).toBe("Fail");
  const entries = readJournal(journalPath(home, session));
  const failures = entries.filter((entry) => entry.customType === FLOW_STUCK_TYPE);
  expect(failures).toHaveLength(1);
  expect(failures[0]!.data).toMatchObject({ key: "user/director-shadow", leaf: "user/review-shadow-child", disposition: "Fail", needs_owner: true });
  hook("Stop", { stop_hook_active: false });
  expect(readJournal(journalPath(home, session)).filter((entry) => entry.customType === FLOW_STUCK_TYPE)).toHaveLength(1);
 });

 test("re-entry invalidates the original leaf call, and pause does not consume attempts", () => {
  hook("UserPromptSubmit", { prompt: "review-shadow" });
  hook("PreToolUse", { tool_name: "Bash", tool_use_id: "old", tool_input: { command: "tool review" } });
  const old = snapshot();
  hook("UserPromptSubmit", { prompt: "review-shadow" });
  hook("PostToolUse", { tool_name: "Bash", tool_use_id: "old", tool_input: {}, tool_response: { stdout: "done", stderr: "" } });
  expect(snapshot().run.gen).not.toBe(old.run.gen);
  expect(snapshot().stack?.frames).toHaveLength(2);
  mkdirSync(join(home, "claude-code"), { recursive: true });
  writeFileSync(join(home, "claude-code", "paused"), "");
  hook("Stop", { stop_hook_active: false });
  expect(snapshot().stack?.force?.attempts).toBe(0);
  rmSync(join(home, "claude-code", "paused"));
  expect(hook("Stop", { stop_hook_active: false })?.decision).toBe("block");
  expect(snapshot().stack?.force?.attempts).toBe(1);
 });

 test("postmerge child edit discards the stack durably; restoring the child bytes cannot resurrect it", () => {
  const child = join(home, "review-shadow-child.md");
  const original = readFileSync(child, "utf8");
  hook("UserPromptSubmit", { prompt: "review-shadow" });
  expect(snapshot().stack?.frames).toHaveLength(2);
  writeFileSync(child, original.replace("Review the evidence", "Review all the evidence"));
  expect(hook("Stop", { stop_hook_active: false })?.decision).not.toBe("block"); // the edited child's stack is discarded
  writeFileSync(child, original);
  expect(hook("Stop", { stop_hook_active: false })?.decision).not.toBe("block"); // no new activation: the old generation stays dead
 });
});
