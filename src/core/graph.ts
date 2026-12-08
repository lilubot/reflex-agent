// Pure Mermaid & structured graph generator for Reflex flows (imported ONLY by src/cli/graph.ts and src/cli/compile.ts).
// Never re-export from src/core/index.ts so host/runtime bundles remain minimal.
import type {
 Flow,
 FlowGuard,
 FlowMatcher,
 FlowStep,
 FlowTerminal,
 ReflexScope,
 ReflexState,
} from "../types.ts";
import { checkFlow, checkFlowInventory, currentStep, instantiateFlow, type FlowCheck } from "./flow.ts";

export type FlowGraphFormat = "stateDiagram-v2" | "flowchart";

export interface FlowGraphNode {
 id: string;
 flowKey: string;
 step: string;
 kind: "act" | "read" | "run" | "terminal";
 terminal?: FlowTerminal;
 run?: string;
 runArgs?: Record<string, string>;
 when: string;
 act?: string;
 unless?: string;
 reachable: boolean;
 reachableStates: number;
 isDeadEnd: boolean;
}

export interface FlowGraphEdge {
 from: string;
 to: string;
 label: string;
 kind: "start" | "ok" | "fail" | "sets" | "read" | "run" | "return" | "free" | "deadlock";
 flowKey: string;
}

export interface FlowGraphSubflow {
 flowKey: string;
 baseKey: string;
 parentStep: string;
 subgraphId: string;
 nodes: FlowGraphNode[];
 edges: FlowGraphEdge[];
}

export interface FlowGraph {
 flowKey: string;
 id: string;
 scope: ReflexScope;
 state: ReflexState;
 nodes: FlowGraphNode[];
 edges: FlowGraphEdge[];
 deadEnds: string[];
 cycles: string[][];
 subflows: FlowGraphSubflow[];
}

export interface FlowGraphOptions {
 inventory?: readonly Flow[];
 format?: FlowGraphFormat;
 maxStates?: number;
}

export interface FlowGraphResult {
 format: FlowGraphFormat;
 check: FlowCheck;
 graph: FlowGraph;
 mermaid: string;
}

const UNKNOWN = "?";
const DEFAULT_MAX_STATES = 2048;

function formatGuard(guard: readonly FlowGuard[]): string {
 if (guard.length === 0) return "always";
 return guard.map((g) => `${g.fact}${g.negate ? "!=" : "="}${g.values.join("|")}`).join(", ");
}

function formatMatcher(m: FlowMatcher | undefined): string | undefined {
 if (!m) return undefined;
 if (m.kind === "cmd") return `cmd "${m.pattern}"`;
 if (m.kind === "glob") return `path_glob:${m.pattern}`;
 if (m.kind === "args") return `args.${m.path.join(".")}~${m.source}`;
 if (m.kind === "lines") return `${m.mode}>=${m.min}:${m.field}~${m.source}`;
 if (m.kind === "regex") return m.field ? `${m.field}~${m.source}` : m.source;
 if (m.kind === "and") return m.matchers.map((x) => formatMatcher(x)).filter(Boolean).join(", ");
 if (m.kind === "or") return m.matchers.map((x) => formatMatcher(x)).filter(Boolean).join(" | ");
 return undefined;
}

function formatStart(start: Flow["start"]): string {
 if (start.event === "parent") return "parent";
 return start.event;
}

function sanitizeId(raw: string): string {
 const cleaned = raw.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
 if (!cleaned) return "node";
 return /^[A-Za-z_]/.test(cleaned) ? cleaned : `n_${cleaned}`;
}

function cleanLabel(raw: string): string {
 return raw.replace(/[\r\n]+/g, " ").replace(/"/g, "'").replace(/:/g, " -").trim();
}

function stepKind(step: FlowStep): FlowGraphNode["kind"] {
 if (step.terminal) return "terminal";
 if (step.run) return "run";
 if (step.read) return "read";
 return "act";
}

function collectCycles(rootKey: string, inventory: ReadonlyMap<string, Flow>): string[][] {
 const cycles: string[][] = [];
 const seenCycleKeys = new Set<string>();
 const dfs = (key: string, stack: string[]) => {
  const f = inventory.get(key);
  if (!f) return;
  for (const s of f.steps) {
   if (!s.run) continue;
   const idx = stack.indexOf(s.run);
   if (idx >= 0) {
    const cyc = [...stack.slice(idx), s.run];
    const sig = cyc.join("->");
    if (!seenCycleKeys.has(sig)) {
     seenCycleKeys.add(sig);
     cycles.push(cyc);
    }
   } else if (stack.length < 16) {
    dfs(s.run, [...stack, s.run]);
   }
  }
 };
 dfs(rootKey, [rootKey]);
 return cycles;
}

interface SingleFlowBuild {
 nodes: FlowGraphNode[];
 edges: FlowGraphEdge[];
 deadEnds: string[];
 reachableTerminals: FlowTerminal[];
}

function buildSingleFlowGraph(
 flow: Flow,
 prefixId: string,
 perStepCounts: Record<string, number>,
 perStepKeyPrefix: string,
 maxStates: number,
 childOutcomesByStep?: ReadonlyMap<string, readonly FlowTerminal[]>,
): SingleFlowBuild {
 const flowKey = `${flow.scope}/${flow.id}`;
 const nodeId = (stepName: string) => (prefixId ? `${prefixId}__${sanitizeId(stepName)}` : sanitizeId(stepName));

 const factNames = flow.facts.map((f) => f.name);
 const factIndex = new Map(factNames.map((n, i) => [n, i]));
 const readOf = (vals: readonly string[]) => (name: string): string => {
  const idx = factIndex.get(name);
  return idx === undefined ? UNKNOWN : (vals[idx] ?? UNKNOWN);
 };

 const edgeMap = new Map<string, FlowGraphEdge>();
 const addEdge = (edge: FlowGraphEdge) => {
  const k = `${edge.from}\u0000${edge.to}\u0000${edge.kind}\u0000${edge.label}`;
  if (!edgeMap.has(k)) edgeMap.set(k, edge);
 };

 const localStepCounts = new Map<string, number>();
 for (const s of flow.steps) localStepCounts.set(s.name, 0);

 const reachableTerminals = new Set<FlowTerminal>();
 const deadEndNodes = new Set<string>();

 if (flow.params?.length) {
  const firstStep = flow.steps.find((s) => !s.terminal) ?? flow.steps[0];
  addEdge({
   from: "__start__",
   to: firstStep ? nodeId(firstStep.name) : "__deadlock__",
   label: formatStart(flow.start),
   kind: firstStep ? "start" : "deadlock",
   flowKey,
  });
  for (let i = 0; i < flow.steps.length; i++) {
   const s = flow.steps[i]!;
   if (s.terminal) {
    reachableTerminals.add(s.terminal);
    addEdge({
     from: nodeId(s.name),
     to: "__end__",
     label: s.terminal,
     kind: s.terminal === "done" ? "ok" : "return",
     flowKey,
    });
   }
  }
  const nodes: FlowGraphNode[] = flow.steps.map((s) => ({
   id: nodeId(s.name),
   flowKey,
   step: s.name,
   kind: stepKind(s),
   ...(s.terminal ? { terminal: s.terminal } : {}),
   ...(s.run ? { run: s.run } : {}),
   ...(s.runArgs ? { runArgs: s.runArgs } : {}),
   when: formatGuard(s.when),
   ...(formatMatcher(s.act) ? { act: formatMatcher(s.act) } : {}),
   ...(formatMatcher(s.unless) ? { unless: formatMatcher(s.unless) } : {}),
   reachable: false,
   reachableStates: 0,
   isDeadEnd: false,
  }));
  return {
   nodes,
   edges: [...edgeMap.values()],
   deadEnds: [],
   reachableTerminals: [...reachableTerminals],
  };
 }

 const states: string[][] = [];
 const stateIds = new Map<string, number>();
 const enqueue = (vals: string[]): number => {
  const k = vals.join("\u0001");
  const existing = stateIds.get(k);
  if (existing !== undefined) return existing;
  if (states.length >= maxStates) return -1;
  const id = states.length;
  stateIds.set(k, id);
  states.push(vals);
  return id;
 };

 const s0 = factNames.map(() => UNKNOWN);
 enqueue(s0);
 const startStep = currentStep(flow, readOf(s0));
 addEdge({
  from: "__start__",
  to: startStep ? nodeId(startStep.name) : "__deadlock__",
  label: formatStart(flow.start),
  kind: startStep ? "start" : "deadlock",
  flowKey,
 });
 if (!startStep) deadEndNodes.add("__deadlock__");

 const reads = flow.steps.filter((s) => s.read);
 const stateReachedTerminal = new Set<number>();
 const stateStep = new Map<number, FlowStep | undefined>();
 const stepActNext = new Map<number, number[]>();

 for (let id = 0; id < states.length; id++) {
  const vals = states[id]!;
  const step = currentStep(flow, readOf(vals));
  stateStep.set(id, step);
  stepActNext.set(id, []);
  if (!step) {
   deadEndNodes.add("__deadlock__");
   continue;
  }
  localStepCounts.set(step.name, (localStepCounts.get(step.name) ?? 0) + 1);

  if (step.terminal) {
   reachableTerminals.add(step.terminal);
   stateReachedTerminal.add(id);
   addEdge({
    from: nodeId(step.name),
    to: "__end__",
    label: step.terminal,
    kind: "ok",
    flowKey,
   });
   if (step.terminal !== "done") {
    for (const freeFact of flow.free) {
     const slot = factIndex.get(freeFact);
     if (slot === undefined) continue;
     for (const val of flow.facts[slot]!.values) {
      const next = [...vals];
      next[slot] = val;
      enqueue(next);
      const ns = currentStep(flow, readOf(next));
      if (!ns || ns.name !== step.name) {
       addEdge({
        from: nodeId(step.name),
        to: ns ? nodeId(ns.name) : "__deadlock__",
        label: `${freeFact}=${val}`,
        kind: ns ? "free" : "deadlock",
        flowKey,
       });
       if (!ns) deadEndNodes.add(nodeId(step.name));
      }
     }
    }
   }
   continue;
  }

  const fromId = nodeId(step.name);
  const recordTransition = (nextVals: string[], label: string, kind: FlowGraphEdge["kind"], isAct: boolean) => {
   const nextId = enqueue(nextVals);
   if (isAct && nextId >= 0) stepActNext.get(id)!.push(nextId);
   const ns = currentStep(flow, readOf(nextVals));
   addEdge({
    from: fromId,
    to: ns ? nodeId(ns.name) : "__deadlock__",
    label,
    kind: ns ? kind : "deadlock",
    flowKey,
   });
   if (!ns) deadEndNodes.add(fromId);
  };

  if (step.run) {
   const outcomes = childOutcomesByStep?.get(step.name);
   const possibleOutcomes: readonly FlowTerminal[] = outcomes && outcomes.length > 0 ? outcomes : ["done"];
   const retFact = flow.returns?.find((r) => r.child === step.run)?.fact;
   const slot = retFact ? factIndex.get(retFact) : undefined;
   for (const outcome of possibleOutcomes) {
    const next = [...vals];
    if (slot !== undefined) next[slot] = outcome;
    recordTransition(next, outcome, "return", true);
   }
  } else if (step.sets.length > 0) {
   const slots = step.sets.map((n) => factIndex.get(n)!).filter((idx) => idx !== undefined);
   if (slots.length > 0) {
    const combo = slots.map(() => 0);
    let emitted = 0;
    for (;;) {
     if (emitted++ >= 64) break;
     const next = [...vals];
     const assignLabels: string[] = [];
     slots.forEach((slot, k) => {
      const val = flow.facts[slot]!.values[combo[k]!]!;
      next[slot] = val;
      assignLabels.push(`${flow.facts[slot]!.name}=${val}`);
     });
     recordTransition(next, assignLabels.join(", "), "sets", true);
     let k = 0;
     while (k < combo.length && ++combo[k]! >= flow.facts[slots[k]!]!.values.length) combo[k++] = 0;
     if (k === combo.length) break;
    }
   }
  } else {
   for (const ok of step.ok) {
    const next = [...vals];
    const labels: string[] = [];
    for (const a of ok.assign) {
     const slot = factIndex.get(a.fact);
     if (slot !== undefined) next[slot] = a.value;
     labels.push(`${a.fact}=${a.value}`);
    }
    recordTransition(next, labels.length > 0 ? labels.join(", ") : "ok", "ok", true);
   }
   for (const fail of step.fail) {
    const next = [...vals];
    const labels: string[] = [];
    for (const a of fail.assign) {
     const slot = factIndex.get(a.fact);
     if (slot !== undefined) next[slot] = a.value;
     labels.push(`${a.fact}=${a.value}`);
    }
    recordTransition(next, labels.length > 0 ? `fail: ${labels.join(", ")}` : "fail", "fail", true);
   }
  }

  for (const r of reads) {
   const slots = r.sets.map((n) => factIndex.get(n)!).filter((idx) => idx !== undefined);
   if (slots.length === 0) continue;
   const combo = slots.map(() => 0);
   let emitted = 0;
   for (;;) {
    if (emitted++ >= 32) break;
    const next = [...vals];
    const labels: string[] = [];
    slots.forEach((slot, k) => {
     const val = flow.facts[slot]!.values[combo[k]!]!;
     next[slot] = val;
     labels.push(`${flow.facts[slot]!.name}=${val}`);
    });
    enqueue(next);
    const ns = currentStep(flow, readOf(next));
    if (!ns || ns.name !== step.name) {
     addEdge({
      from: fromId,
      to: ns ? nodeId(ns.name) : "__deadlock__",
      label: `read: ${labels.join(", ")}`,
      kind: ns ? "read" : "deadlock",
      flowKey,
     });
     if (!ns) deadEndNodes.add(fromId);
    }
    let k = 0;
    while (k < combo.length && ++combo[k]! >= flow.facts[slots[k]!]!.values.length) combo[k++] = 0;
    if (k === combo.length) break;
   }
  }

  for (const freeFact of flow.free) {
   const slot = factIndex.get(freeFact);
   if (slot === undefined) continue;
   for (const val of flow.facts[slot]!.values) {
    const next = [...vals];
    next[slot] = val;
    enqueue(next);
    const ns = currentStep(flow, readOf(next));
    if (!ns || ns.name !== step.name) {
     addEdge({
      from: fromId,
      to: ns ? nodeId(ns.name) : "__deadlock__",
      label: `${freeFact}=${val}`,
      kind: ns ? "free" : "deadlock",
      flowKey,
     });
     if (!ns) deadEndNodes.add(fromId);
    }
   }
  }
 }

 // Mark states/steps that cannot reach a terminal over act edges (E4 dead ends)
 const canReachTerminal = new Set<number>(stateReachedTerminal);
 const rev = Array.from({ length: states.length }, () => [] as number[]);
 for (const [fromId, tos] of stepActNext) {
  for (const toId of tos) rev[toId]?.push(fromId);
 }
 const q = [...stateReachedTerminal];
 for (let i = 0; i < q.length; i++) {
  for (const prev of rev[q[i]!] ?? []) {
   if (!canReachTerminal.has(prev)) {
    canReachTerminal.add(prev);
    q.push(prev);
   }
  }
 }
 for (let id = 0; id < states.length; id++) {
  const st = stateStep.get(id);
  if (st && !canReachTerminal.has(id)) {
   deadEndNodes.add(nodeId(st.name));
  }
 }

 const nodes: FlowGraphNode[] = flow.steps.map((s) => {
  const countFromCheck = perStepCounts[`${perStepKeyPrefix}${s.name}`] ?? perStepCounts[s.name];
  const count = countFromCheck ?? (localStepCounts.get(s.name) ?? 0);
  const id = nodeId(s.name);
  return {
   id,
   flowKey,
   step: s.name,
   kind: stepKind(s),
   ...(s.terminal ? { terminal: s.terminal } : {}),
   ...(s.run ? { run: s.run } : {}),
   ...(s.runArgs ? { runArgs: s.runArgs } : {}),
   when: formatGuard(s.when),
   ...(formatMatcher(s.act) ? { act: formatMatcher(s.act) } : {}),
   ...(formatMatcher(s.unless) ? { unless: formatMatcher(s.unless) } : {}),
   reachable: count > 0,
   reachableStates: count,
   isDeadEnd: deadEndNodes.has(id),
  };
 });

 return {
  nodes,
  edges: [...edgeMap.values()],
  deadEnds: [...deadEndNodes],
  reachableTerminals: [...reachableTerminals],
 };
}

function renderStateDiagram(graph: FlowGraph): string {
 const lines: string[] = ["stateDiagram-v2"];
 const subflowByStep = new Map(graph.subflows.map((sf) => [sf.parentStep, sf]));

 for (const node of graph.nodes) {
  const sub = subflowByStep.get(node.step);
  if (sub) {
   lines.push(`  state ${node.id} {`);
   for (const sn of sub.nodes) {
    const tag = sn.terminal ? `${sn.step} (${sn.terminal})` : sn.step;
    lines.push(`    ${sn.id} : ${cleanLabel(tag)}`);
   }
   for (const se of sub.edges) {
    const from = se.from === "__start__" ? "[*]" : se.from;
    const to = se.to === "__end__" ? "[*]" : se.to === "__deadlock__" ? "DEADLOCK" : se.to;
    const lbl = cleanLabel(se.label);
    lines.push(lbl ? `    ${from} --> ${to} : ${lbl}` : `    ${from} --> ${to}`);
   }
   lines.push("  }");
  } else if (node.terminal) {
   lines.push(`  ${node.id} : ${cleanLabel(`${node.step} (${node.terminal})`)}`);
  } else {
   lines.push(`  ${node.id} : ${cleanLabel(node.step)}`);
  }
 }

 const hasDeadlock = graph.edges.some((e) => e.to === "__deadlock__");
 if (hasDeadlock) {
  lines.push("  DEADLOCK : DEADLOCK (unreachable/stuck)");
 }

 for (const e of graph.edges) {
  const from = e.from === "__start__" ? "[*]" : e.from;
  const to = e.to === "__end__" ? "[*]" : e.to === "__deadlock__" ? "DEADLOCK" : e.to;
  const lbl = cleanLabel(e.label);
  lines.push(lbl ? `  ${from} --> ${to} : ${lbl}` : `  ${from} --> ${to}`);
 }

 return lines.join("\n") + "\n";
}

function renderFlowchart(graph: FlowGraph): string {
 const lines: string[] = ["flowchart TD"];
 const subflowByStep = new Map(graph.subflows.map((sf) => [sf.parentStep, sf]));
 const mapEndpoint = (ep: string): string => {
  if (ep === "__start__") return "__start__";
  if (ep === "__end__") return "__end__";
  if (ep === "__deadlock__") return "__deadlock__";
  const sub = subflowByStep.get(ep);
  return sub ? sub.subgraphId : ep;
 };

 lines.push('  __start__(["start"])');
 for (const node of graph.nodes) {
  const sub = subflowByStep.get(node.step);
  if (sub) {
   lines.push(`  subgraph ${sub.subgraphId} ["${cleanLabel(`${node.step} (run: ${sub.flowKey})`)}"]`);
   lines.push("    direction TB");
   for (const sn of sub.nodes) {
    if (sn.terminal) lines.push(`    ${sn.id}(["${cleanLabel(`${sn.step} (${sn.terminal})`)}"])`);
    else lines.push(`    ${sn.id}["${cleanLabel(sn.step)}"]`);
   }
   for (const se of sub.edges) {
    if (se.from === "__start__" || se.to === "__end__") continue;
    const to = se.to === "__deadlock__" ? "__deadlock__" : se.to;
    const lbl = cleanLabel(se.label);
    lines.push(lbl ? `    ${se.from} -->|"${lbl}"| ${to}` : `    ${se.from} --> ${to}`);
   }
   lines.push("  end");
  } else if (node.terminal) {
   lines.push(`  ${node.id}(["${cleanLabel(`${node.step} (${node.terminal})`)}"])`);
  } else {
   lines.push(`  ${node.id}["${cleanLabel(node.step)}"]`);
  }
 }

 if (graph.edges.some((e) => e.to === "__end__")) {
  lines.push('  __end__(["done"])');
 }
 if (graph.edges.some((e) => e.to === "__deadlock__") || graph.subflows.some((sf) => sf.edges.some((e) => e.to === "__deadlock__"))) {
  lines.push('  __deadlock__["DEADLOCK"]');
 }

 for (const e of graph.edges) {
  const from = mapEndpoint(e.from);
  const to = mapEndpoint(e.to);
  const lbl = cleanLabel(e.label);
  lines.push(lbl ? `  ${from} -->|"${lbl}"| ${to}` : `  ${from} --> ${to}`);
 }

 return lines.join("\n") + "\n";
}

/** Build a verified Mermaid diagram and structured step graph for a standalone or Director-stacked flow. */
export function buildFlowGraph(flow: Flow, opts: FlowGraphOptions = {}): FlowGraphResult {
 const format: FlowGraphFormat = opts.format ?? "stateDiagram-v2";
 const maxStates = opts.maxStates ?? DEFAULT_MAX_STATES;
 const rootKey = `${flow.scope}/${flow.id}`;

 const inventoryMap = new Map<string, Flow>();
 for (const f of opts.inventory ?? []) {
  inventoryMap.set(`${f.scope}/${f.id}`, f);
 }
 inventoryMap.set(rootKey, flow);

 const isStack = flow.start.event === "parent" || flow.steps.some((s) => Boolean(s.run)) || Boolean(flow.params?.length);
 const check: FlowCheck = isStack
  ? (checkFlowInventory([...inventoryMap.values()], [rootKey]).get(rootKey) ?? checkFlow(flow))
  : checkFlow(flow);

 const cycles = collectCycles(rootKey, inventoryMap);
 const subflows: FlowGraphSubflow[] = [];
 const childOutcomesByStep = new Map<string, readonly FlowTerminal[]>();

 for (const step of flow.steps) {
  if (!step.run) continue;
  const baseChild = inventoryMap.get(step.run);
  if (!baseChild) continue;
  if (cycles.some((c) => c.includes(step.run!))) continue;

  const inst = baseChild.params?.length || step.runArgs ? instantiateFlow(baseChild, step.runArgs) : baseChild;
  if ("message" in inst) continue;

  const instKey = !baseChild.params?.length
   ? step.run
   : `${step.run}(${baseChild.params.map((p) => `${p}=${JSON.stringify(step.runArgs?.[p])}`).join(",")})`;
  const childCheck = checkFlow(inst);
  const subPrefix = `sub_${sanitizeId(step.name)}`;
  const builtChild = buildSingleFlowGraph(inst, subPrefix, check.perStep, `${instKey}#`, maxStates);
  if (builtChild.reachableTerminals.length > 0) {
   childOutcomesByStep.set(step.name, builtChild.reachableTerminals);
  } else {
   const fallbackTerminals = inst.steps
    .filter((st) => st.terminal && (childCheck.perStep[st.name] ?? 0) > 0)
    .map((st) => st.terminal!);
   if (fallbackTerminals.length > 0) childOutcomesByStep.set(step.name, fallbackTerminals);
  }
  subflows.push({
   flowKey: instKey,
   baseKey: step.run,
   parentStep: step.name,
   subgraphId: `sg_${sanitizeId(step.name)}`,
   nodes: builtChild.nodes,
   edges: builtChild.edges,
  });
 }

 const rootPrefix = isStack && !flow.params?.length ? `${rootKey}#` : "";
 const rootBuilt = buildSingleFlowGraph(flow, "", check.perStep, rootPrefix, maxStates, childOutcomesByStep);

 const graph: FlowGraph = {
  flowKey: rootKey,
  id: flow.id,
  scope: flow.scope,
  state: flow.state,
  nodes: rootBuilt.nodes,
  edges: rootBuilt.edges,
  deadEnds: rootBuilt.deadEnds,
  cycles,
  subflows,
 };

 const mermaid = format === "flowchart" ? renderFlowchart(graph) : renderStateDiagram(graph);
 return { format, check, graph, mermaid };
}
