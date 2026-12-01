import { isDeepStrictEqual } from "node:util";
import type { Flow, FlowRunSnapshot, FlowStackSnapshot } from "../types.ts";
import { instantiateFlow } from "./flow.ts";

export const FLOW_ROOT_CAP = 32;
export const FLOW_DEPTH_CAP = 2;
export const FLOW_STABILIZE_CAP = 64;
export const flowKey = (flow: Flow): string => `${flow.scope}/${flow.id}`;
export const freshFlowRun = (flow: Flow, gen: string): FlowRunSnapshot => ({ hash: flow.hash, active: true, gen, facts: {}, stuck: 0, blocks: 0 });

/** Validate the whole atomic snapshot; never select a parent from an invalid stack. */
export function validFlowStack(key: string, root: FlowRunSnapshot, value: unknown, flows?: readonly Flow[]): value is FlowStackSnapshot {
 if (!value || typeof value !== "object") return false;
 const s = value as Partial<FlowStackSnapshot>;
 if (s.version !== 1 || !Array.isArray(s.frames) || s.frames.length < 1 || s.frames.length > FLOW_DEPTH_CAP || !["Pass", "Continue", "Yield", "Push", "Done", "Fail"].includes(s.disposition ?? "")) return false;
 if (s.yieldOwner !== undefined && (!s.yieldOwner || typeof s.yieldOwner !== "object" || s.disposition !== "Yield" || typeof s.yieldOwner.flow !== "string" || typeof s.yieldOwner.step !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/.test(s.yieldOwner.owner) || !["wait", "user"].includes(s.yieldOwner.terminal))) return false;
 if (s.frames[0]?.key !== key || !isDeepStrictEqual(s.frames[0].run, root)) return false;
 if (s.force !== undefined && (!s.force || typeof s.force !== "object" || !["inject", "block", "native", "fail"].includes(s.force.stage) || !Number.isSafeInteger(s.force.attempts) || s.force.attempts < 0 || typeof s.force.flow !== "string" || typeof s.force.step !== "string")) return false;
 if (s.disposition === "Yield" && !s.yieldOwner) return false;
 for (let i = 0; i < s.frames.length; i++) {
  const frame = s.frames[i]!;
  if (!frame || typeof frame !== "object" || typeof frame.key !== "string" || !frame.run || typeof frame.run.hash !== "string" || typeof frame.run.active !== "boolean" || !frame.run.facts || typeof frame.run.facts !== "object" || Array.isArray(frame.run.facts) || !Number.isSafeInteger(frame.run.stuck) || frame.run.stuck < 0) return false;
  const r = frame.run;
  if (typeof r.gen !== "string" || r.gen.length === 0 || r.injected !== undefined && typeof r.injected !== "string" || r.blocks !== undefined && (!Number.isSafeInteger(r.blocks) || r.blocks < 0) || r.braked !== undefined && typeof r.braked !== "boolean" || r.err !== undefined && typeof r.err !== "string" || r.seq !== undefined && (!Number.isSafeInteger(r.seq) || r.seq < 0) || r.seen !== undefined && (!Array.isArray(r.seen) || r.seen.some(name => typeof name !== "string"))) return false;
  if (r.ext !== undefined && (r.ext === null || typeof r.ext !== "object" || Array.isArray(r.ext))) return false;
  if (Object.values(r.facts).some(fact => !fact || typeof fact !== "object" || typeof fact.v !== "string" || !Number.isFinite(fact.ts) || !Number.isSafeInteger(fact.calls) || fact.calls < 0)) return false;
  let f = flows?.find(f => flowKey(f) === frame.key);
  if (flows && (!f || f.hash !== frame.run.hash)) return false;
  if (i > 0) {
   if (typeof frame.parentStep !== "string" || f && f.start.event !== "parent") return false;
   const parent = flows?.find(f => flowKey(f) === s.frames![i - 1]!.key);
   const parentStep = parent?.steps.find(step => step.name === frame.parentStep && step.run === frame.key);
   if (parent && !parentStep) return false;
   if (f && parentStep && (f.params?.length || parentStep.runArgs)) {
    const inst = instantiateFlow(f, parentStep.runArgs);
    if ("message" in inst) return false;
    f = inst;
   }
  }
  if (f && Object.entries(frame.run.facts).some(([name, fact]) => !fact || !f.facts.some(d => d.name === name && d.values.includes(fact.v)) || !Number.isFinite(fact.ts) || !Number.isSafeInteger(fact.calls))) return false;
 }
 if (s.force) {
  const leaf = s.frames.at(-1)!;
  if (s.force.flow !== leaf.key || s.force.stage === "fail" && s.disposition !== "Fail" || s.disposition === "Fail" && s.force.stage !== "fail") return false;
  const f = flows?.find(f => flowKey(f) === leaf.key);
  if (f && !f.steps.some(step => step.name === s.force!.step)) return false;
 }
 if (flows && s.yieldOwner) {
  const leaf = s.frames.at(-1)!;
  let f = flows.find(f => flowKey(f) === leaf.key);
  if (f && s.frames.length > 1) {
   const parent = flows.find(x => flowKey(x) === s.frames![s.frames!.length - 2]!.key);
   const parentStep = parent?.steps.find(step => step.name === leaf.parentStep && step.run === leaf.key);
   if (parentStep && (f.params?.length || parentStep.runArgs)) {
    const inst = instantiateFlow(f, parentStep.runArgs);
    if (!("message" in inst)) f = inst;
   }
  }
  const step = f?.steps.find(step => step.name === s.yieldOwner!.step);
  if (s.frames.length !== 1 || s.yieldOwner.flow !== key || !step || step.terminal !== s.yieldOwner.terminal || (step.owner ?? (step.terminal === "wait" ? "scheduler" : "user")) !== s.yieldOwner.owner) return false;
 }
 return true;
}
