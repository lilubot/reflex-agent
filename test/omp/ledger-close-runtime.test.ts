// Generic HostProvider.observeExternalFlow contract tests: external flow observations drive
// facts, step text, stop gating, prior state persistence, stale-session discard, and externalOwned isolation.
import { expect, test } from "bun:test";
import { createFlowRuntime } from "../../src/runtime/index.ts";
import { inspectFlow } from "../../src/core/index.ts";
import type { Config, Flow, FlowSnapshot, HostProvider, HostProviderContext } from "../../src/types.ts";

const PACK = `---
flow: 1
start: result text~(?!)
---
## facts
dispatched: yes
completed: yes

## closed
when: completed=yes
terminal: done
External flow completed.

## work
when: dispatched=yes
act: command~^ext-watch-sync$
ok: text~^closed$ => completed=yes
External work active. Complete it before stopping.

## dispatch
when: dispatched=?
act: command~^ext-watch-sync$
ok: text~^work$ => dispatched=yes
External watch started.
`;

type ExtWatchState = {
 id: string[];
 stage: "" | "dispatch" | "work" | "closed";
 released: boolean;
 completed_here: boolean;
};

type WatchExt = {
 marker?: string;
 history?: string[];
 released?: boolean;
};

function harness() {
 const snapshots: FlowSnapshot[] = [];
 let nextState: ExtWatchState | undefined;
 const observedPriors: Array<WatchExt | undefined> = [];

 const provider: HostProvider = {
  id: "ext-watch",
  async observeExternalFlow(flow, run, ctx) {
   if (flow.id !== "external-watch" || ctx.isSub || ctx.paused) return undefined;
   const rawExt = run?.ext && typeof run.ext === "object" && !Array.isArray(run.ext)
    ? (run.ext["ext-watch"] as WatchExt | undefined)
    : undefined;
   observedPriors.push(rawExt);
   if (!nextState || !ctx.isCurrent()) return undefined;
   const identity = JSON.stringify(nextState.id);
   const marker = `${identity}:${nextState.stage}`;
   if (marker === rawExt?.marker) {
    if (rawExt.released === nextState.released) return undefined;
    return {
     released: nextState.released,
     externalOwned: true,
     ext: { ...rawExt, released: nextState.released },
    };
   }
   const history = rawExt?.history ?? [];
   const seen = history.includes(marker)
    || (nextState.stage === "closed" && !history.includes(`${identity}:work`) && !nextState.completed_here);
   const facts: Record<string, string> = nextState.stage === "closed"
    ? { dispatched: "yes", completed: "yes" }
    : nextState.stage === "work"
     ? { dispatched: "yes" }
     : {};
   return {
    active: nextState.stage === "dispatch" || nextState.stage === "work" || (nextState.stage === "closed" && !seen),
    facts,
    replaceFacts: true,
    injected: seen ? nextState.stage : undefined,
    released: nextState.released,
    externalOwned: true,
    ext: {
     marker,
     history: seen || !nextState.stage ? history : [...history, marker],
     released: nextState.released,
    },
   };
  },
 };

 const pCtx = (current: () => boolean): HostProviderContext => ({
  cwd: "/tmp/ext-watch",
  projectRoot: "/tmp/ext-watch",
  sessionId: "s1",
  controlSessionId: "s1",
  isSub: false,
  paused: false,
  isCurrent: current,
 });

 const rt = createFlowRuntime({
  log() {},
  notify() {},
  paused: () => false,
  toolCalls: () => 0,
  persist: (type, data) => {
   if (type === "dev.reflex.flow") snapshots.push(data as FlowSnapshot);
  },
  config: () => ({ flowStuckAfter: 2, maxStopBlocks: 10 } as Config),
  providers: [provider],
  providerContext: () => pCtx(() => true),
 });

 const parsed = inspectFlow(PACK, "external-watch.md", "user", true);
 if ("message" in parsed) throw new Error(parsed.message);
 rt.sync([parsed.flow as Flow]);

 return {
  rt,
  snapshots,
  observedPriors,
  pCtx,
  setState: (state: ExtWatchState | undefined) => {
   nextState = state;
  },
 };
}

test("an active external observation refuses stop; released allows stop; completion closes once", async () => {
 const { rt, pCtx, setState } = harness();
 expect(rt.stop()).toBeUndefined();

 setState({ id: ["owner", "item_1", "k", "evt-0"], stage: "work", released: false, completed_here: false });
 await rt.observeExternalFlows(pCtx(() => true), () => true);
 expect(rt.stepText()).toContain('step "work"');
 expect(rt.stop()).toBeDefined();

 setState({ id: ["owner", "item_1", "k", "evt-0"], stage: "work", released: true, completed_here: false });
 await rt.observeExternalFlows(pCtx(() => true), () => true);
 expect(rt.stop()).toBeUndefined();
 expect(rt.stepText()).not.toContain('step "closed"');

 setState({ id: ["owner", "item_1", "k", "evt-0"], stage: "closed", released: false, completed_here: true });
 await rt.observeExternalFlows(pCtx(() => true), () => true);
 expect(rt.stepText()).toContain('step "closed"');

 await rt.observeExternalFlows(pCtx(() => true), () => true);
 expect(rt.stepText()).toBe("");
});

test("prior snapshot ext is passed to observeExternalFlow; undefined or stale observations change nothing", async () => {
 const { rt, snapshots, observedPriors, pCtx, setState } = harness();

 setState({ id: ["owner", "item_1", "k", "evt-0"], stage: "work", released: false, completed_here: false });
 await rt.observeExternalFlows(pCtx(() => true), () => true);
 const before = snapshots.length;

 setState(undefined);
 await rt.observeExternalFlows(pCtx(() => true), () => true);
 expect(observedPriors.at(-1)).toEqual({
  marker: '["owner","item_1","k","evt-0"]:work',
  history: ['["owner","item_1","k","evt-0"]:work'],
  released: false,
 });
 expect(snapshots.length).toBe(before);

 setState({ id: ["owner", "item_1", "k", "evt-0"], stage: "closed", released: false, completed_here: true });
 await rt.observeExternalFlows(pCtx(() => false), () => false); // session changed during async observation
 expect(snapshots.length).toBe(before);
 expect(rt.stop()).toBeDefined();
});

test("an externalOwned flow never binds a model tool call as its producer", async () => {
 const { rt, pCtx, setState } = harness();
 setState({ id: ["owner", "item_1", "k", "evt-0"], stage: "work", released: false, completed_here: false });
 await rt.observeExternalFlows(pCtx(() => true), () => true);
 expect(rt.wouldBlockTool({ tool: "bash", command: "ext-watch-sync" })).toBe(false);
 expect(rt.guardTool({ tool: "bash", command: "ext-watch-sync" }, "c1")).toBeUndefined();
 expect(rt.inFlight()).toBe(false);
});
