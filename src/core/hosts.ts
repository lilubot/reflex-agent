import { createHash } from "node:crypto";
import source from "../../data/hosts.json";
import type { HostArtifact, HostCapabilities, HostName, HostRange, HostRule, HostRulebook } from "../types.ts";

const enums = {
 errorFlags: ["omp-is-error", "claude-code-hook", "is-error", "hook-result", "none"], stopTiming: ["main-final", "none"],
 promptVeto: ["omp-ingress", "claude-code-submit", "input-handled", "hook-submit", "hook-exit2", "none"], backgroundResults: ["omp-async-message", "tool-result", "none"],
 nativeToolChoice: ["named", "none"], transcriptUsage: ["omp-branch", "claude-code-transcript-path", "session-branch", "transcript-path", "none"],
 compactionEvents: ["omp-session-events", "session-events", "none"], flowResultNormalization: ["omp-bash-metadata-v1", "none"],
};
const validHostId = (v: unknown): v is HostName => typeof v === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(v);
const HOST_KEYS = Object.freeze([...Object.keys(enums), "toolAliases", "continuationCaps"].sort()) as readonly (keyof HostCapabilities)[];
const fail = (code: string, detail: string): never => { throw new Error(`${code}: ${detail}`); };
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
function keys(v: Record<string, unknown>, allowed: readonly string[]): void {
 for (const key of Object.keys(v)) if (!allowed.includes(key)) fail("HOST_KEY", `unknown key ${key}`);
}
export function validHostVersion(v: unknown): v is string {
 return typeof v === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v) && v.split(".").every((n) => Number.isSafeInteger(Number(n)));
}
const compare = (a: string, b: string): number => {
 const x = a.split(".").map(Number), y = b.split(".").map(Number);
 for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
 return 0;
};
function contains(a: HostRange, b: HostRange): boolean {
 if (a === "*") return true;
 if (b === "*") return false;
 return compare(a.min, b.min) <= 0 && (a.max === undefined || (b.max !== undefined && compare(a.max, b.max) >= 0));
}
function overlap(a: HostRange, b: HostRange): boolean {
 if (a === "*" || b === "*") return true;
 return (a.max === undefined || compare(b.min, a.max) < 0) && (b.max === undefined || compare(a.min, b.max) < 0);
}
export function canonicalJSON(value: unknown): string {
 if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
 if (object(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJSON(value[k])}`).join(",")}}`;
 return JSON.stringify(value);
}
function freeze<T>(v: T): T {
 if (v !== null && typeof v === "object") { for (const child of Object.values(v)) freeze(child); Object.freeze(v); }
 return v;
}
export function compileHosts(input: unknown): HostRulebook {
 if (!object(input)) return fail("HOST_VALUE", "rulebook must be an object");
 keys(input, ["schemaVersion", "rules"]);
 if (input.schemaVersion !== 1 || !Array.isArray(input.rules)) return fail("HOST_VALUE", "expected schemaVersion 1 and rules array");
 for (const rule of input.rules) {
  if (!object(rule)) fail("HOST_VALUE", "rule must be an object");
  keys(rule, ["host", "range", "capabilities", "evidence"]);
  if (!validHostId(rule.host)) fail("HOST_VALUE", "invalid host");
  if (rule.range !== "*") {
   if (!object(rule.range)) fail("HOST_RANGE", "invalid range");
   keys(rule.range, ["min", "max"]);
   if (!validHostVersion(rule.range.min) || (rule.range.max !== undefined && (!validHostVersion(rule.range.max) || compare(rule.range.min, rule.range.max) >= 0))) fail("HOST_RANGE", "invalid interval");
  }
  if (!Array.isArray(rule.evidence) || rule.evidence.length === 0 || !rule.evidence.every((v: unknown) => typeof v === "string" && v.trim() !== "")) fail("HOST_VALUE", "nonempty evidence required");
  if (!object(rule.capabilities) || Object.keys(rule.capabilities).length === 0) fail("HOST_VALUE", "nonempty capabilities required");
  keys(rule.capabilities, HOST_KEYS);
  for (const [key, value] of Object.entries(rule.capabilities)) {
   if (value === "unknown") continue;
   if (key === "toolAliases") {
    if (!object(value) || Object.entries(value).some(([k, v]) => k.length === 0 || typeof v !== "string" || v.length === 0)) fail("HOST_VALUE", "invalid tool aliases");
   } else if (key === "continuationCaps") {
    if (!object(value)) return fail("HOST_VALUE", "invalid continuation caps");
    keys(value, ["advisory", "refusal"]);
    for (const k of ["advisory", "refusal"]) {
     const cap = value[k];
     if (cap !== "unknown" && !(typeof cap === "number" && Number.isSafeInteger(cap) && cap > 0)) fail("HOST_VALUE", `invalid ${k} cap`);
    }
   } else if (!(enums[key as keyof typeof enums] as readonly unknown[]).includes(value)) fail("HOST_VALUE", `invalid ${key}`);
  }
 }
 const rules = input.rules as unknown as HostRule[];
 for (let i = 0; i < rules.length; i++) for (const b of rules.slice(i + 1)) {
  const a = rules[i]!;
  if (a.host !== b.host || !overlap(a.range, b.range) || !Object.keys(a.capabilities).some((k) => Object.hasOwn(b.capabilities, k))) continue;
  const ab = contains(a.range, b.range), ba = contains(b.range, a.range);
  if (ab === ba) fail("HOST_AMBIGUOUS", `conflicting ${a.host} assignments`);
 }
 const normalized = rules.map((r) => JSON.parse(canonicalJSON(r)) as HostRule).sort((a, b) => {
  const x = `${a.host}/${a.range === "*" ? "*" : a.range.min + "/" + (a.range.max ?? "~")}/${Object.keys(a.capabilities).sort().join(",")}`;
  const y = `${b.host}/${b.range === "*" ? "*" : b.range.min + "/" + (b.range.max ?? "~")}/${Object.keys(b.capabilities).sort().join(",")}`;
  return x < y ? -1 : x > y ? 1 : 0;
 });
 return freeze({ schemaVersion: 1, rules: normalized });
}
export function resolveHost(book: HostRulebook, host: string, version?: string): HostCapabilities {
 const out = Object.fromEntries(HOST_KEYS.map((k) => [k, "unknown"])) as unknown as HostCapabilities;
 const selected = new Map<string, HostRange>();
 for (const rule of book.rules) {
  if (rule.host !== host || (rule.range !== "*" && (!validHostVersion(version) || compare(version, rule.range.min) < 0 || (rule.range.max !== undefined && compare(version, rule.range.max) >= 0)))) continue;
  for (const [key, value] of Object.entries(rule.capabilities)) {
   const previous = selected.get(key);
   if (previous !== undefined && !contains(previous, rule.range)) continue;
   Object.defineProperty(out, key, { value, enumerable: true, configurable: true });
   selected.set(key, rule.range);
  }
 }
 return freeze(out);
}
export const rulebookHash = (book: HostRulebook): string => createHash("sha256").update(canonicalJSON(book)).digest("hex");
export function exportHosts(book: HostRulebook): HostArtifact {
 const hostNames = [...new Set<HostName>(book.rules.map((r) => r.host))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
 const hosts = hostNames.map((host) => {
  const points = new Set(["0.0.0"]);
  for (const r of book.rules) if (r.host === host && r.range !== "*") { points.add(r.range.min); if (r.range.max) points.add(r.range.max); }
  const sorted = [...points].sort(compare);
  const ranges: { min: string; max?: string; capabilities: HostCapabilities }[] = [];
  for (let i = 0; i < sorted.length; i++) {
   const start = sorted[i]!, end = sorted[i + 1], capabilities = resolveHost(book, host, start);
   const previous = ranges.at(-1);
   if (previous && canonicalJSON(previous.capabilities) === canonicalJSON(capabilities)) { if (end === undefined) delete previous.max; else previous.max = end; }
   else ranges.push({ min: start, ...(end === undefined ? {} : { max: end }), capabilities });
  }
  return { host, unknownVersion: resolveHost(book, host), ranges };
 });
 return freeze({ schemaVersion: 1, rulebookHash: rulebookHash(book), hosts });
}
let shipped: HostRulebook | undefined;
let attempted = false;
const profiles = new Map<string, HostCapabilities>();
/** Catch a corrupt bundle once. No adapter-local fallback table. */
export function hostProfile(host: string): HostCapabilities {
 if (!attempted) {
  attempted = true;
  try { shipped = compileHosts(source); } catch (error) { console.error(`reflex: host rulebook unavailable: ${String(error)}`); }
 }
 const version = validHostVersion(process.env.REFLEX_HOST_VERSION) ? process.env.REFLEX_HOST_VERSION : undefined;
 const key = `${host}/${version ?? "*"}`;
 let profile = profiles.get(key);
 if (!profile) {
  profile = resolveHost(shipped ?? { schemaVersion: 1, rules: [] }, host, version);
  profiles.set(key, profile);
 }
 return profile;
}
export function hostDiagnostics(): { hostVersion?: string; hostRulebook?: string } {
 hostProfile("");
 return { ...(validHostVersion(process.env.REFLEX_HOST_VERSION) ? { hostVersion: process.env.REFLEX_HOST_VERSION } : {}), ...(shipped ? { hostRulebook: rulebookHash(shipped) } : {}) };
}
