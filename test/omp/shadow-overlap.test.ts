// SI-3 RED (TypeScript): a shadow flow whose current `from:` call would collide with an in-flight
// producer emits the existing `divergence` vocabulary (reason "fact-producing call in flight")
// but never blocks/serializes/delivers. Active behavior is unchanged; no stuck/brake/conflict is invented.
// Run by Main only: `bun test test/omp/shadow-overlap.test.ts` (SUT root: REFLEX_SUT_ROOT, default this repo).
// Evidence-level overlap vectors live in the shared corpus (the shadow-overlap-* rows of conformance/flows.jsonl); this file holds runtime-only behavior (persistence, restart, stops).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const SUT = process.env.REFLEX_SUT_ROOT ?? join(import.meta.dir, "..", "..");
const load = (rel: string) => import(pathToFileURL(join(SUT, rel)).href);
const { createFlowRuntime, FLOW_TYPE, FLOW_STOP_TYPE } = await load("src/runtime/flow-runtime.ts");
const { loadReflexes, projectKey } = await load("src/core/index.ts");
const { DEFAULT_CONFIG } = await load("src/types.ts");

const REASON = "fact-producing call in flight";
const FLOW_SRC = readFileSync(join(SUT, "conformance", "flows", "shared-reads.md"), "utf8");
const HEAD = "start: prompt text~\\bshared-batch\\b\n";
const withState = (state: "shadow" | "active") => {
  if (!FLOW_SRC.includes(HEAD)) throw new Error("shared-reads.md header changed");
  return state === "shadow" ? FLOW_SRC.replace(HEAD, `${HEAD}state: shadow\n`) : FLOW_SRC;
};

let home = "";
let root = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "si3-home-"));
  root = mkdtempSync(join(tmpdir(), "si3-root-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

type Row = { flow: string; hash: string; event: string; step?: string; reason?: string; call?: string; delivered?: boolean };
type Persisted = { type: string; data: unknown };
function boot(state: "shadow" | "active", opts: { paused?: boolean; config?: Record<string, number> } = {}) {
  const file = join(home, "packs", "p", "shared-reads.md");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, withState(state));
  const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => false });
  expect(loaded.errors).toEqual([]);
  const logs: Row[] = [];
  const persisted: Persisted[] = [];
  const paused = { v: opts.paused === true };
  const config = { ...DEFAULT_CONFIG, ...opts.config };
  let calls = 0;
  const rt = createFlowRuntime({
    log: (r: Row) => { logs.push(r); },
    persist: (type: string, data: unknown) => { persisted.push({ type, data: structuredClone(data) }); },
    notify: () => { },
    config: () => config,
    toolCalls: () => calls,
    paused: () => paused.v,
  });
  rt.sync(loaded.flows);
  const tool = (call: string | null, command: string) => {
    calls++;
    const fields = { tool: "bash", command };
    rt.start("tool", fields);
    return rt.guardTool(fields, call ?? undefined) as string | undefined;
  };
  const prompt = () => { rt.start("prompt", { text: "shared-batch go" }); rt.stepText(); };
  return { rt, logs, persisted, tool, prompt, flow: loaded.flows[0], paused };
}
const overlaps = (logs: Row[]) => logs.filter((r) => r.reason === REASON && r.event === "divergence");

describe("SI-3 shadow overlap behavior", () => {
  test("the observation is evidence only: no block text, no delivered flag, no new persisted snapshot", () => {
    const h = boot("shadow");
    h.prompt();
    h.tool("c1", "tool start");
    const before = h.persisted.length;
    expect(h.tool("c2", "tool start")).toBeUndefined();
    expect(overlaps(h.logs)).toHaveLength(1); // fails at baseline: nothing is observed
    expect(h.persisted).toHaveLength(before);
    expect(h.logs.every((r) => r.delivered !== true)).toBe(true);
    expect(overlaps(h.logs)[0]).toMatchObject({ flow: `${h.flow.scope}/${h.flow.id}`, hash: h.flow.hash, step: "open", call: "c2" });
  });

  test("the overlapped call still binds: its result's facts are taken in order, like any shadow call", () => {
    const h = boot("shadow");
    h.prompt();
    h.tool("c1", "tool start");
    h.tool("c2", "tool start");
    expect(overlaps(h.logs)).toHaveLength(1);
    h.rt.result("c2", "FACT stage=work\nFACT @seq=1", false);
    expect(h.logs.filter((r) => r.event === "facts").map((r) => r.call)).toEqual(["c2"]);
  });

  test("repeated stops past both thresholds stay non-terminal divergences and the overlap is still observed afterwards", () => {
    const h = boot("shadow", { config: { flowStuckAfter: 1, maxStopBlocks: 1 } });
    h.prompt();
    for (let i = 0; i < 4; i++) expect(h.rt.stop()).toBeUndefined();
    expect(h.logs.filter((r) => r.event === "divergence" && r.reason === "stop at a non-terminal step")).toHaveLength(4);
    expect(h.logs.filter((r) => ["block", "stuck", "brake", "conflict"].includes(r.event))).toEqual([]);
    expect(h.persisted.some((p) => p.type === FLOW_STOP_TYPE)).toBe(false);
    expect(h.rt.summary()).toEqual([`flow ${h.flow.scope}/${h.flow.id} (shadow) at open`]); // not deactivated by the stops
    h.tool("c1", "tool start");
    h.tool("c2", "tool start");
    expect(overlaps(h.logs)).toHaveLength(1); // fails at baseline
  });

  test("a paused active flow keeps its out-of-turn divergence and gets no in-flight observation", () => {
    const h = boot("active", { paused: true });
    h.prompt();
    h.tool("c1", "tool start");
    h.tool("c2", "tool start");
    expect(h.tool("c3", "tool write x")).toBeUndefined();
    const div = h.logs.filter((r) => r.event === "divergence");
    expect(div.map((r) => r.reason)).toEqual(['act of step "wrap" out of turn']);
    expect(overlaps(h.logs)).toEqual([]);
  });

  test("a shadow flow's overlap is not a conflict or block even beside another flow's refusal-free allow", () => {
    const h = boot("shadow");
    h.prompt();
    h.tool("c1", "tool start");
    h.tool("c2", "tool start");
    expect(overlaps(h.logs)).toHaveLength(1);
    expect(h.logs.some((r) => r.event === "conflict" || r.event === "block")).toBe(false);
  });

  test("restart: bindings are not persisted, so overlap is rebuilt only from calls seen after restore, under the same shadow hash", () => {
    const h = boot("shadow");
    h.prompt();
    h.tool("c1", "tool start");
    h.tool("c2", "tool start");
    expect(overlaps(h.logs)).toHaveLength(1);
    const entries = h.persisted.filter((p) => p.type === FLOW_TYPE).map((p) => ({ type: "custom", customType: p.type, data: p.data }));
    h.rt.restore(entries);
    expect(h.rt.summary()).toEqual([`flow ${h.flow.scope}/${h.flow.id} (shadow) at open`]); // still shadow after restart
    h.tool("c5", "tool start"); // c1/c2 are gone: nothing is pending
    expect(overlaps(h.logs)).toHaveLength(1);
    h.tool("c6", "tool start");
    const found = overlaps(h.logs);
    expect(found.map((r) => r.call)).toEqual(["c2", "c6"]);
    expect(found.every((r) => r.hash === h.flow.hash)).toBe(true);
  });
});
