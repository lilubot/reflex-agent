import { KNOWN_HOSTS, type EvidenceExportV1 } from "../types";

const runtimes = new Set<string>(KNOWN_HOSTS);

const metrics = ["tokens_in", "tokens_out", "cost_usd", "elapsed_ms"] as const;
const digest = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const day = 86_400_000;

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
 if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
 const own = Reflect.ownKeys(value);
 return own.length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}
function count(value: unknown): value is number {
 return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function arm(value: unknown, sessions: number): boolean {
 if (value === null) return true;
 if (!exact(value, ["n", "recovered", "usage"]) || !count(value.n) || value.n > sessions || !count(value.recovered) || value.recovered > value.n || !exact(value.usage, metrics)) return false;
 for (const metric of metrics) {
  const pair = value.usage[metric];
  if (!exact(pair, ["n", "sum"]) || !count(pair.n) || pair.n > value.n || typeof pair.sum !== "number" || !Number.isFinite(pair.sum) || pair.sum < 0 || (metric !== "cost_usd" && !count(pair.sum)) || (pair.n === 0 && pair.sum !== 0)) return false;
 }
 return true;
}

/** Frozen allowlist boundary shared by offline producers and hub consumers. */
export function validateEvidence(value: unknown): value is EvidenceExportV1 {
 if (!exact(value, ["schema", "version", "host", "runtime", "project_key_hash", "window", "rules"]) || value.schema !== "reflex.evidence" || value.version !== 1 || typeof value.host !== "string" || !uuid.test(value.host) || typeof value.runtime !== "string" || !runtimes.has(value.runtime) || typeof value.project_key_hash !== "string" || !digest.test(value.project_key_hash)) return false;
 const window = value.window;
 if (!exact(window, ["start", "end"]) || !count(window.start) || !count(window.end) || window.start % day !== 0 || window.end - window.start !== day || !Array.isArray(value.rules)) return false;
 let previous = "";
 for (const rule of value.rules) {
  if (!exact(rule, ["hash", "sessions", "fires", "delivered", "treated", "control"]) || typeof rule.hash !== "string" || !digest.test(rule.hash) || rule.hash <= previous || !count(rule.sessions) || !count(rule.fires) || !count(rule.delivered) || rule.sessions > rule.fires || rule.delivered > rule.fires || !arm(rule.treated, rule.sessions) || !arm(rule.control, rule.sessions)) return false;
  previous = rule.hash;
 }
 return true;
}

/** Compact recursive key order; rule order is canonicalized without mutating input. */
export function canonicalEvidence(value: EvidenceExportV1): string {
 function sorted(item: unknown): unknown {
  if (Array.isArray(item)) return item.map(sorted);
  if (item !== null && typeof item === "object") return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, sorted(child)]));
  return item;
 }
 return JSON.stringify(sorted({ ...value, rules: [...value.rules].sort((a, b) => a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0) }));
}
