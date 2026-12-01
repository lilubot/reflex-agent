import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalFacts, checkForecast, forecastStateHash, readForecast, validateForecast, type ForecastFrame } from "../../src/core/forecast.ts";
import { parseStrictJSON } from "../../src/core/json.ts";
import { parseReflex } from "../../src/core/parse.ts";
import type { ForecastFileV1, ForecastRow, Reflex } from "../../src/types.ts";
import { forecastFlow } from "./forecast-fixture.ts";

const flow = forecastFlow();
const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const fixtures = readFileSync(join(import.meta.dir, "../../conformance/forecast.jsonl"), "utf8").trim().split("\n").map((s) => JSON.parse(s));
const row = (changes: Partial<ForecastRow> = {}): ForecastRow => ({ flow_hash: flow.hash, step: "repair", facts: { stage: "?" }, n: 2, failed: 2, failure_rate: 1, cost_n: 2, median_cost_usd: 0.5, elapsed_n: 2, median_elapsed_ms: 20, ...changes });
const file = (rows = [row()]): ForecastFileV1 => ({ schema: "reflex.forecast", version: 1, corpus_hash: "a".repeat(64), rows });
const rule = (changes: Partial<NonNullable<Reflex["forecast"]>> = {}): Pick<Reflex, "hash" | "forecast"> => ({ hash: "c".repeat(64), forecast: { flow: "pack/recovery", step: "repair", min_samples: 2, failure_cost_usd: 1, min_value_usd: 0, ...changes } });
const frame = (changes: Partial<ForecastFrame> = {}): ForecastFrame => ({ flow: "pack/recovery", flow_hash: flow.hash, step: "repair", facts: { stage: "?" }, runnable: true, ...changes });

function tempFile(content: string): string {
 const dir = mkdtempSync(join(tmpdir(), "reflex-forecast-")); temps.push(dir);
 const path = join(dir, "forecast.json"); writeFileSync(path, content); return path;
}

describe("forecast shared conformance", () => {
 for (const fixture of fixtures.filter((c) => !["sample", "pool"].includes(c.op))) test(fixture.id, () => {
  if (fixture.op === "canonical") {
   for (const facts of fixture.facts) expect(canonicalFacts(facts)).toBe(fixture.expect);
   expect(forecastStateHash(fixture.facts[0])).toBe(forecastStateHash(fixture.facts[1]));
  } else if (fixture.op === "gate") {
   const request = spyOn(http, "request").mockImplementation(() => { throw new Error("forecast must not call a model"); });
   try {
    const result = checkForecast(rule({ min_samples: fixture.min_samples ?? 2, min_value_usd: fixture.min_value_usd ?? 0 }), [flow], [frame({ facts: { stage: fixture.current_fact ?? "?" }, runnable: fixture.runnable ?? true })], file([row({ flow_hash: fixture.hash_mismatch ? "b".repeat(64) : flow.hash, facts: { stage: fixture.row_fact ?? "?" }, cost_n: fixture.cost_n ?? 2 })]));
    expect(result?.status).toBe(fixture.expect);
    expect(result?.expected_value_usd).toBe(fixture.expected_value_usd);
    expect(request).not.toHaveBeenCalled();
   } finally { request.mockRestore(); }
  } else if (fixture.op === "reload") {
   const path = tempFile(JSON.stringify(file()));
   let current = readForecast(path, [flow]);
   expect(current).toBeDefined();
   writeFileSync(path, fixture.content);
   current = readForecast(path, [flow]);
   expect(current ?? null).toBe(fixture.expect);
  } else if (fixture.op === "parse") {
   const parsed = parseReflex(`---\non: result\nmatch: text~failed\ndo: ${fixture.action}\nforecast: {"flow":"pack/recovery","step":"repair","min_samples":2,"failure_cost_usd":1,"min_value_usd":0}\n---\nTry repair.`, "hint.md", "pack");
   expect("message" in parsed).toBe(true);
  } else throw new Error(`unknown forecast case ${fixture.op}`);
 });
});

test("strict reader rejects malformed schemas, rows, rates and coverage", () => {
 const valid = file();
 expect(validateForecast(valid, [flow])).toEqual(valid);
 const invalid = [
  { ...valid, version: 2 }, { ...valid, text: "private" },
  file([row(), row()]), file([row({ n: 0 })]), file([row({ failed: 3 })]),
  file([row({ n: Number.MAX_SAFE_INTEGER + 1 })]), file([row({ failure_rate: 0.9 })]),
  file([row({ cost_n: 3 })]), file([row({ cost_n: 0 })]),
  file([row({ median_cost_usd: -1 })]), file([row({ median_cost_usd: Infinity })]),
  file([row({ elapsed_n: 0 })]), file([row({ median_elapsed_ms: -1 })]),
  file([row({ facts: {} })]), file([row({ facts: { stage: "invented" } })]),
  file([row({ facts: { stage: "?", other: "?" } })]), file([row({ step: "done" })]),
 ];
 for (const candidate of invalid) expect(validateForecast(candidate, [flow])).toBeUndefined();
 expect(validateForecast(file([row({ cost_n: 0, median_cost_usd: null, elapsed_n: 0, median_elapsed_ms: null })]), [flow])).toBeDefined();
 expect(validateForecast(file([row({ median_cost_usd: 0, median_elapsed_ms: 0.5 })]), [flow])).toBeDefined();
});

test("reader bounds bytes, refuses links, relative paths and malformed JSON", () => {
 const path = tempFile(JSON.stringify(file()));
 expect(readForecast(path, [flow])).toBeDefined();
 expect(readForecast("forecast.json", [flow])).toBeUndefined();
 expect(readForecast(join(path, "missing"), [flow])).toBeUndefined();
 const link = join(path, "..", "linked.json"); symlinkSync(path, link);
 expect(readForecast(link, [flow])).toBeUndefined();
 expect(readForecast(join(path, ".."), [flow])).toBeUndefined();
 writeFileSync(path, " ".repeat(4 * 1024 * 1024 + 1));
 expect(readForecast(path, [flow])).toBeUndefined();
 for (const text of ['{"x":1,"\\u0078":2}', '{"x":{"a":1,"a":2}}', '{"x":1,}', '[1,]', 'null true']) expect(() => parseStrictJSON(text)).toThrow();
});

test("lookup uses named stacked frame, exact current state and no stale evidence", () => {
 const snapshot = file();
 const before = JSON.stringify(snapshot);
 expect(checkForecast(rule(), [flow], [frame({ flow: "pack/other" }), frame()], snapshot)?.status).toBe("pass");
 expect(checkForecast(rule(), [flow], [frame({ flow_hash: "b".repeat(64) })], snapshot)?.status).toBe("unavailable");
 expect(checkForecast(rule(), [flow], [frame({ step: "done" })], snapshot)?.status).toBe("unavailable");
 expect(checkForecast(rule(), [{ ...flow, state: "shadow" }], [frame()], snapshot)?.status).toBe("unavailable");
 expect(checkForecast(rule(), [flow], [], snapshot)?.status).toBe("unavailable");
 expect(checkForecast(rule(), [flow], [frame()], undefined)?.status).toBe("unavailable");
 expect(checkForecast({ hash: "c".repeat(64) }, [flow], [frame()], snapshot)).toBeUndefined();
 const negative = checkForecast(rule(), [flow], [frame()], file([row({ failed: 0, failure_rate: 0 })]));
 expect(negative?.expected_value_usd).toBe(-0.5);
 expect(negative?.status).toBe("below");
 expect(JSON.stringify(snapshot)).toBe(before);
});
