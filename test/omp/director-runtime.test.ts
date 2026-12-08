import { expect, test } from "bun:test";
import { isDeepStrictEqual } from "node:util";
import { createFlowRuntime, FLOW_TYPE, collectClaim, notifyOnSignal, resetProviders, restoreProviders, runBounded, safeExemptTool, type FlowDeps } from "../../src/runtime/index.ts";
import { inspectFlow } from "../../src/core/index.ts";
import type { Config, Flow, FlowSnapshot, HostProvider, HostProviderContext } from "../../src/types.ts";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";

function harness(childTerminal = "done", shadow = false, extra: Partial<FlowDeps> = {}) {
 const files = [
  ["director", `---\nflow: 1\nstart: prompt text~^go$\n${shadow ? "state: shadow\n" : ""}---\n## facts\n## review-child\nwhen: review=?\nrun: user/review\nReview child.\n## finished\nwhen: review=${childTerminal}\nterminal: ${childTerminal}\n${childTerminal !== "done" ? "owner: alice\n" : ""}Finished.\n`],
  ["review", `---\nflow: 1\nstart: parent\n---\n## facts\nx: yes\n## inspect\nwhen: x=?\nact: command~^tool review$\nforce: bash\nok: => x=yes\nInspect.\n## reviewed\nwhen: x=yes\nterminal: ${childTerminal}\n${childTerminal !== "done" ? "owner: alice\n" : ""}Reviewed.\n`],
 ];
 const snapshots: FlowSnapshot[] = [], failures: unknown[] = [], logs: unknown[] = [];
 const rt = createFlowRuntime({ log: r => logs.push(r), persist: (type, data) => { if (type === "dev.reflex.flow") snapshots.push(data as FlowSnapshot); if (type === "dev.reflex.flowstuck") failures.push(data); }, notify() {}, paused: () => false, toolCalls: () => 0, config: () => ({ flowStuckAfter: 2, maxStopBlocks: 10 } as Config), ...extra });
 const flows = files.map(([id, text]) => { const parsed = inspectFlow(text!, `${id}.md`, "user", true); if ("message" in parsed) throw new Error(parsed.message); return parsed.flow; });
 rt.sync(flows as Flow[]);
 return { rt, snapshots, failures, logs, flows };
}

test("Director pushes privately and atomically returns a proven child outcome", () => {
 const { rt, snapshots } = harness();
 rt.start("prompt", { text: "go" });
 expect(rt.stepText()).toContain('step "inspect"');
 expect(snapshots.at(-1)!.stack!.frames.map((f) => f.key)).toEqual(["user/director", "user/review"]);
 expect(rt.guardTool({ tool: "bash", command: "tool review" }, "c1")).toBeUndefined();
 rt.result("c1", "ok", false);
 expect(rt.stepText()).toContain('step "finished"');
 const last = snapshots.at(-1)!;
 expect(last.key).toBe("user/director");
 expect(last.run.active).toBe(false);
 expect(last.run.facts.review!.v).toBe("done");
 expect(last.stack!.disposition).toBe("Done");
 expect(last.stack!.frames[0]!.run).toEqual(last.run);
});

test("completed Directors do not append snapshots for unrelated tool traffic", () => {
 const { rt, snapshots } = harness();
 rt.start("prompt", { text: "go" }); rt.stepText();
 rt.guardTool({ tool: "bash", command: "tool review" }, "review");
 rt.result("review", "ok", false); rt.stepText();
 const completed = structuredClone(snapshots);
 for (let i = 0; i < 100; i++) rt.result(`unrelated-${i}`, "ordinary output", false);
 expect(snapshots).toEqual(completed);
 expect(snapshots.at(-1)!.stack!.disposition).toBe("Done");
});

test("Unknown native capability fails open after two delivered refusals", () => {
 const { rt, failures, snapshots } = harness();
 rt.start("prompt", { text: "go" }); rt.stepText();
 expect(rt.stop()).toContain("Inspect.");
 expect(rt.stop()).toContain("Inspect.");
 expect(rt.stop()).toBeUndefined();
 expect(failures).toHaveLength(1);
 expect(failures[0]).toMatchObject({ key: "user/director", disposition: "Fail", needs_owner: true, leaf: "user/review" });
 expect(snapshots.at(-1)!.stack!.force!.stage).toBe("fail");
 expect(rt.stop()).toBeUndefined();
});

test("The 33rd independent root is rejected without evicting the first 32", () => {
 const { rt, snapshots, logs, flows } = harness();
 const root = flows[0]!;
 rt.sync([...Array.from({ length: 33 }, (_, i) => ({ ...root, id: `root-${i}`, hash: `root-${i}` })), flows[1]!]);
 rt.start("prompt", { text: "go" });
 rt.stepText();
 expect(rt.summary()).toHaveLength(32);
 expect(logs).toContainEqual(expect.objectContaining({ flow: "user/root-32", event: "reject", reason: "active root stack cap" }));
 expect(new Set(snapshots.filter(s => s.run.active).map(s => s.key)).size).toBe(32);
});

test("Shared child definitions have private generations and root-keyed exported bindings", () => {
 const { rt, snapshots, flows } = harness();
 rt.sync([flows[0]!, { ...flows[0]!, id: "second", hash: "second" }, flows[1]!]);
 rt.start("prompt", { text: "go" }); rt.stepText();
 rt.guardTool({ tool: "bash", command: "tool review" }, "c");
 const bindings = rt.exportBinding("c")!;
 expect(Object.keys(bindings)).toEqual(["user/director", "user/second"]);
 expect(bindings["user/director"]!.gen).not.toBe(bindings["user/second"]!.gen);
 expect(bindings["user/director"]!.frame).toBe("user/review");
 expect(snapshots.filter(s => s.stack?.frames.length === 2).every(s => s.run.facts.review === undefined)).toBe(true);
 rt.result("c", "ok", false);
 expect(rt.stepText()).toContain('step "finished"');
});

test("Unexpected third-frame depth fails the affected root once, without a successful return", () => {
 const { rt, snapshots, failures, flows } = harness();
 const child = { ...flows[1]!, steps: [{ ...flows[0]!.steps[0]!, run: "user/grandchild" }], returns: [{ fact: "review", child: "user/grandchild" }] };
 rt.sync([flows[0]!, child, { ...flows[1]!, id: "grandchild" }]);
 rt.start("prompt", { text: "go" });
 expect(rt.stepText()).toBe("");
 expect(failures).toHaveLength(1);
 expect(snapshots.at(-1)!.stack!.disposition).toBe("Fail");
 expect(snapshots.at(-1)!.run.facts.review).toBeUndefined();
 rt.stepText(); rt.stop();
 expect(failures).toHaveLength(1);
});

test("TTL expires ordinary suspended parent facts before routing the child return", () => {
 const { rt, snapshots, flows } = harness();
 const root: Flow = {
  ...flows[0]!, ttl: { n: 1, unit: "s" }, facts: [...flows[0]!.facts, { name: "fresh", values: ["yes"] }],
  steps: [
   flows[0]!.steps[0]!,
   { ...flows[0]!.steps[1]!, name: "expired", when: [{ fact: "review", negate: false, values: ["done"] }, { fact: "fresh", negate: false, values: ["?"] }], body: "Expired parent facts." },
   { ...flows[0]!.steps[1]!, name: "fresh", when: [{ fact: "review", negate: false, values: ["done"] }, { fact: "fresh", negate: false, values: ["yes"] }], body: "Still fresh." },
  ],
 };
 rt.sync([root, flows[1]!]); rt.start("prompt", { text: "go" }); rt.stepText();
 const saved = structuredClone(snapshots.at(-1)!);
 saved.run.facts.fresh = { v: "yes", ts: Date.now() - 2000, calls: 0 };
 saved.stack!.frames[0]!.run = structuredClone(saved.run);
 // A selected-branch entry containing a fully formed production snapshot.
 const entries = [{ type: "custom", customType: "dev.reflex.flow", data: saved }] as unknown as SessionEntry[];
 rt.restore(entries);
 rt.guardTool({ tool: "bash", command: "tool review" }, "c");
 rt.result("c", "ok", false);
 expect(rt.stepText()).toContain('step "expired"');
 expect(snapshots.at(-1)!.run.facts.review!.v).toBe("done");
});

test("Unchanged current-act results cannot rearm force escalation", () => {
 const { rt, flows, failures } = harness();
 const child = { ...flows[1]!, steps: flows[1]!.steps.map(step => step.act ? { ...step, ok: [] } : step) };
 rt.sync([flows[0]!, child]); rt.start("prompt", { text: "go" }); rt.stepText();
 for (let i = 0; i < 3; i++) {
  expect(rt.guardTool({ tool: "bash", command: "tool review" }, `c${i}`)).toBeUndefined();
  rt.result(`c${i}`, "no change", false);
 }
 expect(failures).toHaveLength(1);
 expect(rt.stop()).toBeUndefined();
});

test("Runtime stabilization accepts 64 push/pop transitions and fails before transition 65", () => {
 for (const count of [32, 33]) {
  const { rt, flows, failures, snapshots } = harness();
  // Bypass loading deliberately: checked inventories cannot reach this defensive runtime bound.
  const names = Array.from({ length: count }, (_, i) => `child-${i}`);
  const children: Flow[] = names.map(id => ({
   ...flows[1]!, id, hash: id,
   steps: [{ ...flows[1]!.steps[1]!, when: [{ fact: "x", negate: false, values: ["?"] }] }],
  }));
  const root: Flow = {
   ...flows[0]!,
   facts: names.map(name => ({ name, values: ["done", "wait", "user"] })),
   returns: names.map(fact => ({ fact, child: `user/${fact}` })),
   steps: [
    ...names.map((name, i) => ({
     ...flows[0]!.steps[0]!, name, run: `user/${name}`,
     when: [...names.slice(0, i).map(fact => ({ fact, negate: false, values: ["done"] })), { fact: name, negate: false, values: ["?"] }],
    })),
    { ...flows[0]!.steps[1]!, when: names.map(fact => ({ fact, negate: false, values: ["done"] })) },
   ],
  };
  rt.sync([root, ...children]); rt.start("prompt", { text: "go" });
  const body = rt.stepText();
  expect(failures).toHaveLength(count === 32 ? 0 : 1);
  expect(snapshots.at(-1)!.stack!.disposition).toBe(count === 32 ? "Done" : "Fail");
  expect(body).toBe(count === 32 ? 'Flow director, step "finished": Finished.' : "");
 }
});


test("Native forcing skips unrepresentable commands and failed adapter deliveries", () => {
 for (const representable of [false, true]) {
  let requests = 0;
  const { rt, flows, failures } = harness("done", false, {
   nativeToolChoice: () => "named",
   requestTool: () => { requests++; return false; },
  });
  const child: Flow = { ...flows[1]!, steps: flows[1]!.steps.map(step => step.act && representable ? { ...step, act: { kind: "regex", field: "tool", source: "^bash$", regex: /^bash$/i } } : step) };
  rt.sync([flows[0]!, child]); rt.start("prompt", { text: "go" }); rt.stepText();
  rt.stop(); rt.stop();
  expect(rt.stop()).toBeUndefined();
  expect(requests).toBe(representable ? 1 : 0);
  expect(failures).toHaveLength(1);
 }
});

test("Malformed frame data fails closed at the selected-branch restore seam", () => {
 const { rt, snapshots, logs } = harness();
 rt.start("prompt", { text: "go" }); rt.stepText();
 const saved = snapshots.at(-1)!;
 const data = { ...saved, stack: { ...saved.stack, frames: [null] } };
 const entries = [{ type: "custom", customType: "dev.reflex.flow", data }] as unknown as SessionEntry[];
 expect(() => rt.restore(entries)).not.toThrow();
 expect(rt.summary()).toEqual([]);
 expect(logs).toContainEqual(expect.objectContaining({ event: "discard", reason: "invalid stack snapshot" }));
});

test("a restored Director loses the whole stack when its child is gated off", () => {
 let sub = false;
 const { rt, snapshots, logs, flows } = harness("done", false, {
  isSub: () => sub,
  inherited: () => new Set(["user/director"]),
 });
 rt.start("prompt", { text: "go" }); rt.stepText();
 const saved = snapshots.at(-1)!;
 expect(saved.stack?.frames.map(frame => frame.key)).toEqual(["user/director", "user/review"]);
 rt.restore([{ type: "custom", customType: "dev.reflex.flow", data: saved }]);
 expect(rt.snapshot()).toHaveLength(1);
 sub = true;
 rt.sync(flows);
 expect(rt.snapshot()).toEqual([]);
 expect(logs).toContainEqual(expect.objectContaining({ flow: "user/director", event: "discard" }));
});

test("postmerge a completed job of a suspended parent is released without touching the child", () => {
 const files = [
  ["director", "---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\nfrom: command~^(prod2?|excl)$\nshared: command~^prod2?$\nq: yes\np: yes\n## first\nwhen: q=?\nact: command~^prod2$\nok: => q=yes\nFirst.\n## review-child\nwhen: q=yes, review=?\nrun: user/review\nRun review.\n## second\nwhen: review=done, p=?\nact: command~^excl$\nok: => p=yes\nSecond.\n## fin\nwhen: review=done, p=yes\nterminal: done\nFin.\n"],
  ["review", "---\nflow: 1\nstart: parent\n---\n## facts\nx: done\n## inspect\nwhen: x=?\nact: command~^tool review$\nok: => x=done\nInspect.\n## reviewed\nwhen: x=done\nterminal: done\nReviewed.\n"],
 ];
 const snapshots: FlowSnapshot[] = [], rows: { event: string }[] = [];
 const rt = createFlowRuntime({ log: r => rows.push(r), persist: (type, data) => { if (type === "dev.reflex.flow") snapshots.push(data as FlowSnapshot); }, notify() {}, paused: () => false, toolCalls: () => 0, config: () => ({ flowStuckAfter: 2, maxStopBlocks: 10 } as Config) });
 rt.sync(files.map(([id, text]) => { const parsed = inspectFlow(text!, `${id}.md`, "user", true); if ("message" in parsed) throw new Error(parsed.message); return parsed.flow as Flow; }));
 rt.start("prompt", { text: "go" }); rt.stepText();
 // A shared background producer is pending on the parent, then a second shared call advances into the child.
 expect(rt.guardTool({ tool: "bash", command: "prod" }, "a")).toBeUndefined();
 rt.result("a", "", false, "running", { id: "bgA", state: "running" });
 expect(rt.guardTool({ tool: "bash", command: "prod2" }, "b")).toBeUndefined();
 rt.result("b", "ok", false);
 expect(rt.stepText()).toContain('step "inspect"');
 const facts = rows.filter(r => r.event === "facts").length;
 rt.asyncResult([{ job: "bgA", text: "ok", state: "completed" }]);
 const suspended = snapshots.at(-1)!.stack!;
 expect(suspended.frames.map(f => f.key)).toEqual(["user/director", "user/review"]);
 expect(suspended.frames[0]!.run.pendingJobs ?? []).toEqual([]); // the completed job no longer pends on the parent
 expect(suspended.frames[1]!.run.facts.x).toBeUndefined(); // and its output never reached the child
 expect(rows.filter(r => r.event === "facts")).toHaveLength(facts);
 expect(rt.guardTool({ tool: "bash", command: "tool review" }, "c")).toBeUndefined();
 rt.result("c", "ok", false);
 expect(rt.stepText()).toContain('step "second"');
 expect(rt.guardTool({ tool: "bash", command: "excl" }, "d")).toBeUndefined(); // no stale in-flight producer blocks the exclusive one
});

test("Native forcing skips multi-field comma-AND act matchers", () => {
 let requests = 0;
 const { rt, flows, failures } = harness("done", false, {
  nativeToolChoice: () => "named",
  requestTool: () => { requests++; return false; },
 });
 const child: Flow = {
  ...flows[1]!,
  steps: flows[1]!.steps.map((step) =>
   step.act
    ? {
       ...step,
       act: {
        kind: "and",
        matchers: [
         { kind: "regex", field: "tool", source: "^bash$", regex: /^bash$/i },
         { kind: "regex", field: "command", source: "^tool review$", regex: /^tool review$/i },
        ],
       },
      }
    : step,
  ),
 };
 rt.sync([flows[0]!, child]);
 rt.start("prompt", { text: "go" });
 rt.stepText();
 rt.stop();
 rt.stop();
 expect(rt.stop()).toBeUndefined();
 expect(requests).toBe(0);
 expect(failures).toHaveLength(1);
});

test("activeFlows exposes concurrent roots sharing a child at distinct steps, excludes paused, and respects ttl: Nt", () => {
 let calls = 0;
 let paused = false;
 const dirA = `---\nflow: 1\nstart: prompt text~^go-a$\n---\n## facts\n## rev\nwhen: shared_child=?\nrun: user/shared_child\nRun A.\n## fin\nwhen: shared_child!=?\nterminal: wait\nowner: alice\nWait A.\n`;
 const dirB = `---\nflow: 1\nstart: prompt text~^go-b$\n---\n## facts\n## rev\nwhen: shared_child=?\nrun: user/shared_child\nRun B.\n## fin\nwhen: shared_child!=?\nterminal: wait\nowner: alice\nWait B.\n`;
 const child = `---\nflow: 1\nttl: 2t\nstart: parent\n---\n## facts\ns1: ok\ns2: ok\n## step1\nwhen: s1=?\nact: command~^one$\nok: => s1=ok\nOne.\n## step2\nwhen: s1=ok, s2=?\nact: command~^two$\nok: => s2=ok\nTwo.\n## fin\nwhen: s2=ok\nterminal: done\nDone.\n`;
 const rt = createFlowRuntime({
  log() {}, persist() {}, notify() {},
  paused: () => paused,
  toolCalls: () => calls,
  config: () => ({ flowStuckAfter: 2, maxStopBlocks: 10 } as Config),
 });
 const parsed = [
  ["dir-a", dirA],
  ["dir-b", dirB],
  ["shared_child", child],
 ].map(([id, text]) => {
  const r = inspectFlow(text!, `${id}.md`, "user", true);
  if ("message" in r) throw new Error(r.message);
  return r.flow as Flow;
 });
 rt.sync(parsed);
 rt.start("prompt", { text: "go-a" });
 rt.stepText();
 calls++;
 rt.guardTool({ tool: "bash", command: "one" }, "c1");
 rt.result("c1", "ok", false);
 rt.start("prompt", { text: "go-b" });
 rt.stepText();
 expect(rt.activeFlows()).toEqual([
  { key: "user/dir-a", step: "rev" },
  { key: "user/shared_child", step: "step2" },
  { key: "user/dir-b", step: "rev" },
  { key: "user/shared_child", step: "step1" },
 ]);
 paused = true;
 expect(rt.activeFlows()).toEqual([]);
 paused = false;
 calls = 3;
 expect(rt.activeFlows()).toEqual([
  { key: "user/dir-a", step: "rev" },
  { key: "user/shared_child", step: "step1" },
  { key: "user/dir-b", step: "rev" },
  { key: "user/shared_child", step: "step1" },
 ]);
});

test("TTL checkpoint returning after child pop re-delivers its recap", () => {
 let calls = 0;
 const dir = `---
flow: 1
start: prompt text~^go-recap$
ttl: 2t
---
## facts
chk: ok
shipped: yes

## gate
when: chk=?
act: command~^check$
ok: => chk=ok
recap: Checkpoint expired: re-run check.
Run initial check.

## sub
when: chk=ok, subchild=?
run: user/subchild
Run child.

## ship
when: chk=ok, subchild=done, shipped=?
act: command~^ship$
ok: => shipped=yes
Run ship.

## fin
when: shipped=yes
terminal: done
Done.
`;
 const child = `---
flow: 1
start: parent
---
## facts
x: ok

## c1
when: x=?
act: command~^child1$
ok: => x=ok
Run child1.

## cdone
when: x=ok
terminal: done
Child done.
`;
 const logs: unknown[] = [];
 const rt = createFlowRuntime({
  log: (r) => logs.push(r),
  persist() {},
  notify() {},
  paused: () => false,
  toolCalls: () => calls,
  config: () => ({ flowStuckAfter: 2, maxStopBlocks: 10 } as Config),
 });
 const parsed = [
  ["director", dir],
  ["subchild", child],
 ].map(([id, text]) => {
  const r = inspectFlow(text!, `${id}.md`, "user", true);
  if ("message" in r) throw new Error(r.message);
  return r.flow as Flow;
 });
 rt.sync(parsed);
 rt.start("prompt", { text: "go-recap" });
 expect(rt.stepText()).toContain("Run initial check.");
 calls++;
 rt.guardTool({ tool: "bash", command: "check" }, "t1");
 rt.result("t1", "ok", false);
 expect(rt.stepText()).toContain("Run child1.");
 calls += 2; // expire chk (ttl: 2t) while child is pushed
 rt.guardTool({ tool: "bash", command: "child1" }, "t2");
 rt.result("t2", "ok", false);
 const afterPop = rt.stepText();
 expect(afterPop).toContain('Flow director, step "gate": Checkpoint expired: re-run check.');
 expect(logs).toContainEqual(expect.objectContaining({ flow: "user/director", event: "step", step: "gate", recap: true, delivered: true }));
});

test("observeExternalFlows keeps stacked flow snapshot synchronized across replaceFacts and incremental updates", async () => {
 let nextObs: Record<string, unknown> | undefined;
 const provider: HostProvider = {
  id: "stack-ext",
  observeExternalFlow: async (flow) => (flow.id === "director" ? (nextObs as never) : undefined),
 };
 const pCtx: HostProviderContext = { cwd: "/repo", sessionId: "s1", controlSessionId: "s1", isSub: false, paused: false, isCurrent: () => true };
 const { rt, snapshots, logs, flows } = harness("done", false, { providers: [provider], providerContext: () => pCtx });
 rt.start("prompt", { text: "go" });
 expect(rt.stepText()).toContain('step "inspect"');
 expect(rt.snapshot()[0]!.stack!.frames).toHaveLength(2);

 nextObs = { active: true, released: false, ext: { step: 1 } };
 await rt.observeExternalFlows(pCtx, () => true);
 const incSnap = rt.snapshot()[0]!;
 expect(isDeepStrictEqual(incSnap.run, incSnap.stack!.frames[0]!.run)).toBe(true);
 expect(incSnap.run.ext).toEqual({ "stack-ext": { step: 1 } });

 nextObs = { active: true, replaceFacts: true, released: false, ext: { reset: true } };
 await rt.observeExternalFlows(pCtx, () => true);
 const repSnap = rt.snapshot()[0]!;
 expect(isDeepStrictEqual(repSnap.run, repSnap.stack!.frames[0]!.run)).toBe(true);
 expect(repSnap.run.ext).toEqual({ "stack-ext": { reset: true } });

 const { rt: rt2, logs: logs2 } = harness("done", false, { providers: [provider], providerContext: () => pCtx });
 rt2.sync(flows as Flow[]);
 rt2.restore([{ type: "custom", id: "e1", customType: FLOW_TYPE, data: snapshots.at(-1)! } as unknown as SessionEntry]);
 expect(logs2).toEqual([]);
 expect(rt2.snapshot()[0]!.run.gen).toBe(repSnap.run.gen);
});

test("FlowRunSnapshot.ext rejects __proto__/prototype _reflex bypass and preserves stop block", async () => {
 const flowText = `---
flow: 1
start: result text~(?!)
---
## facts
started: yes

## work
when: started=yes
act: command~^prod$
ok: => started=yes
Work.
`;
 const parsed = inspectFlow(flowText, "ext.md", "user", true);
 if ("message" in parsed) throw new Error(parsed.message);
 const flow = parsed.flow as Flow;

 const providers: HostProvider[] = [
  { id: "legit", observeExternalFlow: async () => ({ active: true, facts: { started: "yes" }, released: false, ext: { ok: 1 } }) },
  { id: "__proto__", observeExternalFlow: async () => ({ active: true, released: false, ext: { _reflex: { released: true }, polluted: true } }) },
  { id: "constructor", observeExternalFlow: async () => ({ active: true, released: false, ext: { _reflex: { released: true } } }) },
  { id: "_reflex", observeExternalFlow: async () => ({ active: true, released: false, ext: { released: true } }) },
 ];
 const pCtx: HostProviderContext = { cwd: "/repo", sessionId: "s1", controlSessionId: "s1", isSub: false, paused: false, isCurrent: () => true };
 const rt = createFlowRuntime({ log() {}, persist() {}, notify() {}, paused: () => false, toolCalls: () => 0, config: () => ({ flowStuckAfter: 2, maxStopBlocks: 10 } as Config), providers, providerContext: () => pCtx });
 rt.sync([flow]);
 await rt.observeExternalFlows(pCtx, () => true);

 expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
 const snap = rt.snapshot()[0]!;
 expect(Object.getPrototypeOf(snap.run.ext)).toBe(Object.prototype);
 expect(Object.hasOwn(snap.run.ext ?? {}, "_reflex")).toBe(false);
 expect(rt.stop()).toContain("Flow ext is at step");

 // Prototype-inherited _reflex on a restored entry must not bypass stop()
 const protoExt = Object.setPrototypeOf({}, { _reflex: { released: true } });
 const rt2 = createFlowRuntime({ log() {}, persist() {}, notify() {}, paused: () => false, toolCalls: () => 0, config: () => ({ flowStuckAfter: 2, maxStopBlocks: 10 } as Config) });
 rt2.sync([flow]);
 rt2.restore([{
  type: "custom",
  id: "e1",
  customType: FLOW_TYPE,
  data: { key: "user/ext", run: { hash: flow.hash, active: true, gen: "g1", stuck: 0, blocks: 0, facts: { started: { v: "yes", ts: 1, calls: 0 } }, ext: protoExt } },
 } as unknown as SessionEntry]);
 expect(rt2.stop()).toContain("Flow ext is at step");
});

test("observeExternalFlows fails open on throwing obs getters, revoked Proxy, throwing p.observeExternalFlow, and stateful TOCTOU getters", async () => {
 const flowText = `---
flow: 1
start: result text~(?!)
---
## facts
started: yes

## work
when: started=yes
act: command~^prod$
ok: => started=yes
Work.
`;
 const parsed = inspectFlow(flowText, "failopen.md", "user", true);
 if ("message" in parsed) throw new Error(parsed.message);
 const flow = parsed.flow as Flow;
 const pCtx: HostProviderContext = { cwd: "/repo", sessionId: "s1", controlSessionId: "s1", isSub: false, paused: false, isCurrent: () => true };

 const revocable = Proxy.revocable({ active: true, facts: { started: "yes" } }, {});
 revocable.revoke();

 let replaceCalls = 0;
 let injectedCalls = 0;
 const statefulObs = {
  active: true,
  facts: { started: "yes" },
  get replaceFacts() { return ++replaceCalls === 1; },
  get injected() { return ++injectedCalls === 1 ? "work" : (123 as unknown as string); },
 };

 const providers: HostProvider[] = [
  { id: "bad-hook-getter", get observeExternalFlow() { throw new Error("hook getter boom"); } } as HostProvider,
  { id: "bad-active-getter", observeExternalFlow: async () => ({ get active() { throw new Error("active getter boom"); } } as never) },
  { id: "revoked-proxy", observeExternalFlow: async () => revocable.proxy as never },
  { id: "stateful-toctou", observeExternalFlow: async () => statefulObs as never },
 ];

 const rt = createFlowRuntime({
  log() {},
  persist() {},
  notify() {},
  paused: () => false,
  toolCalls: () => 0,
  config: () => ({ flowStuckAfter: 2, maxStopBlocks: 10 } as Config),
  providers,
  providerContext: () => pCtx,
 });
 rt.sync([flow]);
 await rt.observeExternalFlows(pCtx, () => true);

 expect(replaceCalls).toBe(1);
 expect(injectedCalls).toBe(1);
 const snap = rt.snapshot()[0]!;
 expect(snap.run.facts.started?.v).toBe("yes");
 expect(snap.run.injected).toBe("work");
});

test("concurrent observeExternalFlows calls serialize so slower earlier calls never overwrite newer state", async () => {
 const flowText = `---
flow: 1
start: result text~(?!)
---
## facts
phase: one | two

## s0
when: phase=?
act: command~^init$
ok: => phase=one
Step 0.

## s1
when: phase=one
act: command~^a$
ok: => phase=two
Step 1.

## s2
when: phase=two
terminal: done
Step 2.
`;
 const parsed = inspectFlow(flowText, "serial.md", "user", true);
 if ("message" in parsed) throw new Error(parsed.message);
 const flow = parsed.flow as Flow;
 const pCtx: HostProviderContext = { cwd: "/repo", sessionId: "s1", controlSessionId: "s1", isSub: false, paused: false, isCurrent: () => true };

 let callIdx = 0;
 const rt = createFlowRuntime({
  log() {},
  persist() {},
  notify() {},
  paused: () => false,
  toolCalls: () => 0,
  config: () => ({ flowStuckAfter: 2, maxStopBlocks: 10 } as Config),
  providers: [{
   id: "p",
   observeExternalFlow: async (_flow, prior) => {
    const idx = ++callIdx;
    if (idx === 1) {
     await new Promise((r) => setTimeout(r, 40));
     return { active: true, facts: { phase: "one" }, ext: { gen: 1 } };
    }
    await new Promise((r) => setTimeout(r, 5));
    expect(prior?.ext).toEqual({ p: { gen: 1 } });
    return { active: true, facts: { phase: "two" }, ext: { gen: 2 } };
   },
  }],
  providerContext: () => pCtx,
 });
 rt.sync([flow]);
 await Promise.all([
  rt.observeExternalFlows(pCtx, () => true),
  rt.observeExternalFlows(pCtx, () => true),
 ]);

 const snap = rt.snapshot()[0]!;
 expect(snap.run.ext).toEqual({ p: { gen: 2 } });
 expect(snap.run.facts.phase?.v).toBe("two");
});

test("#claimKey, collectClaim, and provider helpers fail safely on Symbol, malformed, or throwing-getter claims and hooks", async () => {
 const flowText = `---
flow: 1
start: tool command~^work$
key: task
---
## facts
done: yes

## work
when: done=?
act: command~^work$
ok: => done=yes
Do work.

## finished
when: done=yes
terminal: done
Done.
`;
 const parsed = inspectFlow(flowText, "keyed.md", "user", true);
 if ("message" in parsed) throw new Error(parsed.message);
 const flow = parsed.flow as Flow;
 const pCtx: HostProviderContext = { cwd: "/repo", sessionId: "s1", controlSessionId: "s1", isSub: false, paused: false, isCurrent: () => true };
 const logs: unknown[] = [];

 const badClaims: unknown[] = [
  { thread: 123 },
  { thread: "" },
  { thread: "thr_ok", task: Symbol("sym") },
  { get thread() { throw new Error("thread getter boom"); } },
 ];

 for (const bad of badClaims) {
  const rt = createFlowRuntime({
   log: (e) => logs.push(e),
   persist() {},
   notify() {},
   paused: () => false,
   toolCalls: () => 0,
   config: () => ({ flowStuckAfter: 2, maxStopBlocks: 10 } as Config),
   claim: () => bad as never,
   providers: [
    { id: "bad-prov", get getClaim() { throw new Error("getClaim getter boom"); } } as HostProvider,
    { id: "bad-val", getClaim: () => bad as never },
   ],
   providerContext: () => pCtx,
  });
  rt.sync([flow]);
  rt.guardTool({ tool: "bash", command: "work" }, "c1");
  expect(() => rt.result("c1", "ok", false)).not.toThrow();
 }

 const rtThrowDeps = createFlowRuntime({
  log: (e) => logs.push(e),
  persist() {},
  notify() {},
  paused: () => false,
  toolCalls: () => 0,
  config: () => ({ flowStuckAfter: 2, maxStopBlocks: 10 } as Config),
  claim: () => { throw new Error("deps.claim boom"); },
 });
 rtThrowDeps.sync([flow]);
 rtThrowDeps.guardTool({ tool: "bash", command: "work" }, "c2");
 expect(() => rtThrowDeps.result("c2", "ok", false)).not.toThrow();

 // collectClaim skips throwing/malformed providers and sanitizes valid claims to plain objects
 const collected = collectClaim([
  { id: "g1", get getClaim() { throw new Error("boom"); } } as HostProvider,
  { id: "g2", getClaim: () => ({ thread: 123 } as never) },
  { id: "g3", getClaim: () => ({ thread: "thr_1", task: Symbol("bad") } as never) },
  { id: "g4", getClaim: () => ({ thread: "thr_good", task: "tsk_good", extra: "drop" } as never) },
 ], pCtx);
 expect(collected).toEqual({ thread: "thr_good", task: "tsk_good" });

 // safeExemptTool, notifyOnSignal, restoreProviders, resetProviders never throw on throwing hook getters
 const dummyRule = { path: "r.md", hash: "h", scope: "user", on: "tool", do: "block", body: "x", state: "active", match: { kind: "regex", regex: /x/, source: "x" } } as unknown as Parameters<typeof safeExemptTool>[1];
 const dummySig = { event: "tool", fields: { tool: "bash" } } as Parameters<typeof safeExemptTool>[2];
 const badHookProviders: HostProvider[] = [{
  id: "throw-getters",
  get exemptTool() { throw new Error("exempt getter boom"); },
  get onSignal() { throw new Error("signal getter boom"); },
  get onRestore() { throw new Error("restore getter boom"); },
  get onReset() { throw new Error("reset getter boom"); },
 } as HostProvider];
 expect(safeExemptTool(badHookProviders, dummyRule, dummySig, pCtx)).toBe(false);
 expect(() => notifyOnSignal(badHookProviders, dummySig, {}, pCtx)).not.toThrow();
 expect(() => restoreProviders(badHookProviders, [], pCtx)).not.toThrow();
 expect(() => resetProviders(badHookProviders, pCtx)).not.toThrow();
 expect(await runBounded(() => "ok", Number.NaN, "fallback")).toBe("ok");
 expect(await runBounded(() => "ok", Number.POSITIVE_INFINITY, "fallback")).toBe("ok");
});

test("notifyOnSignal bounds slow async providers, continues to next provider, and guards late writes", async () => {
 const persisted: Array<{ type: string; data: unknown }> = [];
 const warnings: string[] = [];
 const release = Promise.withResolvers<void>();
 let lateIsCurrent: boolean | undefined;
 let secondCalled = false;
 const pCtx: HostProviderContext = {
  cwd: "/repo",
  sessionId: "s1",
  controlSessionId: "c1",
  isSub: false,
  paused: false,
  isCurrent: () => true,
  persist: (type, data) => { persisted.push({ type, data }); },
  warn: (msg) => { warnings.push(msg); },
 };
 const sig = { event: "result" as const, fields: { tool: "bash", text: "ok" } };
 const providers: HostProvider[] = [
  {
   id: "hanging-signal",
   async onSignal(_s, _raw, ctx) {
    await release.promise;
    lateIsCurrent = ctx.isCurrent();
    ctx.persist?.("late.write", { bad: true });
    ctx.warn?.("late warning");
   },
  },
  {
   id: "second-signal",
   onSignal(_s, _raw, ctx) {
    secondCalled = true;
    ctx.persist?.("second.write", { ok: true });
   },
  },
 ];

 const start = Date.now();
 await notifyOnSignal(providers, sig, {}, pCtx, 40);
 expect(Date.now() - start).toBeLessThan(1_000);
 expect(secondCalled).toBe(true);
 expect(persisted).toEqual([{ type: "second.write", data: { ok: true } }]);

 // Late settlement after timeout must see expired context and drop writes
 release.resolve();
 await new Promise((r) => setTimeout(r, 15));
 expect(lateIsCurrent).toBe(false);
 expect(persisted).toEqual([{ type: "second.write", data: { ok: true } }]);
 expect(warnings).toEqual([]);
});

test("keyed flow admissions bind to admitting flow revision hash and preserve outside across export/import", () => {
 const parsedA = inspectFlow(
  [
   "---",
   "flow: 1",
   "key: thread",
   'start: tool command~^claim',
   "---",
   "## facts",
   "done: yes",
   "## s1",
   "when: done=?",
   "act: outside~^1$",
   "ok: text~ok => done=yes",
   "Step A.",
   "## fin",
   "when: done=yes",
   "terminal: done",
   "Done A.",
  ].join("\n") + "\n",
  "/repo/keyed.md",
  "user",
  true,
 );
 const parsedB = inspectFlow(
  [
   "---",
   "flow: 1",
   "key: thread",
   'start: tool command~^claim',
   "---",
   "## facts",
   "done: yes",
   "## s1",
   "when: done=?",
   "act: outside~^1$",
   "ok: text~ok => done=yes",
   "Step B (new revision).",
   "## fin",
   "when: done=yes",
   "terminal: done",
   "Done B.",
  ].join("\n") + "\n",
  "/repo/keyed.md",
  "user",
  true,
 );
 expect("message" in parsedA || "message" in parsedB).toBe(false);
 if ("message" in parsedA || "message" in parsedB) return;
 const flowA = parsedA.flow;
 const flowB = parsedB.flow;

 const makeRt = () =>
  createFlowRuntime({
   log: () => {},
   persist: () => {},
   notify: () => {},
   config: () => ({ flowStuckAfter: 2, maxStopBlocks: 10 } as Config),
   toolCalls: () => 0,
   paused: () => false,
   claim: () => ({ thread: "thr_1" }),
  });

 // 1. Export + import with UNCHANGED revision A preserves `outside` and starts + advances the run even with no prior run
 const rt1 = makeRt();
 rt1.sync([flowA]);
 expect(rt1.guardTool({ tool: "bash", command: "claim now", outside: "1" }, "k1")).toBeUndefined();
 const exported = rt1.exportBinding("k1");
 expect(exported?.["user/keyed"]?.fields.outside).toBe("1");
 expect(exported?.["user/keyed"]?.flowHash).toBe(flowA.hash);

 const rtSame = makeRt();
 rtSame.sync([flowA]);
 rtSame.importBinding("k1", exported);
 rtSame.result("k1", "ok", false);
 expect(rtSame.snapshot()).toHaveLength(1);
 expect(rtSame.snapshot()[0]!.run.facts.done?.v).toBe("yes");

 // 2. Export + import with CHANGED revision B must NOT start or advance revision B
 const rtChanged = makeRt();
 rtChanged.sync([flowB]);
 rtChanged.importBinding("k1", exported);
 rtChanged.result("k1", "ok", false);
 expect(rtChanged.snapshot()).toEqual([]);

 // 3. In-process flow change from A -> B before result arrives must also reject stale keyed admission
 const rtLive = makeRt();
 rtLive.sync([flowA]);
 expect(rtLive.guardTool({ tool: "bash", command: "claim now", outside: "1" }, "k2")).toBeUndefined();
 rtLive.sync([flowB]);
 rtLive.result("k2", "ok", false);
 expect(rtLive.snapshot()).toEqual([]);
});
