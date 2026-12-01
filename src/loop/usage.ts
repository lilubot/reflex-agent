import { scrub } from "./scrub";

/** Independent coverage: a missing observation is never a zero charge. */
export type UsageObservation = { tokens_in?: number; tokens_out?: number; cost_usd?: number; cost_basis?: "actual" | "estimate" | "mixed"; model?: string };
export const validUsageNumber = (value: unknown, integer: boolean): value is number =>
 typeof value === "number" && Number.isFinite(value) && value >= 0 && (!integer || Number.isSafeInteger(value));
export const validModel = (value: unknown): value is string =>
 typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(value) && scrub(value) === value;
export const validCostBasis = (value: unknown): value is "actual" | "estimate" | "mixed" => value === "actual" || value === "estimate" || value === "mixed";
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Omit invalid writer observations; readers separately reject invalid present fields. */
export function usageFields(value: unknown): UsageObservation & { elapsed_ms?: number } {
 const source = object(value);
 const out: UsageObservation & { elapsed_ms?: number } = {};
 for (const key of ["tokens_in", "tokens_out", "cost_usd", "elapsed_ms"] as const) {
  if (validUsageNumber(source[key], key !== "cost_usd")) out[key] = source[key];
 }
 if (validModel(source.model)) out.model = source.model;
 if (out.cost_usd !== undefined && validCostBasis(source.cost_basis)) out.cost_basis = source.cost_basis;
 if (Object.hasOwn(source, "cost_basis") && !validCostBasis(source.cost_basis)) delete out.cost_usd;
 return out;
}

/** Host mappings: pi input excludes cached input; Anthropic input_tokens does too.
 * Host totalTokens alone cannot establish either split. Catalog prices are explicitly estimates. */
export function normalizeUsage(host: "omp" | "claude-code", message: unknown): UsageObservation {
 const msg = object(message);
 const usage = object(msg.usage);
 const out: UsageObservation = {};
 const input = host === "omp" ? usage.input : usage.input_tokens;
 const output = host === "omp" ? usage.output : usage.output_tokens;
 const cacheRead = host === "omp" ? usage.cacheRead : usage.cache_read_input_tokens;
 const cacheWrite = host === "omp" ? usage.cacheWrite : usage.cache_creation_input_tokens;
 const read = cacheRead === undefined ? 0 : cacheRead;
 const write = cacheWrite === undefined ? 0 : cacheWrite;
 if ([input, read, write].every((n) => validUsageNumber(n, true))) {
  const total = (input as number) + (read as number) + (write as number);
  if (validUsageNumber(total, true)) out.tokens_in = total;
 }
 if (validUsageNumber(output, true)) out.tokens_out = output;
 const cost = host === "omp" ? object(usage.cost).total : undefined;
 if (validUsageNumber(cost, false)) {
  out.cost_usd = cost;
  out.cost_basis = "estimate";
 }
 const model = typeof msg.model === "string" ? msg.model : "";
 const provider = typeof msg.provider === "string" ? msg.provider : "";
 const qualified = provider && model ? (model.startsWith(`${provider}/`) ? model : `${provider}/${model}`) : "";
 if (validModel(qualified)) out.model = qualified;
 return out;
}

/** Callers deduplicate message identities before aggregation. Every dimension needs complete coverage. */
export function aggregateUsage(observations: Iterable<UsageObservation>): UsageObservation {
 const rows = [...observations];
 if (!rows.length) return {};
 const out: UsageObservation = {};
 for (const key of ["tokens_in", "tokens_out", "cost_usd"] as const) {
  if (!rows.every((row) => validUsageNumber(row[key], key !== "cost_usd"))) continue;
  const sum = rows.reduce((n, row) => n + row[key]!, 0);
  if (validUsageNumber(sum, key !== "cost_usd")) out[key] = sum;
 }
 if (out.cost_usd !== undefined) {
  const bases = new Set(rows.map((row) => row.cost_basis ?? "actual"));
  if (bases.size > 1 || bases.has("mixed")) out.cost_basis = "mixed";
  else if (bases.has("estimate")) out.cost_basis = "estimate";
  else if (rows.some((row) => row.cost_basis === "actual")) out.cost_basis = "actual";
 }
 const model = rows[0]!.model;
 if (validModel(model) && rows.every((row) => row.model === model)) out.model = model;
 return out;
}
