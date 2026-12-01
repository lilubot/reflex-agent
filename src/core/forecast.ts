import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Flow, ForecastCheck, ForecastFileV1, ForecastRow, Reflex } from "../types.ts";
import { currentStep } from "./flow.ts";
import { parseStrictJSON } from "./json.ts";

const HASH = /^[a-f0-9]{64}$/;
const MAX_BYTES = 4 * 1024 * 1024;
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const nonnegative = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const exact = (v: Record<string, unknown>, keys: readonly string[]) => Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const digest = (s: string) => createHash("sha256").update(s).digest("hex");

export const canonicalFacts = (facts: Readonly<Record<string, string>>): string => JSON.stringify(Object.fromEntries(Object.keys(facts).sort().map((k) => [k, facts[k]])));
export const forecastStateHash = (facts: Readonly<Record<string, string>>): string => digest(canonicalFacts(facts));


/** Complete exact state: unknown is a value, never a wildcard. */
export function completeForecastFacts(flow: Flow, facts: Readonly<Record<string, string>>): Record<string, string> | undefined {
 if (Object.keys(facts).some((name) => !flow.facts.some((f) => f.name === name))) return undefined;
 const entries: [string, string][] = [];
 for (const f of flow.facts) {
  const v = Object.hasOwn(facts, f.name) ? facts[f.name]! : "?";
  if (v !== "?" && !f.values.includes(v)) return undefined;
  entries.push([f.name, v]);
 }
 return Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

export function validateForecast(value: unknown, flows: readonly Flow[]): ForecastFileV1 | undefined {
 if (!object(value) || !exact(value, ["schema", "version", "corpus_hash", "rows"]) || value.schema !== "reflex.forecast" || value.version !== 1 || typeof value.corpus_hash !== "string" || !HASH.test(value.corpus_hash) || !Array.isArray(value.rows)) return undefined;
 let previous: string | undefined;
 for (const v of value.rows) {
  if (!object(v) || !exact(v, ["flow_hash", "step", "facts", "n", "failed", "failure_rate", "cost_n", "median_cost_usd", "elapsed_n", "median_elapsed_ms"]) || typeof v.flow_hash !== "string" || !HASH.test(v.flow_hash) || typeof v.step !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/.test(v.step) || !object(v.facts) || Object.values(v.facts).some((x) => typeof x !== "string")) return undefined;
  if (!integer(v.n) || v.n < 1 || !integer(v.failed) || v.failed > v.n || v.failure_rate !== v.failed / v.n || !integer(v.cost_n) || v.cost_n > v.n || !integer(v.elapsed_n) || v.elapsed_n > v.n) return undefined;
  if (v.cost_n === 0 ? v.median_cost_usd !== null : !nonnegative(v.median_cost_usd)) return undefined;
  if (v.elapsed_n === 0 ? v.median_elapsed_ms !== null : !nonnegative(v.median_elapsed_ms)) return undefined;
  const facts = v.facts as Record<string, string>;
  const loaded = flows.filter((f) => f.hash === v.flow_hash);
  for (const flow of loaded) {
   const complete = completeForecastFacts(flow, facts);
   if (!complete || canonicalFacts(complete) !== canonicalFacts(facts)) return undefined;
   const step = currentStep(flow, (name) => complete[name]!);
   if (!step || step.terminal || step.name !== v.step) return undefined;
  }
  // Unknown revisions may coexist in a corpus; they can never match a loaded flow.
  if (Object.entries(facts).some(([name, val]) => !/^[a-z][a-z0-9_-]{0,47}$/.test(name) || !/^(?:\?|[A-Za-z0-9_-]{1,32})$/.test(val))) return undefined;
  const key = JSON.stringify([v.flow_hash, v.step, canonicalFacts(facts)]);
  if (previous !== undefined && key <= previous) return undefined;
  previous = key;
 }
 return value as unknown as ForecastFileV1;
}

/** Reload callers replace their prior value with this result, including undefined. */
export function readForecast(path: string, flows: readonly Flow[]): ForecastFileV1 | undefined {
 if (!path || !isAbsolute(path)) return undefined;
 let fd: number | undefined;
 try {
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_BYTES) return undefined;
  fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const opened = fstatSync(fd);
  if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > MAX_BYTES) return undefined;
  const chunks: Buffer[] = [];
  let total = 0;
  while (total <= MAX_BYTES) {
   const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_BYTES + 1 - total));
   const n = readSync(fd, chunk, 0, chunk.length, null);
   if (!n) break;
   total += n;
   if (total > MAX_BYTES) return undefined;
   chunks.push(chunk.subarray(0, n));
  }
  const after = fstatSync(fd);
  if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) return undefined;
  return validateForecast(parseStrictJSON(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total))), flows);
 } catch {
  return undefined;
 } finally {
  if (fd !== undefined) closeSync(fd);
 }
}

export interface ForecastFrame {
 flow: string;
 flow_hash: string;
 step: string;
 facts: Record<string, string>;
 runnable: boolean;
}

export function checkForecast(rule: Pick<Reflex, "hash" | "forecast">, flows: readonly Flow[], frames: readonly ForecastFrame[], file: ForecastFileV1 | undefined): ForecastCheck | undefined {
 const gate = rule.forecast;
 if (!gate) return undefined;
 const flow = flows.find((f) => `${f.scope}/${f.id}` === gate.flow);
 const frame = frames.find((f) => f.flow === gate.flow && f.flow_hash === flow?.hash);
 const facts = flow && frame ? completeForecastFacts(flow, frame.facts) : undefined;
 const trace: ForecastCheck = { hash: rule.hash, flow_hash: flow?.hash ?? "0".repeat(64), step: gate.step, state_hash: forecastStateHash(facts ?? {}), status: "unavailable" };
 if (!file || !flow || flow.state !== "active" || !frame?.runnable || frame.step !== gate.step || !facts) return trace;
 const step = currentStep(flow, (name) => facts[name]!);
 if (!step || step.terminal || step.name !== gate.step) return trace;
 const state = canonicalFacts(facts);
 const row: ForecastRow | undefined = file.rows.find((r) => r.flow_hash === flow.hash && r.step === gate.step && canonicalFacts(r.facts) === state);
 if (!row || row.n < gate.min_samples || row.cost_n !== row.n || row.median_cost_usd === null) return trace;
 const expected = row.failure_rate * gate.failure_cost_usd - row.median_cost_usd;
 return { ...trace, status: expected > gate.min_value_usd ? "pass" : "below", expected_value_usd: expected };
}
