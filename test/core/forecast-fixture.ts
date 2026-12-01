import { parseFlow } from "../../src/core/flow.ts";
import type { Flow } from "../../src/types.ts";
import type { ForecastReplayEvent, ForecastRun } from "../../scripts/forecast.ts";

export const FORECAST_FLOW = `---
flow: 1
start: prompt text~go
---
## facts
stage: ready|done

## done
when: stage=done
terminal: done
Done.

## repair
when: stage=ready|?
act: command~^repair$
ok: text~accepted => stage=done
Repair.
`;
export function forecastFlow(): Flow {
 const flow = parseFlow(FORECAST_FLOW, "recovery.md", "pack");
 if ("message" in flow) throw new Error(flow.message);
 return flow;
}

export interface VisitSpec { result: "error" | "accepted" | "pending" | "unanswered"; cost?: number }
/** Explicit synthetic retained-record fixture, not a claim of observed host telemetry. */
export function retainedRun(id: string, visits: VisitSpec[], parallel = false): ForecastRun {
 const flow = forecastFlow();
 const events: ForecastReplayEvent[] = [{ kind: "snapshot", ts: 0, key: "pack/recovery", run: { hash: flow.hash, active: true, gen: "g1", facts: {} } }];
 for (let i = 0; i < visits.length; i++) {
  const visit = visits[i]!;
  const call = `c${i}`, message = `m${i}`;
  const start = 10 + i * 20;
  events.push({ kind: "assistant", ts: start, id: message, completed: true, call_ids: parallel ? [call, "parallel"] : [call], ...(visit.cost === undefined ? {} : { cost_usd: visit.cost }) });
  events.push({ kind: "call", ts: start, call, message_id: message, admitted: true, binding: { "pack/recovery": { gen: "g1", from: false, shared: false, step: "repair", act: true, fields: { tool: "bash", command: "repair" } } } });
  if (parallel) events.push({ kind: "call", ts: start + 1, call: "parallel", message_id: message, admitted: true, binding: {} });
  if (visit.result !== "unanswered") events.push({ kind: "result", ts: start + 10, call, error: visit.result === "error", updates: visit.result === "accepted" ? [{ flow: "pack/recovery", hash: flow.hash, event: "facts", call, facts: { stage: "done" } }] : [] });
 }
 return {
  schema: "reflex.forecast.run", version: 1, id,
  flows: [{ content: FORECAST_FLOW, path: "recovery.md", scope: "pack" }], events,
  verifier: { argv: ["verify"], cwd: ".", scriptSha256: "f".repeat(64), startedAt: 0, finishedAt: 100, code: 0, stdout: "", stderr: "", timedOut: false, cleanupVerified: true },
  coverage: { messages: true, timestamps: true },
 };
}
