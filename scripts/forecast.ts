// Explicit offline command: bun scripts/forecast.ts --manifest <corpus.json> --out <forecast.json>
// The manifest is {schema:"reflex.forecast.corpus",version:1,runs:["retained-run.json",...]};
// run paths are relative to it. Retain the raw scored replay inputs, never leaf medians or caseResults.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Flow, ForecastFileV1, ForecastRow, ReflexScope } from "../src/types.ts";
import { checkFlowInventory, currentStep, inspectFlow } from "../src/core/flow.ts";
import { canonicalFacts, completeForecastFacts } from "../src/core/forecast.ts";
import { parseStrictJSON } from "../src/core/json.ts";
import type { ExportedBinding, FlowEvent } from "../src/runtime/index.ts";

export interface VerifierCapture {
 argv: string[];
 cwd: string;
 scriptSha256: string;
 startedAt: number;
 finishedAt: number;
 code: number;
 stdout: string;
 stderr: string;
 timedOut: boolean;
 cleanupVerified: boolean;
 outputLimit?: string;
 error?: string;
}

function verifierVerdict(capture: VerifierCapture | undefined): boolean | undefined {
 if (!capture || capture.timedOut || capture.outputLimit || capture.error || !capture.cleanupVerified || capture.code < 0) return undefined;
 return capture.code === 0;
}

/** Existing dev.reflex.flow snapshots and exportBinding records, retained by the replay.
 * `result.updates` is the shared replay runtime's emitted `facts` events, NOT a task pass flag.
 * `assistant` records are completed, R3-normalized message observations (actual host USD only).
 * coverage explicitly attests that no source messages were omitted from a replay interval.
 * No session end bill can replace these records. Verifier success is not step success.
 */
export type ForecastReplayEvent =
 | { kind: "snapshot"; ts: number; key: string; run: { hash: string; active: boolean; gen: string; facts: Record<string, { v: string; ts: number; calls: number }> } }
 | { kind: "call"; ts: number; call: string; message_id: string; admitted: boolean; binding: ExportedBinding }
 | { kind: "result"; ts: number; call: string; error: boolean; updates: FlowEvent[] }
 | { kind: "assistant"; ts: number; id: string; completed: boolean; call_ids: string[]; cost_usd?: number }
 | { kind: "turn" | "interrupt" | "discard"; ts: number };
export interface ForecastRun {
 schema: "reflex.forecast.run";
 version: 1;
 id: string;
 flows: { content: string; path: string; scope: ReflexScope }[];
 events: ForecastReplayEvent[];
 verifier: VerifierCapture;
 coverage: { messages: boolean; timestamps: boolean };
}
export interface ForecastSample {
 flow_hash: string;
 step: string;
 facts: Record<string, string>;
 failed: boolean;
 cost_usd?: number;
 elapsed_ms?: number;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const obj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const safe = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const usd = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

function canonical(value: unknown): string {
 if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
 if (obj(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
 const text = JSON.stringify(value);
 if (text === undefined) throw new Error("non-JSON forecast input");
 return text;
}

function validateRun(value: unknown): asserts value is ForecastRun {
 if (!obj(value) || value.schema !== "reflex.forecast.run" || value.version !== 1 || typeof value.id !== "string" || !value.id || !Array.isArray(value.flows) || !Array.isArray(value.events) || !obj(value.coverage) || typeof value.coverage.messages !== "boolean" || typeof value.coverage.timestamps !== "boolean" || !obj(value.verifier)) throw new Error("retained scored replay run required");
 const verifier = value.verifier;
 if (!Number.isInteger(verifier.code) || typeof verifier.timedOut !== "boolean" || typeof verifier.cleanupVerified !== "boolean" || !safe(verifier.startedAt) || !safe(verifier.finishedAt) || verifier.finishedAt < verifier.startedAt || typeof verifier.stdout !== "string" || typeof verifier.stderr !== "string" || !Array.isArray(verifier.argv) || !verifier.argv.every((v) => typeof v === "string") || typeof verifier.cwd !== "string" || typeof verifier.scriptSha256 !== "string" || !/^[a-f0-9]{64}$/.test(verifier.scriptSha256)) throw new Error("invalid retained verifier capture");
 for (const f of value.flows) if (!obj(f) || typeof f.content !== "string" || typeof f.path !== "string" || !["project", "user", "pack", "harness"].includes(String(f.scope))) throw new Error("invalid retained flow");
 let prior = -1;
 for (const e of value.events) {
  if (!obj(e) || !safe(e.ts) || e.ts < prior) throw new Error("unordered replay timestamps");
  prior = e.ts;
  if (e.kind === "snapshot") {
   if (typeof e.key !== "string" || !obj(e.run) || typeof e.run.hash !== "string" || !/^[a-f0-9]{64}$/.test(e.run.hash) || typeof e.run.active !== "boolean" || typeof e.run.gen !== "string" || !e.run.gen || !obj(e.run.facts)) throw new Error("invalid retained snapshot");
   for (const f of Object.values(e.run.facts)) if (!obj(f) || typeof f.v !== "string" || !safe(f.ts) || !safe(f.calls)) throw new Error("invalid retained fact");
  } else if (e.kind === "call") {
   if (typeof e.call !== "string" || !e.call || typeof e.message_id !== "string" || !e.message_id || typeof e.admitted !== "boolean" || !obj(e.binding)) throw new Error("invalid retained call identity");
   for (const b of Object.values(e.binding)) if (!obj(b) || typeof b.gen !== "string" || typeof b.act !== "boolean" || (b.step !== undefined && typeof b.step !== "string")) throw new Error("invalid retained act binding");
  } else if (e.kind === "result") {
   if (typeof e.call !== "string" || !e.call || typeof e.error !== "boolean" || !Array.isArray(e.updates)) throw new Error("invalid retained result identity");
   for (const u of e.updates) if (!obj(u) || u.event !== "facts" || typeof u.flow !== "string" || typeof u.hash !== "string" || u.call !== e.call || !obj(u.facts) || Object.values(u.facts).some((v) => typeof v !== "string")) throw new Error("accepted facts must be retained replay facts events");
  } else if (e.kind === "assistant") {
   if (typeof e.id !== "string" || !e.id || typeof e.completed !== "boolean" || !Array.isArray(e.call_ids) || !e.call_ids.every((c) => typeof c === "string" && c) || new Set(e.call_ids).size !== e.call_ids.length || (e.cost_usd !== undefined && !usd(e.cost_usd))) throw new Error("invalid normalized assistant usage");
  } else if (!["turn", "interrupt", "discard"].includes(String(e.kind))) throw new Error("unknown retained replay event");
 }
}

/** Derive first-visit samples, never treating terminal, unanswered or abandoned visits as success. */
export function forecastSamples(input: unknown): ForecastSample[] {
 validateRun(input);
 const run = input;
 if (verifierVerdict(run.verifier) === undefined) return [];
 const flows = run.flows.map((f) => {
  const parsed = inspectFlow(f.content, f.path, f.scope, true);
  if ("message" in parsed) throw new Error(`retained flow: ${parsed.message}`);
  return parsed.flow;
 });
 const byKey = new Map(flows.map((f) => [`${f.scope}/${f.id}`, f]));
 if (byKey.size !== flows.length) throw new Error("duplicate loaded flow identity");
 const checks = checkFlowInventory(flows);
 for (const flow of flows) {
  const { errors } = checks.get(`${flow.scope}/${flow.id}`)!;
  if (errors.length) {
   const more = errors.length > 1 ? ` (+${errors.length - 1} more; /reflex check)` : "";
   throw new Error(`retained flow: flow: check failed: ${errors[0]!.code} ${errors[0]!.message}${more}`);
  }
 }
 type Visit = { flow: Flow; step: string; facts: Record<string, string>; gen: string; at: number; ts: number; ambiguous: boolean; decided: boolean };
 const active = new Map<string, Visit>();
 const seen = new Set<string>();
 const calls = new Map<string, { at: number; message: string; visits: Visit[] }>();
 const usedCalls = new Set<string>();
 const messages = new Map<string, { at: number; event: Extract<ForecastReplayEvent, { kind: "assistant" }> }>();
 // Last completed record replaces a split/revised message, retaining its first replay position.
 for (let i = 0; i < run.events.length; i++) {
  const e = run.events[i]!;
  if (e.kind !== "assistant") continue;
  const previous = messages.get(e.id);
  messages.set(e.id, { at: previous?.at ?? i, event: e });
 }
 const samples: ForecastSample[] = [];
 let callCount = 0;
 for (let i = 0; i < run.events.length; i++) {
  const e = run.events[i]!;
  if (e.kind === "snapshot") {
   const flow = byKey.get(e.key);
   if (!flow || flow.hash !== e.run.hash) throw new Error("snapshot flow revision mismatch");
   if (!e.run.active) { active.delete(e.key); continue; }
   const raw = Object.fromEntries(Object.entries(e.run.facts).map(([name, fact]) => {
    const age = flow.ttl?.unit === "t" ? callCount - fact.calls : e.ts - fact.ts;
    const multiplier = flow.ttl?.unit === "s" ? 1_000 : flow.ttl?.unit === "m" ? 60_000 : flow.ttl?.unit === "h" ? 3_600_000 : 1;
    return [name, flow.ttl && age >= flow.ttl.n * multiplier ? "?" : fact.v];
   }));
   const facts = completeForecastFacts(flow, raw);
   if (!facts) throw new Error("snapshot facts inconsistent with loaded flow");
   const step = currentStep(flow, (name) => facts[name]!);
   if (!step || step.terminal) { active.delete(e.key); continue; }
   const key = JSON.stringify([flow.hash, step.name, canonicalFacts(facts)]);
   const previous = active.get(e.key);
   if (previous && previous.gen === e.run.gen && previous.step === step.name && canonicalFacts(previous.facts) === canonicalFacts(facts)) continue;
   active.delete(e.key);
   if (seen.has(key)) continue;
   seen.add(key);
   const visit: Visit = { flow, step: step.name, facts, gen: e.run.gen, at: i, ts: e.ts, ambiguous: calls.size > 0, decided: false };
   active.set(e.key, visit);
  } else if (e.kind === "call") {
   callCount++;
   if (usedCalls.has(e.call)) throw new Error("reused replay call identity");
   usedCalls.add(e.call);
   if (!e.admitted) continue;
   const bound: Visit[] = [];
   for (const [key, b] of Object.entries(e.binding)) {
    const visit = active.get(key);
    if (!visit || visit.decided || !b.act || b.step !== visit.step || b.gen !== visit.gen) continue;
    bound.push(visit);
   }
   if (calls.size > 0) {
    for (const visit of active.values()) visit.ambiguous = true;
    for (const pending of calls.values()) for (const visit of pending.visits) visit.ambiguous = true;
   }
   calls.set(e.call, { at: i, message: e.message_id, visits: bound });
  } else if (e.kind === "result") {
   const binding = calls.get(e.call);
   calls.delete(e.call);
   if (!binding) continue;
   for (const visit of binding.visits) {
    if (visit.decided || active.get(`${visit.flow.scope}/${visit.flow.id}`) !== visit) continue;
    const update = e.updates.find((u) => u.hash === visit.flow.hash && u.flow === `${visit.flow.scope}/${visit.flow.id}`);
    const step = visit.flow.steps.find((s) => s.name === visit.step)!;
    let advances = false;
    if (update?.facts) {
     const facts = completeForecastFacts(visit.flow, { ...visit.facts, ...update.facts });
     if (!facts) throw new Error("accepted update has undeclared facts");
     const names = Object.keys(update.facts);
     const declared = step.ok.some((ok) => ok.assign.every((a) => update.facts![a.fact] === a.value)) || (step.sets.length > 0 && step.sets.every((name) => names.includes(name)));
     advances = declared && names.some((name) => visit.facts[name] !== update.facts![name]);
    }
    if (!e.error && !advances) continue;
    visit.decided = true;
    const sample: ForecastSample = { flow_hash: visit.flow.hash, step: visit.step, facts: visit.facts, failed: e.error };
    if (run.coverage.timestamps && !visit.ambiguous) sample.elapsed_ms = e.ts - visit.ts;
    const interval = [...messages.values()].filter((m) => m.at >= visit.at && m.at <= i);
    const ownedMessages = [...calls.values()].filter((c) => c.at >= visit.at).map((c) => c.message);
    // Every charged message must belong wholly to this interval; a parallel batch is not divisible.
    const observedCalls = run.events.slice(visit.at, i + 1).filter((v): v is Extract<ForecastReplayEvent, { kind: "call" }> => v.kind === "call" && v.admitted);
    const covered = observedCalls.length > 0 && observedCalls.every((c) => interval.some((m) => m.event.id === c.message_id && m.event.call_ids.includes(c.call)));
    const unambiguous = interval.every((m) => m.event.call_ids.every((id) => observedCalls.some((c) => c.call === id))) && ownedMessages.length === 0;
    if (run.coverage.messages && !visit.ambiguous && covered && unambiguous && interval.every((m) => m.event.completed && m.event.cost_usd !== undefined)) {
     const total = interval.reduce((sum, m) => sum + m.event.cost_usd!, 0);
     if (Number.isFinite(total)) sample.cost_usd = total;
    }
    samples.push(sample);
   }
  } else if (e.kind === "turn") {
   // A new round abandons outstanding calls; those visits cannot be revived by a retry.
   for (const pending of calls.values()) for (const visit of pending.visits) active.delete(`${visit.flow.scope}/${visit.flow.id}`);
   calls.clear();
  } else if (e.kind === "interrupt" || e.kind === "discard") {
   active.clear(); calls.clear();
  }
 }
 return samples;
}

/** Pool distinct content, then recompute statistics over individual samples, never leaf medians. */
export function generateForecast(inputs: readonly unknown[]): ForecastFileV1 {
 const ids = new Map<string, string>();
 const runs = new Map<string, ForecastSample[]>();
 for (const input of inputs) {
  validateRun(input);
  const { id, ...content } = input;
  const digest = hash(canonical(content));
  const previous = ids.get(id);
  if (previous !== undefined && previous !== digest) throw new Error("conflicting repeated replay run");
  ids.set(id, digest);
  if (!runs.has(digest)) runs.set(digest, forecastSamples(input));
 }
 const groups = new Map<string, ForecastSample[]>();
 for (const samples of runs.values()) for (const sample of samples) {
  const key = JSON.stringify([sample.flow_hash, sample.step, canonicalFacts(sample.facts)]);
  const group = groups.get(key) ?? [];
  group.push(sample); groups.set(key, group);
 }
 const median = (values: number[]): number | null => {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle]! : values[middle - 1]! / 2 + values[middle]! / 2;
 };
 const rows: ForecastRow[] = [...groups.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, samples]) => {
  const first = samples[0]!;
  const costs = samples.flatMap((s) => s.cost_usd === undefined ? [] : [s.cost_usd]);
  const elapsed = samples.flatMap((s) => s.elapsed_ms === undefined ? [] : [s.elapsed_ms]);
  const failed = samples.filter((s) => s.failed).length;
  return { flow_hash: first.flow_hash, step: first.step, facts: first.facts, n: samples.length, failed, failure_rate: failed / samples.length, cost_n: costs.length, median_cost_usd: median(costs), elapsed_n: elapsed.length, median_elapsed_ms: median(elapsed) };
 });
 return { schema: "reflex.forecast", version: 1, corpus_hash: hash(canonical({ schema: "reflex.forecast.corpus", version: 1, runs: [...runs.keys()].sort() })), rows };
}

export function writeForecast(manifestPath: string, outPath: string): ForecastFileV1 {
 if (resolve(manifestPath) === resolve(outPath)) throw new Error("forecast output would overwrite its input manifest");
 const manifest = parseStrictJSON(readFileSync(manifestPath, "utf8"));
 if (!obj(manifest) || manifest.schema !== "reflex.forecast.corpus" || manifest.version !== 1 || !Array.isArray(manifest.runs) || !manifest.runs.every((p) => typeof p === "string") || Object.keys(manifest).some((k) => !["schema", "version", "runs"].includes(k))) throw new Error("forecast corpus manifest required");
 const paths = (manifest.runs as string[]).map((p) => resolve(dirname(manifestPath), p));
 if (paths.includes(resolve(outPath))) throw new Error("forecast output would overwrite a retained replay run");
 const file = generateForecast(paths.map((p) => parseStrictJSON(readFileSync(p, "utf8"))));
 writeFileSync(outPath, `${JSON.stringify(file, null, 2)}\n`, "utf8");
 return file;
}

if (import.meta.main) {
 try {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== "--manifest" || args[2] !== "--out") throw new Error("usage: forecast.ts --manifest <corpus.json> --out <forecast.json>");
  writeForecast(resolve(args[1]!), resolve(args[3]!));
 } catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
 }
}
