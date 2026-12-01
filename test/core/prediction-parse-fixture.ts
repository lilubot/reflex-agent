import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "bun:test";
import { parseReflex } from "../../src/core/parse";

export function runPredictionParseCases(): number {
 const rows = readFileSync(join(import.meta.dir, "../../conformance/prediction-parse.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
 for (const row of rows) {
  const content = `---\non: tool\nmatch: ${row.match}\ndo: ${row.action ?? "inject"}\n${row.prefilter ? `match-regex: ${row.prefilter}\n` : ""}${row.forecast ? `forecast: ${JSON.stringify(row.forecast)}\n` : ""}---\nhint`;
  const parsed = parseReflex(content, "rule.md", "project");
  if (row.error) { expect("message" in parsed, row.id).toBe(true); continue; }
  if ("message" in parsed) throw new Error(`${row.id}: ${parsed.message}`);
  expect(parsed.match.kind, row.id).toBe(row.expect.kind);
  if (parsed.match.kind === "llm") {
   expect(parsed.match.predicate, row.id).toBe(row.expect.predicate);
   expect(parsed.match.prefilter?.source, row.id).toBe(row.expect.prefilter);
  }
 }
 return rows.length;
}
