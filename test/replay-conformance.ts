import { expect } from "bun:test";
import { currentStep } from "../src/core/index.ts";
import type { Config, Flow, FlowSnapshot, FlowYieldOwner } from "../src/types.ts";
const slashes = (p: string) => p.replace(/\\/g, "/"); // spend keys are normalized to "/" (spendKeyOf)

export type ReplayHost = "omp" | "claude-code";
export type ReplayActor = { sub?: boolean; id?: string; parentId?: string; task?: string };
export type ReplayState = { spent: string[]; toolCalls: number; sessionTools: string[]; paused: boolean; flows: Record<string, { active: boolean; step: string | null; facts: Record<string, string> }> };
export type ReplayJob = { job: string; text: string; state: "running" | "completed" | "failed" | "cancelled"; incomplete?: boolean };
export type ReplayStep = { label?: string; signal: { actor?: string; event: "prompt" | "tool" | "result" | "async-result" | "stop" | "turn" | "restore" | "reload" | "branch" | "fork" | "compact" | "pause" | "resume"; fields?: Record<string, string>; call?: string; isError?: boolean; phase?: "running" | "final"; job?: { id: string; state: ReplayJob["state"] }; jobs?: ReplayJob[]; edit?: Record<string, string | null>; before?: string; after?: string }; expect?: { block?: string | null; reason?: string | null; context?: string | null; text?: string[]; bodies?: Record<string, string>; stop?: string | null; divergence?: string[]; state?: Partial<ReplayState>; facts?: Record<string, string>[]; reject?: string[]; pending?: string[]; disposition?: string; stack?: string[]; yieldOwner?: FlowYieldOwner | null; flowstuck?: Record<string, unknown>[]; forceStage?: string; forceAttempts?: number; nativeRequests?: string[] } };
export type ReplayRow = { id: string; hosts?: ReplayHost[]; replay?: boolean; actors?: Record<string, ReplayActor>; runIds?: string[]; root?: string; nativeToolChoice?: "named" | "none" | "unknown"; files: Record<string, { content: string } | { from: string; replace?: [string, string][] }>; paused?: boolean; config?: Partial<Config>; steps: ReplayStep[]; loadErrors?: string[]; loadErrorMessages?: Record<string, string> };
export function hosts(row: ReplayRow): ReplayHost[] {
 const selected = row.hosts ?? ["omp", "claude-code"];
 if (!selected.length || new Set(selected).size !== selected.length || selected.some((h) => h !== "omp" && h !== "claude-code")) throw new Error(`${row.id}: invalid hosts`);
 const labels = new Set(["root"]);
 for (const step of row.steps) {
  if (step.signal.actor !== undefined && (!row.actors || !Object.hasOwn(row.actors, step.signal.actor))) throw new Error(`${row.id}: unknown actor ${step.signal.actor}`);
  if (step.signal.event === "branch" && typeof step.signal.before !== "string") throw new Error(`${row.id}: branch requires before`);
  if (step.signal.event === "fork" && typeof step.signal.after !== "string") throw new Error(`${row.id}: fork requires after`);
  if (!["branch", "fork", "compact", "pause", "resume", "restore", "reload", "async-result"].includes(step.signal.event) && step.signal.fields === undefined) throw new Error(`${row.id}: ${step.signal.event} requires fields`);
  const target = step.signal.before ?? step.signal.after;
  if (target !== undefined && !labels.has(target)) throw new Error(`${row.id}: missing prefix ${target}`);
  if (step.label) { if (labels.has(step.label)) throw new Error(`${row.id}: duplicate label ${step.label}`); labels.add(step.label); }
 }
 return selected;
}
export function readable(home: string, durable: { spent: string[]; toolCalls: number; sessionTools: string[]; paused: boolean; snapshots: FlowSnapshot[] }, flows: Flow[]): ReplayState {
 const base = `${slashes(home).replace(/\/+$/, "")}/`;
 return { spent: durable.spent.map((p) => { const k = slashes(p); return k.startsWith(base) ? k.slice(base.length) : k; }).sort(), toolCalls: durable.toolCalls, sessionTools: durable.sessionTools, paused: durable.paused,
 flows: Object.fromEntries(durable.snapshots.map(({ key, run }) => { const flow = flows.find((f) => `${f.scope}/${f.id}` === key)!; return [key, { active: run.active, step: flow ? currentStep(flow, (name) => run.facts[name]?.v ?? "?")?.name ?? null : null, facts: Object.fromEntries(Object.entries(run.facts).map(([k, f]) => [k, f.v])) }]; })) };
}
export function assertStep(row: ReplayRow, index: number, got: Record<string, unknown>) {
 for (const [key, value] of Object.entries(row.steps[index]!.expect ?? {})) {
  const actual = got[key] ?? (key === "text" ? [] : null);
  if (key === "state") expect({ row: row.id, step: index, state: actual }).toMatchObject({ row: row.id, step: index, state: value });
  else if (key === "flowstuck") {
   // exact list length; each record matches only the fields it names
   const records = value as Record<string, unknown>[];
   const list = (got.flowstuck ?? []) as Record<string, unknown>[];
   expect({ row: row.id, step: index, flowstuck: list.length }).toEqual({ row: row.id, step: index, flowstuck: records.length });
   records.forEach((record, k) => expect(list[k]).toMatchObject(record));
  } else expect({ row: row.id, step: index, [key]: actual }).toEqual({ row: row.id, step: index, [key]: key === "text" ? [...value as string[]].sort() : value });
 }
}
