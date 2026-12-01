// Shared by both host conformance drivers; importing this file registers no tests.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalFacts, checkForecast, forecastStateHash, readForecast } from "../src/core/forecast.ts";
import { parseReflex } from "../src/core/parse.ts";
import { generateForecast } from "../scripts/forecast.ts";
import type { ForecastFileV1, ForecastRow } from "../src/types.ts";
import { forecastFlow, retainedRun } from "./core/forecast-fixture.ts";

export function runForecastCases(): number {
 const cases = readFileSync(join(import.meta.dir, "../conformance/forecast.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
 const flow = forecastFlow();
 for (const c of cases) {
  if (c.op === "sample" || c.op === "pool") {
   const runs = c.op === "sample" ? [retainedRun(c.id, c.visits, c.parallel ?? false)] : c.costs.map((cost: number, i: number) => retainedRun(c.digests[i], [{ result: "error", cost }]));
   const rows = generateForecast(runs).rows;
   const actual = rows.length ? { n: rows[0]!.n, failed: rows[0]!.failed, cost_n: rows[0]!.cost_n, median_cost_usd: rows[0]!.median_cost_usd } : null;
   assert.deepEqual(actual, c.expect, c.id);
  } else if (c.op === "canonical") {
   for (const facts of c.facts) assert.equal(canonicalFacts(facts), c.expect, c.id);
   assert.equal(forecastStateHash(c.facts[0]), forecastStateHash(c.facts[1]), c.id);
  } else if (c.op === "gate") {
   const row: ForecastRow = { flow_hash: c.hash_mismatch ? "b".repeat(64) : flow.hash, step: "repair", facts: { stage: c.row_fact ?? "?" }, n: 2, failed: 2, failure_rate: 1, cost_n: c.cost_n ?? 2, median_cost_usd: 0.5, elapsed_n: 2, median_elapsed_ms: 20 };
   const file: ForecastFileV1 = { schema: "reflex.forecast", version: 1, corpus_hash: "a".repeat(64), rows: [row] };
   const trace = checkForecast({ hash: "c".repeat(64), forecast: { flow: "pack/recovery", step: "repair", min_samples: c.min_samples ?? 2, failure_cost_usd: 1, min_value_usd: c.min_value_usd ?? 0 } }, [flow], [{ flow: "pack/recovery", flow_hash: flow.hash, step: "repair", facts: { stage: c.current_fact ?? "?" }, runnable: c.runnable ?? true }], file);
   assert.equal(trace?.status, c.expect, c.id);
   assert.equal(trace?.expected_value_usd, c.expected_value_usd, c.id);
  } else if (c.op === "reload") {
   const dir = mkdtempSync(join(tmpdir(), "reflex-forecast-case-"));
   try {
    const path = join(dir, "forecast.json");
    writeFileSync(path, c.content);
    assert.equal(readForecast(path, [flow]) ?? null, c.expect, c.id);
   } finally { rmSync(dir, { recursive: true, force: true }); }
  } else if (c.op === "parse") {
   const parsed = parseReflex(`---\non: result\nmatch: text~failed\ndo: ${c.action}\nforecast: {"flow":"pack/recovery","step":"repair","min_samples":2,"failure_cost_usd":1,"min_value_usd":0}\n---\nTry repair.`, "hint.md", "pack");
   assert.equal("message" in parsed, true, c.id);
  } else throw new Error(`unknown forecast case ${c.op}`);
 }
 return cases.length;
}
