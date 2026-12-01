import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capRow, checkRow, readPool, readRowsBounded } from "../../src/loop/log.ts";
import { validWorkFields, WORK_KINDS } from "../../src/loop/work.ts";
import type { JudgeTrace, LogRow } from "../../src/types.ts";

// Golden pre-R6 checkRow contract: optional signal metadata is unknown to this reader.
const KINDS: Record<string, true> = { session: true, prompt: true, stop: true, end: true, tool: true, result: true, fired: true, override: true, verdict: true, flow: true };
function oldReader(row: LogRow): void {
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
}
const hash = "a".repeat(64);
const trace: JudgeTrace = { hash, signal_hash: "b".repeat(64), status: "true", elapsed_ms: 2, cached: false, model: "local/test", tokens_in: 3, tokens_out: 1, cost_usd: 0.001 };
const row = (judges: unknown = [trace]): LogRow => ({ ts: 1, kind: "result", tool: "bash", text: "denied", error: true, session: "s", judges } as LogRow);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("golden old reader accepts every additive signal trace, with the same row kinds", () => {
 const metadata = { judges: [trace], forecast_checks: [{ hash, flow_hash: "c".repeat(64), step: "repair", state_hash: "d".repeat(64), status: "below" as const, expected_value_usd: -0.5 }] };
 const rows: LogRow[] = [
  { ts: 1, kind: "prompt", text: "repair", ...metadata },
  { ts: 2, kind: "tool", tool: "bash", command: "repair", ...metadata },
  { ...row(), ...metadata },
  { ts: 4, kind: "stop", text: "done", sourceTruncated: false, ...metadata },
 ];
 for (const value of rows) {
  expect(() => oldReader(value)).not.toThrow();
  expect(() => checkRow(value)).not.toThrow();
  expect(capRow(value)).toMatchObject(metadata);
 }
 const unknown = { ts: 1, kind: "judge" } as unknown as LogRow;
 expect(() => oldReader(unknown)).toThrow();
 expect(() => checkRow(unknown)).toThrow();
});

test("new readers reject invalid members without changing legacy reader compatibility", () => {
 const invalid = [
  null, {}, { ...trace, extra: "raw response" }, { ...trace, hash: "A".repeat(64) },
  { ...trace, signal_hash: "short" }, { ...trace, status: "maybe" }, { ...trace, cached: 1 },
  { ...trace, elapsed_ms: -1 }, { ...trace, elapsed_ms: 1.5 }, { ...trace, elapsed_ms: Number.MAX_SAFE_INTEGER + 1 },
  { ...trace, model: "bad model" }, { ...trace, tokens_in: "3" }, { ...trace, tokens_out: 1.5 }, { ...trace, cost_usd: Infinity },
  { ...trace, status: "budget", elapsed_ms: 0 }, { ...trace, status: "disabled", elapsed_ms: 1 },
  { ...trace, cached: true }, { ...trace, cached: true, elapsed_ms: 0 },
 ];
 for (const item of invalid) {
  expect(() => oldReader(row([item]))).not.toThrow();
  expect(() => checkRow(row([item]))).toThrow();
 }
 expect(() => checkRow(row(Array(41).fill(trace)))).toThrow();
 expect(() => checkRow({ ...row(), judges_truncated: "yes" } as unknown as LogRow)).toThrow();
 expect(() => checkRow({ ...row(), judges_truncated: false } as LogRow)).not.toThrow();
 expect(() => checkRow({ ...row(), judges_truncated: true } as LogRow)).not.toThrow();
 expect(() => checkRow(row([{ hash, signal_hash: hash, status: "false", cached: true, elapsed_ms: 0, model: "local/test" }]))).not.toThrow();
});

test("forecast checks validate exact members, finite economics and unavailable comparisons", () => {
 const forecast = { hash, flow_hash: hash, step: "repair", state_hash: hash, status: "pass", expected_value_usd: 0.1 };
 for (const bad of [{ ...forecast, extra: true }, { ...forecast, expected_value_usd: NaN }, { ...forecast, status: "unknown" }, { ...forecast, status: "unavailable" }, { ...forecast, state_hash: "short" }]) {
  expect(() => checkRow({ ...row(), forecast_checks: [bad] } as unknown as LogRow)).toThrow();
 }
 const { expected_value_usd: _value, ...unavailable } = { ...forecast, status: "unavailable" };
 expect(() => checkRow({ ...row(), forecast_checks: [unavailable] } as LogRow)).not.toThrow();
});

test("strict pooled evidence refuses malformed trace metadata; tolerant row reader omits it", () => {
 const dir = mkdtempSync(join(tmpdir(), "reflex-trace-reader-"));
 dirs.push(dir);
 const path = join(dir, "project.jsonl");
 writeFileSync(path, `${JSON.stringify(row())}\n${JSON.stringify(row([{ ...trace, raw: "forbidden" }]))}\n`);
 expect(readPool(dir, dir).errors).toHaveLength(1);
 expect(readRowsBounded(path).rows).toEqual([row()]);
});
