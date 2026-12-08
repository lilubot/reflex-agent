import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { canonicalEvidence, validateEvidence } from "../../src/loop/evidence-schema";
import type { EvidenceExportV1 } from "../../src/types";

const fixture = (): EvidenceExportV1 => JSON.parse(readFileSync(new URL("../../conformance/evidence-v1.json", import.meta.url), "utf8"));

function change(value: unknown, path: string, replacement: unknown): void {
 const keys = path.split(".");
 let target = value as Record<string, unknown>;
 for (const key of keys.slice(0, -1)) target = target[key] as Record<string, unknown>;
 target[keys[keys.length - 1]!] = replacement;
}
function reorder(value: unknown): unknown {
 if (Array.isArray(value)) return value.map(reorder);
 if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, reorder(child)]));
 return value;
}

describe("frozen evidence v1", () => {
 test("accepts the shared fixture, null arms and empty rule lists", () => {
  const value = fixture();
  expect(validateEvidence(value)).toBe(true);
  value.rules[0]!.treated = null; value.rules[0]!.control = null;
  expect(validateEvidence(value)).toBe(true);
  value.rules = [];
  expect(validateEvidence(value)).toBe(true);
  for (const runtime of ["omp", "pi", "claude-code", "codex", "antigravity", "hermes", "openclaw"] as const) {
   const candidate = fixture();
   candidate.runtime = runtime;
   expect(validateEvidence(candidate)).toBe(true);
  }
 });
 test("rejects extra keys at every object boundary", () => {
  for (const path of ["text", "window.text", "rules.0.text", "rules.0.treated.text", "rules.0.treated.usage.text", "rules.0.treated.usage.cost_usd.text"]) {
   const value = fixture(); change(value, path, "private");
   expect(validateEvidence(value)).toBe(false);
  }
 });
 test("rejects malformed identities, windows, counts and metric coverage", () => {
  const cases: [string, unknown][] = [
   ["host", undefined], ["version", 2], ["schema", "other"], ["host", "machine"], ["runtime", "other"], ["project_key_hash", "A".repeat(64)],
   ["window.start", 1794355200001], ["window.end", 1794528000000],
   ["rules.0.sessions", 12], ["rules.0.delivered", 12], ["rules.0.treated.n", 9], ["rules.0.treated.recovered", 6],
   ["rules.0.treated.usage.cost_usd.n", 6], ["rules.0.treated.usage.cost_usd", { n: 0, sum: 1 }],
   ["rules.0.treated.usage.tokens_in.sum", 1.5], ["rules.0.treated.usage.elapsed_ms.sum", Number.MAX_SAFE_INTEGER + 1],
   ["rules.0.treated.usage.cost_usd.sum", Infinity], ["rules.0.treated.usage.cost_usd.sum", -1],
   ["rules.0.treated.usage", {}], ["rules.0.hash", "short"], ["rules.0.fires", -1],
  ];
  for (const [path, replacement] of cases) {
   const value = fixture(); change(value, path, replacement);
   expect(validateEvidence(value)).toBe(false);
  }
  const duplicate = fixture(); duplicate.rules.push(structuredClone(duplicate.rules[0]!));
  expect(validateEvidence(duplicate)).toBe(false);
  const unsorted = fixture(); const earlier = structuredClone(unsorted.rules[0]!); earlier.hash = "0".repeat(64); unsorted.rules.push(earlier);
  expect(validateEvidence(unsorted)).toBe(false);
  for (const value of [null, [], true, 1, "x"]) expect(validateEvidence(value)).toBe(false);
 });
 test("canonicalizes recursively and sorts rule hashes without mutation", () => {
  const value = fixture();
  expect(canonicalEvidence(reorder(value) as EvidenceExportV1)).toBe(canonicalEvidence(value));
  const second = structuredClone(value.rules[0]!); second.hash = "0".repeat(64); value.rules.push(second);
  const before = JSON.stringify(value);
  const canonical = canonicalEvidence(value);
  expect(JSON.parse(canonical).rules[0].hash).toBe(second.hash);
  expect(JSON.stringify(value)).toBe(before);
  expect(canonical).not.toContain("\n");
  expect(canonical.startsWith('{"host":')).toBe(true);
 });
});
