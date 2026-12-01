import { expect, test } from "bun:test";
import type { LogRow } from "../../src/types";
import { capRow, checkRow } from "../../src/loop/log";
import { aggregateUsage, normalizeUsage, usageFields } from "../../src/loop/usage";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validWorkFields, WORK_KINDS } from "../../src/loop/work";

test("usage validates independent dimensions and never repairs invalid writer observations", () => {
 for (const value of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 0.5, "1", null, undefined]) {
  const row = { ts: 1, kind: "end", session: "s", tokens_in: value } as LogRow;
  expect(() => checkRow(row)).toThrow();
  expect(capRow(row)).toEqual({ ts: 1, kind: "end", session: "s" });
 }
 const valid: LogRow = { ts: 1, kind: "end", session: "s", tokens_in: 0, tokens_out: 5, cost_usd: 0.0125, elapsed_ms: 1, model: "anthropic/claude-sonnet" };
 expect(() => checkRow(valid)).not.toThrow();
 expect(capRow(valid)).toEqual(valid);
 expect(usageFields({ model: "x".repeat(129), cost_usd: Infinity })).toEqual({});
 expect(usageFields({ cost_usd: 1, cost_basis: "unsupported" })).toEqual({});
});

test("aggregation preserves unknown, explicit zero, fractional USD and mixed model coverage", () => {
 expect(aggregateUsage([])).toEqual({});
 expect(aggregateUsage([{ tokens_in: 4, cost_usd: 0, model: "a/one" }, { tokens_in: 6, tokens_out: 5, cost_usd: 0.25, model: "a/two" }])).toEqual({ tokens_in: 10, cost_usd: 0.25 });
 expect(aggregateUsage([{ cost_usd: 0 }, {}])).toEqual({});
 expect(aggregateUsage([{ tokens_in: Number.MAX_SAFE_INTEGER }, { tokens_in: 1 }])).toEqual({});
 expect(aggregateUsage([{ cost_usd: 1, cost_basis: "estimate" }, { cost_usd: 2 }])).toEqual({ cost_usd: 3, cost_basis: "mixed" });
 expect(normalizeUsage("claude-code", { usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: null } })).toEqual({ tokens_out: 2 });
 expect(normalizeUsage("omp", { usage: { totalTokens: 100, cost: { total: 0 } } })).toEqual({ cost_usd: 0, cost_basis: "estimate" });
});
test("legacy rows retain exact shape and unrelated row fields acquire no usage semantics", () => {
 const old: LogRow = { ts: 1, kind: "end", session: "old" };
 expect(() => checkRow(old)).not.toThrow();
 expect(capRow(old)).toEqual(old);
 expect(() => checkRow({ ts: 1, kind: "prompt", text: "hello", cost_usd: -1 } as LogRow)).not.toThrow();
});

test("383d202 baseline reader accepts every new valid terminal fixture and rejects unknown kinds", () => {
 // Frozen baseline checkRow, before optional usage validation was introduced.
 const KINDS: Record<string, true> = { session: true, prompt: true, stop: true, end: true, tool: true, result: true, fired: true, override: true, verdict: true, flow: true };
 const baseline = (row: LogRow): void => {
  if (!row || !Number.isFinite(row.ts) || typeof row.kind !== "string" || !Object.hasOwn(KINDS, row.kind)) throw new Error("invalid log row");
  if (row.kind === "prompt" && typeof row.text !== "string") throw new Error("invalid prompt");
  if (row.kind === "stop" && (typeof row.text !== "string" || typeof row.sourceTruncated !== "boolean")) throw new Error("invalid stop");
  if (row.kind === "end" && typeof row.session !== "string") throw new Error("invalid end");
  if ((row.kind === "tool" || row.kind === "result") && typeof row.tool !== "string") throw new Error("invalid tool");
  if (row.kind === "tool" && ((row.command !== undefined && typeof row.command !== "string") ||
   (row.path !== undefined && typeof row.path !== "string") ||
   (row.args !== undefined && (!Array.isArray(row.args) || row.args.some((arg) => typeof arg !== "string"))))) throw new Error("invalid tool fields");
  if (row.kind === "result" && (typeof row.text !== "string" || typeof row.error !== "boolean")) throw new Error("invalid result");
  if (row.kind === "fired" && (typeof row.hash !== "string" || typeof row.snippet !== "string")) throw new Error("invalid fire");
  if (row.kind === "verdict" && typeof row.identity !== "string") throw new Error("invalid verdict");
  if (WORK_KINDS.has(row.kind) && !validWorkFields(row as { thread?: unknown; task?: unknown })) throw new Error("invalid work fields");
  if ("call" in row && row.call !== undefined && typeof row.call !== "string") throw new Error("invalid invocation");
  if ("root" in row && row.root !== undefined && typeof row.root !== "string") throw new Error("invalid root");
 };
 const fixtures = readFileSync(join(import.meta.dir, "../../conformance/usage.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line) as { kind: string; valid?: boolean; row: LogRow });
 for (const fixture of fixtures) if (fixture.kind === "row" && fixture.valid) expect(() => baseline(fixture.row)).not.toThrow();
 expect(() => baseline({ ts: 1, kind: "unknown" } as unknown as LogRow)).toThrow();
});
