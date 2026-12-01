import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import reflex from "../../src/omp/index.ts";
import { FLOW_TYPE, FLOW_STUCK_TYPE } from "../../src/runtime/index.ts";
import type { FlowSnapshot } from "../../src/types.ts";
import { makePi } from "./fake-host.ts";

type FileSpec = { content: string } | { from: string; replace?: [string, string][] };
type CorpusRow = { id: string; files: Record<string, FileSpec>; config?: Record<string, unknown> };
const DIR = join(import.meta.dir, "..", "..", "conformance");
const corpus: CorpusRow[] = readFileSync(join(DIR, "flows.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
let home = "";
let root = "";
let previousHome: string | undefined;

beforeEach(() => {
 home = mkdtempSync(join(tmpdir(), "reflex-director-home-"));
 root = mkdtempSync(join(tmpdir(), "reflex-director-root-"));
 previousHome = process.env.REFLEX_HOME;
 process.env.REFLEX_HOME = home;
});
afterEach(() => {
 if (previousHome === undefined) delete process.env.REFLEX_HOME;
 else process.env.REFLEX_HOME = previousHome;
 rmSync(home, { recursive: true, force: true });
 rmSync(root, { recursive: true, force: true });
});

async function setup(id = "director-three-outcome-wait") {
 const row = corpus.find((item) => item.id === id)!;
 for (const [name, spec] of Object.entries(row.files)) {
  let content = "content" in spec ? spec.content : readFileSync(join(DIR, spec.from), "utf8");
  if ("from" in spec) for (const [from, to] of spec.replace ?? []) content = content.replace(from, to);
  mkdirSync(dirname(join(home, name)), { recursive: true });
  writeFileSync(join(home, name), content);
 }
 if (row.config) writeFileSync(join(home, "config.json"), JSON.stringify(row.config));
 const h = makePi(root);
 reflex(h.pi);
 await h.emit("session_start", {});
 return h;
}
type Host = Awaited<ReturnType<typeof setup>>;
const prompt = (h: Host, text = "review-shadow") => h.emit("before_agent_start", { prompt: text, systemPrompt: "system" });
const tool = (h: Host, id = "review", command = "tool review") => h.emit("tool_call", { toolName: "bash", toolCallId: id, input: { command } });
const result = (h: Host, id = "review", text = "wait") => h.emit("tool_result", { toolName: "bash", toolCallId: id, content: [{ type: "text", text }], isError: false });
const stop = (h: Host) => h.emit("session_stop", { text: "Finished." });
const snapshot = (h: Host): FlowSnapshot => {
 // Entries are emitted in-process by the runtime, not supplied by an outside host.
 return h.entries().filter((entry) => entry.customType === FLOW_TYPE).at(-1)!.data as FlowSnapshot;
};
const failures = (h: Host) => h.entries().filter((entry) => entry.customType === FLOW_STUCK_TYPE);

describe("Director OMP adapter", () => {
 test("settles one root snapshot, preserves the legacy envelope and shows its owner in status", async () => {
  const h = await setup();
  expect(JSON.stringify(await prompt(h))).toContain('step \\"inspect\\"');
  await tool(h);
  const reply = JSON.stringify(await result(h));
  expect(reply).toContain('step \\"await-review\\"');
  expect(reply).not.toContain('step \\"pending\\"');
  const saved = snapshot(h);
  expect(saved.key).toBe("user/director-shadow");
  expect(saved.run).toMatchObject({ active: true, hash: expect.any(String), gen: expect.any(String), facts: expect.any(Object), stuck: expect.any(Number) });
  expect(saved.stack?.frames).toEqual([{ key: saved.key, run: saved.run }]);
  expect(saved.stack?.yieldOwner).toEqual({ flow: saved.key, step: "await-review", owner: "alice", terminal: "wait" });
  expect(h.entries().filter((entry) => entry.customType === FLOW_TYPE).every((entry) => {
   const data = entry.data;
   return data !== null && typeof data === "object" && "key" in data && data.key === saved.key;
  })).toBe(true);
  expect(await stop(h)).toBeUndefined();
  await h.command()!.handler("status", h.ctx);
  expect(h.notifies.at(-1)).toContain("alice");
  expect(h.notifies.at(-1)).toContain("await-review");
 });

 test.each(["Yield", "Fail"] as const)("retains every legacy Run field while serializing %s", async (outcome) => {
  const h = await setup();
  await prompt(h);
  const saved = structuredClone(snapshot(h));
  Object.assign(saved.run, { injected: "review-child", stuck: 0, blocks: 0, braked: false, err: "a".repeat(64), seq: 7, seen: ["review-child"] });
  saved.stack!.frames[0]!.run = saved.run;
  h.useBranch([...h.entries(), { type: "custom", customType: FLOW_TYPE, data: saved }]);
  await h.emit("session_branch", {});
  if (outcome === "Yield") {
   await tool(h);
   await result(h);
  } else {
   await stop(h);
   await stop(h);
   await stop(h);
   await stop(h);
  }
  const next = snapshot(h);
  expect(next.stack?.disposition).toBe(outcome);
  for (const field of ["hash", "active", "gen", "facts", "injected", "stuck", "blocks", "braked", "err", "seq", "seen"]) expect(next.run).toHaveProperty(field);
  expect(next.key).toBe(saved.key);
  expect(next.run.gen).toBe(saved.run.gen);
  expect(next.run.seq).toBe(7);
  expect(next.stack?.frames[0]).toEqual({ key: next.key, run: next.run });
 });

 test("real host refusals fail open once with needs_owner and no native capability", async () => {
  const h = await setup("director-fail-native-unknown");
  await prompt(h, "go");
  expect(await stop(h)).toMatchObject({ decision: "block" });
  expect(await tool(h, "unrelated", "tool unrelated")).toMatchObject({ block: true });
  expect(await stop(h)).toBeUndefined();
  expect(snapshot(h).stack?.disposition).toBe("Fail");
  expect(failures(h)).toHaveLength(1);
  expect(failures(h)[0]!.data).toMatchObject({ key: "user/director", leaf: "user/review", disposition: "Fail", needs_owner: true });
  expect(await stop(h)).toBeUndefined();
  expect(failures(h)).toHaveLength(1);
 });

 test("selected branches restore owner and force stage without joining child snapshots", async () => {
  const h = await setup();
  await prompt(h);
  await stop(h);
  const beforeReturn = structuredClone(h.entries());
  await tool(h);
  await result(h);
  const yielded = structuredClone(h.entries());
  h.useBranch(beforeReturn);
  await h.emit("session_branch", {});
  expect(snapshot(h).stack?.frames.map((frame) => frame.key)).toEqual(["user/director-shadow", "user/review-shadow-child"]);
  expect(await stop(h)).toMatchObject({ decision: "block" });
  expect(snapshot(h).stack?.force).toMatchObject({ stage: "block", attempts: 2 });
  expect(snapshot(h).stack?.yieldOwner).toBeUndefined();
  h.useBranch(yielded);
  await h.emit("session_branch", {});
  expect(await stop(h)).toBeUndefined();
  expect(snapshot(h).stack?.yieldOwner?.owner).toBe("alice");
 });

 test("pause preserves the force attempt, and resume continues the saved stage", async () => {
  const h = await setup("director-fail-native-unknown");
  await prompt(h, "go");
  await stop(h);
  expect(snapshot(h).stack?.force).toMatchObject({ stage: "block", attempts: 1 });
  await h.command()!.handler("pause", h.ctx);
  expect(await stop(h)).toBeUndefined();
  expect(await tool(h, "paused", "tool unrelated")).toBeUndefined();
  expect(snapshot(h).stack?.force).toMatchObject({ stage: "block", attempts: 1 });
  await h.command()!.handler("resume", h.ctx);
  expect(await stop(h)).toMatchObject({ decision: "block" });
  expect(snapshot(h).stack?.force?.attempts).toBe(2);
 });

 test("a malformed root copy discards the whole stack rather than trusting the leaf", async () => {
  const h = await setup();
  await prompt(h);
  const saved = structuredClone(snapshot(h));
  saved.stack!.frames[0]!.run = { ...saved.stack!.frames[0]!.run, gen: "different-root-generation" };
  h.useBranch([{ type: "custom", customType: FLOW_TYPE, data: saved }]);
  await h.emit("session_branch", {});
  expect(await stop(h)).toBeUndefined();
  expect(h.notifies.join("\n")).toMatch(/discard|invalid/i);
 });

 test.each(["change", "remove"])("a child %s discards the whole stack only once", async (operation) => {
  const h = await setup();
  await prompt(h);
  const child = join(home, "review-shadow-child.md");
  if (operation === "remove") rmSync(child);
  else writeFileSync(child, readFileSync(child, "utf8").replace("Review completed.", "Review is complete."));
  await h.command()!.handler("status", h.ctx);
  expect(await stop(h)).toBeUndefined();
  const notices = h.notifies.filter((notice) => /discard/i.test(notice));
  expect(notices).toHaveLength(1);
  await h.command()!.handler("status", h.ctx);
  expect(await stop(h)).toBeUndefined();
  expect(h.notifies.filter((notice) => /discard/i.test(notice))).toHaveLength(1);
 });
});
