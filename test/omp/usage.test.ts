import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { projectKey } from "../../src/core/index.ts";
import { createReflexExtension } from "../../src/omp/index.ts";
import { OmpUsage } from "../../src/omp/usage.ts";
import type { LogRow } from "../../src/types.ts";
import captured from "./fixtures/usage-captured.json";
import { makePi } from "./fake-host.ts";

// Captured usage is unchanged. Mutations below are explicitly synthetic edge cases,
// not claims that a host reported those values. Fixture provenance names checked sources.
const entry = (id = "aaaaaaaa"): SessionEntry => {
 const value = structuredClone(captured.entry);
 value.id = id;
 value.message.responseId = `resp_fixture_${id}`;
 return value;
};
const totals = { tokens_in: 14975, tokens_out: 249, cost_usd: 0.03244, cost_basis: "estimate", model: "openai-codex/gpt-6.1-sol" } as const;

 describe("OMP writer usage collector", () => {
 test("uses a monotonic writer clock and replaces completed observations by stable entry id", () => {
  const fake = makePi(".");
  let now = 100;
  const usage = new OmpUsage(() => now);
  usage.bind("writer", fake.ctx);
  const first = entry();
  fake.useBranch([first]);
  usage.collect("writer", { message: first.message }, fake.ctx);
  usage.collect("writer", { message: first.message }, fake.ctx);
  const revision = entry();
  revision.message!.usage!.output = 300;
  revision.message!.usage!.cacheRead = 20;
  revision.message!.usage!.cacheWrite = 5;
  fake.useBranch([revision]);
  // Payload usage is NOT an additional observation: the branch is the sole source.
  usage.collect("writer", { message: { ...revision.message!, usage: { input: 999999 } } }, fake.ctx);
  now = 145.75;
  expect(usage.finish("writer")).toEqual({ ...totals, tokens_in: 15000, tokens_out: 300, elapsed_ms: 45 });
  expect(usage.finish("writer")).toEqual({});
 });

 test("startup high-water excludes inherited messages, even when they are revised", () => {
  const inherited = entry("inherited");
  const fake = makePi(".", { branch: [inherited] });
  const usage = new OmpUsage(() => 0);
  usage.bind("writer", fake.ctx);
  inherited.message!.usage!.output = 999;
  const own = entry("own");
  fake.useBranch([inherited, own]);
  usage.collect("writer", { message: own.message }, fake.ctx);
  expect(usage.finish("writer")).toEqual({ ...totals, elapsed_ms: 0 });
 });

 test("independent incomplete token coverage and mixed models are absent, not zero", () => {
  const fake = makePi(".");
  const usage = new OmpUsage(() => 0);
  usage.bind("writer", fake.ctx);
  const first = entry("one");
  const second = entry("two");
  second.message!.usage = { output: 5 };
  second.message!.model = "different-model";
  fake.useBranch([first, second]);
  expect(usage.finish("writer")).toEqual({ tokens_out: 254, elapsed_ms: 0 });
 });

 test("a revision losing usage replaces earlier complete coverage", () => {
  const fake = makePi(".");
  const usage = new OmpUsage(() => 0);
  usage.bind("writer", fake.ctx);
  const first = entry();
  fake.useBranch([first]);
  usage.collect("writer", { message: first.message }, fake.ctx);
  const revision = entry();
  delete revision.message!.usage;
  fake.useBranch([revision]);
  expect(usage.finish("writer")).toEqual({ model: totals.model, elapsed_ms: 0 });
 });

 test.each(["missing-id", "incomplete-message", "missing-usage"])("%s never certifies complete usage", (kind) => {
  const fake = makePi(".");
  const usage = new OmpUsage(() => 0);
  usage.bind("writer", fake.ctx);
  const own = entry();
  if (kind === "missing-id") delete own.id;
  if (kind === "incomplete-message") delete own.message!.stopReason;
  if (kind === "missing-usage") delete own.message!.usage;
  // Bypass admission, which assigns missing journal ids in the host double.
  fake.ctx.sessionManager.getBranch = () => [own];
  const end = usage.finish("writer");
  expect(end).not.toHaveProperty("tokens_in");
  expect(end).not.toHaveProperty("tokens_out");
  expect(end).not.toHaveProperty("cost_usd");
  expect(end.elapsed_ms).toBe(0);
 });

 test("a completed revision replaces an incomplete message without double billing", () => {
  const fake = makePi(".");
  const usage = new OmpUsage(() => 0);
  usage.bind("writer", fake.ctx);
  const partial = entry();
  delete partial.message!.stopReason;
  fake.useBranch([partial]);
  usage.collect("writer", {}, fake.ctx);
  fake.useBranch([entry()]);
  expect(usage.finish("writer")).toEqual({ ...totals, elapsed_ms: 0 });
 });

 test("unavailable startup/final branch snapshots omit coverage but preserve elapsed", () => {
  const fake = makePi(".");
  const branch = fake.ctx.sessionManager.getBranch;
  fake.ctx.sessionManager.getBranch = () => { throw new Error("unavailable"); };
  const usage = new OmpUsage(() => 0);
  usage.bind("writer", fake.ctx);
  fake.ctx.sessionManager.getBranch = branch;
  fake.useBranch([entry()]);
  expect(usage.finish("writer")).toEqual({ elapsed_ms: 0 });
  usage.bind("next", fake.ctx);
  fake.ctx.sessionManager.getBranch = () => { throw new Error("unavailable"); };
  expect(usage.finish("next")).toEqual({ elapsed_ms: 0 });
 });

 test("a delayed callback whose message is not on the selected branch is ignored", () => {
  const fake = makePi(".");
  const usage = new OmpUsage(() => 0);
  usage.bind("new-writer", fake.ctx);
  const own = entry("own");
  const abandoned = entry("abandoned");
  abandoned.message!.responseId = "resp_abandoned";
  fake.useBranch([own]);
  usage.collect("new-writer", { message: abandoned.message }, fake.ctx);
  fake.useBranch([]);
  expect(usage.finish("new-writer")).toEqual({ elapsed_ms: 0 });
 });

 test("writer capture prevents a reentrant delayed snapshot from charging a new writer", () => {
  const fake = makePi(".");
  const usage = new OmpUsage(() => 0);
  usage.bind("old", fake.ctx);
  const getBranch = fake.ctx.sessionManager.getBranch;
  const abandoned = entry("abandoned");
  fake.ctx.sessionManager.getBranch = () => {
   fake.ctx.sessionManager.getBranch = getBranch;
   fake.useBranch([]);
   usage.bind("new", fake.ctx);
   return [abandoned];
  };
  usage.collect("old", { message: abandoned.message }, fake.ctx);
  usage.collect("old", {}, fake.ctx);
  expect(usage.finish("old")).toEqual({});
  fake.useBranch([entry("new-own")]);
  expect(usage.finish("new")).toEqual({ ...totals, elapsed_ms: 0 });
 });

 test("a host-session switch without a matching binding cannot certify old totals", () => {
  const fake = makePi(".");
  const usage = new OmpUsage(() => 0);
  usage.bind("writer", fake.ctx);
  fake.useBranch([entry()]);
  usage.collect("writer", {}, fake.ctx);
  fake.ctx.sessionManager.getSessionId = () => "different-session";
  expect(usage.finish("writer")).toEqual({ elapsed_ms: 0 });
 });

 test("invalid elapsed readings are omitted independently of observed tokens", () => {
  const fake = makePi(".");
  let now = 10;
  const usage = new OmpUsage(() => now);
  usage.bind("writer", fake.ctx);
  fake.useBranch([entry()]);
  now = 5;
  expect(usage.finish("writer")).toEqual(totals);
 });
 });

 describe("OMP adapter usage terminal lifecycle", () => {
 let home = "";
 let repo = "";
 let previous: string | undefined;
 beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "reflex-usage-home-"));
  repo = mkdtempSync(join(tmpdir(), "reflex-usage-repo-"));
  previous = process.env.REFLEX_HOME;
  process.env.REFLEX_HOME = home;
 });
 afterEach(() => {
  if (previous === undefined) delete process.env.REFLEX_HOME;
  else process.env.REFLEX_HOME = previous;
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
 });
 const rows = (): LogRow[] => readFileSync(join(home, "log", `${projectKey(repo)}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LogRow);

 test("captured host usage flushes once on existing end, including while paused", async () => {
  const fake = makePi(repo);
  createReflexExtension({ newWriterId: () => "writer" })(fake.pi);
  await fake.emit("session_start", {});
  const own = entry();
  fake.useBranch([own]);
  await fake.emit("turn_end", { type: "turn_end", turnIndex: 0, message: own.message, toolResults: [] });
  await fake.emit("turn_end", { type: "turn_end", turnIndex: 0, message: own.message, toolResults: [] });
  expect(rows().map((row) => row.kind)).toEqual(["session"]);
  await fake.command()!.handler("pause", fake.ctx);
  await fake.emit("session_shutdown", {});
  await fake.emit("session_shutdown", {});
  const ends = rows().filter((row) => row.kind === "end");
  expect(ends).toHaveLength(1);
  expect(ends[0]!.elapsed_ms).toBeGreaterThanOrEqual(0);
  expect(ends[0]).toMatchObject({ ...totals, session: "writer", elapsed_ms: expect.any(Number) });
  expect(ends[0]).toMatchObject({ cost_usd: 0.03244, cost_basis: "estimate" }); // a catalog estimate, never an actual bill
 });

 test.each(["session_start", "session_switch", "session_branch", "session_tree"])("%s abandons the old usage segment and high-waters the selected branch", async (event) => {
  const fake = makePi(repo);
  let writer = 0;
  createReflexExtension({ newWriterId: () => `writer-${++writer}` })(fake.pi);
  await fake.emit("session_start", {});
  const abandoned = entry("abandoned");
  fake.useBranch([abandoned]);
  await fake.emit("turn_end", { message: abandoned.message });
  const inherited = entry("selected-history");
  fake.useBranch([inherited]);
  await fake.emit(event, {});
  expect(rows().filter((row) => row.kind === "end")).toEqual([]);
  const own = entry("new-own");
  own.message!.usage!.output = 5;
  fake.useBranch([inherited, own]);
  await fake.emit("turn_end", { message: abandoned.message }); // old delayed callback
  await fake.emit("turn_end", { message: own.message });
  await fake.emit("session_shutdown", {});
  const ends = rows().filter((row) => row.kind === "end");
  expect(ends).toHaveLength(1);
  expect(ends[0]).toMatchObject({ ...totals, tokens_out: 5, session: "writer-2" });
 });

 test("hosts without assistant usage remain compatible and still record elapsed", async () => {
  const fake = makePi(repo);
  createReflexExtension()(fake.pi);
  await fake.emit("session_start", {});
  await fake.emit("turn_end", {});
  await fake.emit("session_shutdown", {});
  const end = rows().find((row) => row.kind === "end")!;
  expect(end.elapsed_ms).toBeGreaterThanOrEqual(0);
  expect(end).not.toHaveProperty("tokens_in");
  expect(end).not.toHaveProperty("tokens_out");
  expect(end).not.toHaveProperty("cost_usd");
  expect(end).not.toHaveProperty("model");
 });
 });
