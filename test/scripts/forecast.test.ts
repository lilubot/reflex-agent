import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectFlow } from "../../src/core/index.ts";
import { forecastSamples, generateForecast, writeForecast, type ForecastReplayEvent, type ForecastRun } from "../../scripts/forecast.ts";
import { readForecast } from "../../src/core/forecast.ts";
import { runForecastCases } from "../forecast-conformance.ts";
import { forecastFlow, retainedRun } from "../core/forecast-fixture.ts";

const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("all forecast conformance cases replay without a model", () => {
 expect(runForecastCases()).toBe(19);
});

test("first visit pins exact whole row and failure is independent of final verifier", () => {
 const run = retainedRun("failed-step", [{ result: "error", cost: 0.25 }, { result: "accepted", cost: 9 }]);
 const expected = { flow_hash: forecastFlow().hash, step: "repair", facts: { stage: "?" }, n: 1, failed: 1, failure_rate: 1, cost_n: 1, median_cost_usd: 0.25, elapsed_n: 1, median_elapsed_ms: 20 };
 expect(generateForecast([run]).rows).toEqual([expected]);
 run.verifier.code = 1;
 expect(generateForecast([run]).rows).toEqual([expected]);
});

test("pending result waits for a genuinely accepted declared update", () => {
 const run = retainedRun("retry", [{ result: "pending", cost: 0.125 }, { result: "accepted", cost: 0.375 }]);
 expect(forecastSamples(run)).toEqual([{ flow_hash: forecastFlow().hash, step: "repair", facts: { stage: "?" }, failed: false, cost_usd: 0.5, elapsed_ms: 40 }]);
 const result = run.events.at(-1)!;
 if (result.kind !== "result") throw new Error("fixture result missing");
 result.updates[0]!.facts = { stage: "ready" }; // Not the declared ok assignment.
 expect(forecastSamples(run)).toEqual([]);
});

test("unanswered, never-admitted, interrupted, discarded and terminal-only visits are unscorable", () => {
 expect(forecastSamples(retainedRun("no-result", [{ result: "unanswered", cost: 1 }]))).toEqual([]);
 for (const boundary of ["interrupt", "discard", "turn"] as const) {
  const run = retainedRun(boundary, [{ result: "error", cost: 1 }]);
  run.events.splice(3, 0, { kind: boundary, ts: 15 });
  expect(forecastSamples(run)).toEqual([]);
 }
 const denied = retainedRun("denied", [{ result: "error", cost: 1 }]);
 const call = denied.events[2]!;
 if (call.kind !== "call") throw new Error("fixture call missing");
 call.admitted = false;
 expect(forecastSamples(denied)).toEqual([]);
 const terminal = retainedRun("terminal", [{ result: "error", cost: 1 }]);
 const snap = terminal.events[0]!;
 if (snap.kind !== "snapshot") throw new Error("fixture snapshot missing");
 snap.run.facts = { stage: { v: "done", ts: 0, calls: 0 } };
 expect(forecastSamples(terminal)).toEqual([]);
});

test("re-entry and revisiting a stuck state cannot produce another vote", () => {
 const run = retainedRun("reentry", [{ result: "unanswered", cost: 1 }]);
 const snapshot = structuredClone(run.events[0]!);
 if (snapshot.kind !== "snapshot") throw new Error("fixture snapshot missing");
 snapshot.ts = 20; snapshot.run.gen = "g2";
 const retry = retainedRun("other", [{ result: "error", cost: 2 }]).events.slice(1);
 for (const e of retry) {
  e.ts += 20;
  if (e.kind === "call") { e.call = "retry"; e.message_id = "retry-message"; e.binding["pack/recovery"]!.gen = "g2"; }
  if (e.kind === "assistant") { e.id = "retry-message"; e.call_ids = ["retry"]; }
  if (e.kind === "result") e.call = "retry";
 }
 run.events.push(snapshot, ...retry);
 expect(forecastSamples(run)).toEqual([]);
});

test("prices use deduplicated last completed message records; missing is never zero", () => {
 const run = retainedRun("usage", [{ result: "error", cost: 0.5 }]);
 const revised: ForecastReplayEvent = { kind: "assistant", ts: 15, id: "m0", completed: true, call_ids: ["c0"], cost_usd: 0.25 };
 run.events.splice(3, 0, revised);
 expect(forecastSamples(run)[0]?.cost_usd).toBe(0.25);
 revised.cost_usd = 0;
 expect(forecastSamples(run)[0]?.cost_usd).toBe(0);
 delete revised.cost_usd;
 expect(forecastSamples(run)[0]?.cost_usd).toBeUndefined();
 revised.cost_usd = 0.25; revised.completed = false;
 expect(forecastSamples(run)[0]?.cost_usd).toBeUndefined();
 revised.completed = true; run.coverage.messages = false;
 expect(forecastSamples(run)[0]?.cost_usd).toBeUndefined();
 run.coverage.timestamps = false;
 expect(forecastSamples(run)[0]?.elapsed_ms).toBeUndefined();
});

test("overlap and partially owned messages cannot be allocated to steps", () => {
 const overlap = forecastSamples(retainedRun("overlap", [{ result: "error", cost: 1 }], true));
 expect(overlap[0]?.cost_usd).toBeUndefined();
 const sharedMessage = retainedRun("shared", [{ result: "error", cost: 1 }]);
 const assistant = sharedMessage.events[1]!;
 if (assistant.kind !== "assistant") throw new Error("fixture usage missing");
 assistant.call_ids.push("call-outside-interval");
 expect(forecastSamples(sharedMessage)[0]?.cost_usd).toBeUndefined();
 sharedMessage.events.splice(1, 1); // No stable message observation, even if a session bill exists elsewhere.
 expect(forecastSamples(sharedMessage)[0]?.cost_usd).toBeUndefined();
});

test("pooled medians are recomputed from all samples, with independent coverage", () => {
 const costs = [1, 2, 20, 100];
 const runs = costs.map((cost, i) => retainedRun(`r${i}`, [{ result: i === 3 ? "accepted" : "error", cost }]));
 runs.push(retainedRun("unpriced", [{ result: "error" }]));
 const rows = generateForecast(runs).rows;
 expect(rows[0]).toMatchObject({ n: 5, failed: 4, failure_rate: 0.8, cost_n: 4, median_cost_usd: 11, elapsed_n: 5, median_elapsed_ms: 20 });
 expect(generateForecast([...runs].reverse())).toEqual(generateForecast(runs));
 expect(generateForecast([...runs, runs[0]!])).toEqual(generateForecast(runs));
 expect(generateForecast([...runs, { ...runs[0]!, id: "renamed-copy" }])).toEqual(generateForecast(runs));
 expect(() => generateForecast([runs[0], { ...runs[1]!, id: runs[0]!.id }])).toThrow("conflicting");
});

test("invalid telemetry, identities and incomplete verifier evidence cannot become prices", () => {
 const run = retainedRun("invalid", [{ result: "error", cost: 1 }]);
 const assistant = run.events[1]!;
 if (assistant.kind !== "assistant") throw new Error("fixture usage missing");
 assistant.cost_usd = -1;
 expect(() => forecastSamples(run)).toThrow();
 assistant.cost_usd = 1;
 run.events.push({ kind: "call", ts: 30, call: "c0", message_id: "m0", admitted: true, binding: {} });
 expect(() => forecastSamples(run)).toThrow("reused");
 run.events.pop(); run.verifier.timedOut = true;
 expect(forecastSamples(run)).toEqual([]);
 run.verifier.timedOut = false; run.verifier.cleanupVerified = false;
 expect(forecastSamples(run)).toEqual([]);
 expect(() => generateForecast([{ ...run, schema: "reflex.forecast" }])).toThrow();
});

test("manifest command writes byte-stable separate output and is readable by runtime", () => {
 const dir = mkdtempSync(join(tmpdir(), "reflex-forecast-corpus-")); temps.push(dir);
 const runPath = join(dir, "run.json"), manifestPath = join(dir, "corpus.json"), outPath = join(dir, "forecast.json");
 const run = retainedRun("run", [{ result: "error", cost: 0.25 }]);
 writeFileSync(runPath, JSON.stringify(run));
 writeFileSync(manifestPath, JSON.stringify({ schema: "reflex.forecast.corpus", version: 1, runs: ["run.json", "run.json"] }));
 const output = writeForecast(manifestPath, outPath);
 const bytes = readFileSync(outPath, "utf8");
 expect(readForecast(outPath, [forecastFlow()])).toEqual(output);
 writeForecast(manifestPath, outPath);
 expect(readFileSync(outPath, "utf8")).toBe(bytes);
 expect(readFileSync(runPath, "utf8")).toBe(JSON.stringify(run));
 expect(bytes).not.toContain("m0");
 expect(bytes).not.toContain("accepted");
 expect(() => writeForecast(manifestPath, runPath)).toThrow("overwrite");
 expect(() => writeForecast(manifestPath, manifestPath)).toThrow("overwrite");
});

test("postmerge forecast validates retained Director child as one inventory", () => {
 const director = `---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\n## review-child\nwhen: review=?\nrun: user/review\nReview child.\n## finished\nwhen: review=done\nterminal: done\nFinished.\n`;
 const child = `---\nflow: 1\nstart: parent\n---\n## facts\nx: yes\n## inspect\nwhen: x=?\nact: command~^tool review$\nforce: bash\nok: => x=yes\nInspect.\n## reviewed\nwhen: x=yes\nterminal: done\nReviewed.\n`;
 const hash = (content: string, path: string) => { const r = inspectFlow(content, path, "user", true); if ("message" in r) throw new Error(r.message); return r.flow.hash; };
 const base = retainedRun("director", []);
 const run: ForecastRun = {
  ...base,
  flows: [{ content: director, path: "director.md", scope: "user" }, { content: child, path: "review.md", scope: "user" }],
  events: [
   { kind: "snapshot", ts: 0, key: "user/review", run: { hash: hash(child, "review.md"), active: true, gen: "g1", facts: {} } },
   { kind: "assistant", ts: 10, id: "m0", completed: true, call_ids: ["c0"], cost_usd: 0.25 },
   { kind: "call", ts: 10, call: "c0", message_id: "m0", admitted: true, binding: { "user/review": { gen: "g1", from: false, shared: false, act: true, step: "inspect", fields: { tool: "bash", command: "tool review" } } } },
   { kind: "result", ts: 20, call: "c0", error: true, updates: [] },
  ],
 };
 expect(forecastSamples(run)).toEqual([{ flow_hash: hash(child, "review.md"), step: "inspect", facts: { x: "?" }, failed: true, cost_usd: 0.25, elapsed_ms: 20 }]);
 expect(() => forecastSamples({ ...run, flows: run.flows.slice(0, 1) })).toThrow("missing or invalid child");
});
