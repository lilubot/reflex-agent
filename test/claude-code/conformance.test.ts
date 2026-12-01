// Replays the adapter-level conformance corpora through the Claude Code runtime: every signal is
// one `runHook` call, i.e. one simulated hook process that rebuilds its state from disk. The
// core-only corpora (parse, facts, args, scrub, signature, offer, outcomes, ...) exercise the very
// modules this runtime imports and are replayed once in test/conformance.test.ts.
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { runHook } from "../../src/claude-code/hook.ts";
import type { HookOutput } from "../../src/claude-code/hook.ts";
import { FLOW_TYPE, FLOW_STUCK_TYPE } from "../../src/runtime/index.ts";
import { checkRow } from "../../src/loop/log.ts";
import { exportEvidence } from "../../src/loop/evidence.ts";
import { validateEvidence } from "../../src/loop/evidence-schema.ts";
import type { EvidenceExportV1, FlowSnapshot, LogRow } from "../../src/types.ts";
import { journalPath, readJournal, type Entry } from "../../src/claude-code/journal.ts";
import { pausedFlag, type HookProjection } from "../../src/claude-code/hook.ts";
import { hosts, readable, assertStep, type ReplayRow } from "../replay-conformance.ts";
import { normalizeUsage } from "../../src/loop/usage.ts";
import type { UsageObservation } from "../../src/loop/usage.ts";
import { runPredictionCases } from "../core/judge-fixture.ts";
import { runPredictionParseCases } from "../core/prediction-parse-fixture.ts";
import { runForecastCases } from "../forecast-conformance.ts";

const REPO = join(import.meta.dir, "..", "..");
const DIR = join(REPO, "conformance");
const rows = <T>(name: string): T[] => readFileSync(join(DIR, name), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as T);

describe("claude-code conformance: evidence export", () => {
 type Row = { id: string; forbidden?: string[] } & (
  { value: unknown; expect: boolean } |
  { logs: LogRow[]; window: { start: number; end: number }; identity: { host: string; key: string }; expect: EvidenceExportV1[] | { reject: true } }
 );
 const cases = rows<Row>("evidence-export.jsonl");
 if (cases.length === 0) throw new Error("conformance/evidence-export.jsonl has no rows");
 test.each(cases)("$id", (r) => {
  if ("value" in r) {
   expect(validateEvidence(r.value)).toBe(r.expect);
   return;
  }
  if (!Array.isArray(r.expect)) {
   expect(() => exportEvidence(r.logs, r.window, r.identity)).toThrow();
   return;
  }
  const actual = exportEvidence(r.logs, r.window, r.identity);
  expect(actual).toEqual(r.expect);
  for (const text of r.forbidden ?? []) expect(JSON.stringify(actual)).not.toContain(text);
 });
});
const temps: string[] = [];
const temp = (tag: string) => {
 const d = mkdtempSync(join(tmpdir(), `reflex-cc-conf-${tag}-`));
 temps.push(d);
 return d;
};
afterAll(() => {
 for (const t of temps) rmSync(t, { recursive: true, force: true });
});
const noGit = () => undefined;
/** canonical (OMP) tool name -> the Claude Code tool that maps onto it */
const CC_TOOL: Record<string, string> = { bash: "Bash", edit: "Edit", read: "Read", write: "Write", grep: "Grep", find: "Glob" };
const logRows = (home: string): LogRow[] => {
 const dir = join(home, "log");
 if (!existsSync(dir)) return [];
 const out: LogRow[] = [];
 for (const name of readdirSync(dir)) {
  for (const line of readFileSync(join(dir, name), "utf8").split("\n")) if (line.trim()) out.push(JSON.parse(line) as LogRow);
 }
 return out;
};
const toolInput = (fields: Record<string, string>) => ({
 ...(fields.command !== undefined ? { command: fields.command } : {}),
 ...(fields.path !== undefined ? { file_path: fields.path } : {}),
 ...(fields.content !== undefined ? { content: fields.content } : {}),
});
const ctx = (o: HookOutput | undefined) => (o?.hookSpecificOutput as Record<string, unknown> | undefined) ?? {};
const attribution = (reason: string | undefined) => (reason === undefined ? null : (/— reflex (\S+)$/.exec(reason)?.[1] ?? reason));

describe("claude-code conformance: usage", () => {
 type Row = { id: string; kind: "row" | "normalize"; row?: LogRow; valid?: boolean; host: "omp" | "claude-code"; message: unknown; expect: UsageObservation };
 test.each(rows<Row>("usage.jsonl").map((r) => [r.id, r] as const))("%s", (_id, r) => {
  if (r.kind === "normalize") expect(normalizeUsage(r.host, r.message)).toEqual(r.expect);
  else if (r.valid) expect(() => checkRow(r.row!)).not.toThrow();
  else expect(() => checkRow(r.row!)).toThrow();
 });
});

describe("claude-code conformance: packs", () => {
 type Row = { label?: string; event: "tool" | "result"; fields: Record<string, string>; fired: string[]; verdict: "block" | "ask" | "none" };
 const home = temp("packs-home");
 const root = temp("packs-root");
 // The export-ignored fleet-release-policy pack is not shipped; its corpus is test/packs/fleet-release-policy.jsonl.
 cpSync(join(REPO, "packs"), join(home, "packs"), { recursive: true, filter: (p) => basename(p) !== "fleet-release-policy" });
 writeFileSync(join(root, "package.json"), "{}");
 writeFileSync(join(root, "pyproject.toml"), "");
 writeFileSync(join(home, "config.json"), JSON.stringify({ injectBudget: 100_000 }));
 const corpus = rows<Row>("packs.jsonl");
 const BIND_IDS = new Set(readdirSync(join(REPO, "packs", "subagent-bind")).filter((f) => f.endsWith(".md")).map((f) => f.replace(/\.md$/, "")));
 test("corpus is not empty", () => expect(corpus.length).toBeGreaterThan(0));
 test.each(corpus.map((r, i) => [i, r] as const))("row %i", async (i, r) => {
  const session = `packs-${i}`; // a fresh session per row: no allowance carries between rows
  const base = { session_id: session, cwd: root, tool_name: CC_TOOL[r.fields.tool!] ?? r.fields.tool, tool_use_id: `c${i}` };
  let out: HookOutput | undefined;
  if (r.event === "tool") out = await runHook("PreToolUse", JSON.stringify({ ...base, hook_event_name: "PreToolUse", tool_input: toolInput(r.fields) }), { home, git: noGit });
  else if (r.fields.error === "1") out = await runHook("PostToolUseFailure", JSON.stringify({ ...base, hook_event_name: "PostToolUseFailure", tool_input: {}, error: r.fields.text }), { home, git: noGit });
  else out = await runHook("PostToolUse", JSON.stringify({ ...base, hook_event_name: "PostToolUse", tool_input: {}, tool_response: { stdout: r.fields.text, stderr: "" } }), { home, git: noGit });
  const decision = ctx(out).permissionDecision;
  const verdict = decision === "deny" ? "block" : decision === "ask" ? "ask" : "none";
  const fired = logRows(home).filter((x): x is Extract<LogRow, { kind: "fired" }> => x.kind === "fired" && x.session === session).map((x) => x.reflex).sort();
  const name = r.label ?? r.fields.command ?? r.fields.path ?? r.fields.text;
  const expected = r.fields.outside === undefined ? r.fired : r.fired.filter((id) => !BIND_IDS.has(id)); // SPEC §14.3: Claude Code never sets `outside`
  expect([name, fired]).toEqual([name, expected]);
  expect([name, verdict]).toEqual([name, r.verdict]);
 });
});

describe("claude-code conformance: session-once", () => {
 type Row = { id: string; rule: string; first: string; copy: string; result: string; expected: string };
 test.each(rows<Row>("session-once.jsonl").map((r) => [r.id, r] as const))("%s", async (_id, r) => {
  const home = temp("once-home");
  const root = temp("once-root");
  const write = (rel: string) => {
   mkdirSync(dirname(join(home, rel)), { recursive: true });
   writeFileSync(join(home, rel), r.rule);
  };
  const result = async () => await runHook("PostToolUse", JSON.stringify({ session_id: "s", cwd: root, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: {}, tool_response: { stdout: r.result, stderr: "" } }), { home, git: noGit });
  write(r.first);
  expect(ctx(await result()).additionalContext).toBe(r.expected);
  write(r.copy); // every hook is a restart: the next process restores the original path's spend from the journal
  expect(ctx(await result()).additionalContext).toBe(r.expected);
  expect(await result()).toBeUndefined();
 });
});

describe("claude-code conformance: flow sessions", () => {
 type FileSpec = { content: string } | { from: string; replace?: [string, string][] };
 type Row = ReplayRow;
 const materialize = (spec: FileSpec): string => {
  if ("content" in spec) return spec.content;
  let text = readFileSync(join(DIR, spec.from), "utf8");
  for (const [a, b] of spec.replace ?? []) text = text.replace(a, b);
  return text;
 };
 // Native delivery is a runtime test seam, not a capability offered by either shipped host.
 const corpus = rows<Row>("flows.jsonl").filter((r) => hosts(r).includes("claude-code") && r.nativeToolChoice !== "named");
 test("corpus is not empty", () => expect(corpus.length).toBeGreaterThan(0));
 const unsupported = (r: Row) => r.steps.some(s => s.signal.event === "async-result" || s.signal.phase === "running" || s.signal.job !== undefined);
 test.skip.each(corpus.filter(unsupported).map(r => [r.id, r] as const))("%s (unsupported: Claude Code background completion intake)", () => {});
 test.each(corpus.filter(r => !unsupported(r)).map((r) => [r.id, r] as const))("%s", async (id, r) => {
  const home = temp("flow-home");
  const root = temp("flow-root");
  for (const [rel, spec] of Object.entries(r.files)) {
   mkdirSync(dirname(join(home, rel)), { recursive: true });
   writeFileSync(join(home, rel), materialize(spec));
  }
  if (r.config) writeFileSync(join(home, "config.json"), JSON.stringify(r.config));
  if (r.paused) {
   mkdirSync(join(home, "claude-code"), { recursive: true });
   writeFileSync(join(home, "claude-code", "paused"), "");
  }
  const actorKeys = Object.keys(r.actors ?? { main: {} });
  const sessionByActor = new Map<string, string>(actorKeys.map((a) => [a, `flow-${id}`]));
  const inFlightByActor = new Map<string, Set<string>>(actorKeys.map((a) => [a, new Set()]));
  const prefixesByActor = new Map<string, Map<string, { before: Entry[]; after: Entry[] }>>(actorKeys.map((a) => [a, new Map([["root", { before: [], after: [] }]])]));
  let generation = 0;
  let selected = "root";
  let live!: HookProjection;
  const previousPause = process.env.REFLEX_PAUSED;
  delete process.env.REFLEX_PAUSED;
  const agentIdOf = (actorName: string) => {
   const a = r.actors?.[actorName];
   return a?.sub ? (a.id ?? actorName) : undefined;
  };
  const writerKeyOf = (actorName: string) => {
   const s = sessionByActor.get(actorName)!;
   const aid = agentIdOf(actorName);
   return aid ? `${s}:${aid}` : s;
  };
  const hook = async (actorName: string, event: string, extra: Record<string, unknown>, readOnly = false) => {
   const aid = agentIdOf(actorName);
   return await runHook(event, JSON.stringify({ session_id: sessionByActor.get(actorName)!, cwd: root, hook_event_name: event, ...(aid ? { agent_id: aid } : {}), ...extra }), { home, git: noGit, now: () => 1_800_000_000_000,
    runId: r.runIds ? () => {
     const id = r.runIds![generation++];
     if (!id) throw new Error(`Missing runIds[${generation - 1}] for ${r.id}`);
     return id;
    } : () => `generation-${++generation}`,
    readOnly, observe: (p) => { live = p; } });
  };
  try {
  // Calls admitted and not yet resulted: when a result leaves none, the batch is over and Claude Code fires
  // PostToolBatch, which is where this host delivers the step (SPEC §14); its text belongs to that result.
  for (const [i, step] of r.steps.entries()) {
   const actorName = step.signal.actor ?? actorKeys[0]!;
   const inFlight = inFlightByActor.get(actorName)!;
   const prefixes = prefixesByActor.get(actorName)!;
   const writerKey = writerKeyOf(actorName);
   const beforeJournal = readJournal(journalPath(home, writerKey));
   const { event, fields = {}, call, isError } = step.signal;
   const before = logRows(home).length;
   const persistedBefore = beforeJournal.length;
   const got: Record<string, unknown> = {};
   let text: string | undefined;
   for (const [name, content] of Object.entries(step.signal.edit ?? {})) {
    const path = join(home, name);
    if (content === null) rmSync(path);
    else writeFileSync(path, content);
   }
   if (event === "branch" || event === "fork") {
    const target = event === "branch" ? step.signal.before! : step.signal.after!;
    const prefix = prefixes.get(target)!;
    const entries = event === "branch" ? prefix.before : prefix.after;
    if (event === "fork") sessionByActor.set(actorName, `flow-${id}-fork-${i}`);
    const path = journalPath(home, writerKeyOf(actorName));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    selected = `${event}:${target}`;
    inFlight.clear();
    await hook(actorName, "SessionStart", {});
   } else if (event === "compact") await hook(actorName, "SessionStart", {});
   else if (event === "pause" || event === "resume") {
    if (event === "pause") { mkdirSync(dirname(pausedFlag(home)), { recursive: true }); writeFileSync(pausedFlag(home), ""); }
    else rmSync(pausedFlag(home), { force: true });
    await hook(actorName, "SessionStart", {}, true);
   } else if (event === "restore" || event === "reload") await hook(actorName, "SessionStart", {});
   else if (event === "prompt") {
    const o = await hook(actorName, "UserPromptSubmit", { prompt: fields.text ?? "" });
    if (o?.decision === "block") {
     const reason = String(o.reason ?? "");
     got.block = attribution(reason);
     got.reason = reason.split("\n— reflex")[0]!;
    } else {
     got.block = null;
     got.reason = null;
     text = String(ctx(o).additionalContext ?? "");
    }
    inFlight.clear();
   } // a prompt abandons result-less calls
   else if (event === "tool") {
    const o = ctx(await hook(actorName, "PreToolUse", { tool_name: CC_TOOL[fields.tool!] ?? fields.tool, tool_input: toolInput(fields), ...(call ? { tool_use_id: call } : {}) }));
    const reason = o.permissionDecision === "deny" ? String(o.permissionDecisionReason) : undefined;
    got.block = attribution(reason);
    got.reason = reason === undefined ? null : reason.split("\n— reflex")[0]!;
    if (!got.block) text = String(o.additionalContext ?? "");
    if (!got.block && call) inFlight.add(call);
   } else if (event === "result") {
    const tool = CC_TOOL[fields.tool!] ?? fields.tool ?? "Bash";
    const base = { tool_name: tool, tool_input: {}, ...(call ? { tool_use_id: call } : {}) };
    text = String(ctx(isError ? await hook(actorName, "PostToolUseFailure", { ...base, error: fields.text ?? "" }) : await hook(actorName, "PostToolUse", { ...base, tool_response: tool === "Bash" ? { stdout: fields.text ?? "", stderr: "" } : { output: fields.text ?? "" } })).additionalContext ?? "");
    if (call) inFlight.delete(call);
    if (inFlight.size === 0) text = [text, String(ctx(await hook(actorName, "PostToolBatch", { tool_calls: [] })).additionalContext ?? "")].filter(Boolean).join("\n\n");
   } else if (event === "turn") { await hook(actorName, "PostToolBatch", { tool_calls: [] }); inFlight.clear(); } // OMP turn_start: the response's calls all resolved
   else if (event === "stop") {
    const o = await hook(actorName, "Stop", { stop_hook_active: false, last_assistant_message: "" });
    got.stop = o?.decision === "block" ? attribution(String(o.reason)) : null;
    text = String(ctx(o).additionalContext ?? "");
   }
   if (text !== undefined) {
    got.context = text || null;
    got.text = [...text.matchAll(/Flow \S+, step "([^"]+)"/g)].map((m) => m[1]!).sort();
    got.bodies = Object.fromEntries([...text.matchAll(/Flow \S+, step "([^"]+)": ([^\n]*)/g)].map((m) => [m[1]!, m[2]!]));
   }
   const emitted = logRows(home).slice(before).filter((x): x is Extract<LogRow, { kind: "flow" }> => x.kind === "flow");
   got.divergence = emitted.filter(x => x.event === "divergence").map(x => `${x.step ?? "-"}|${x.reason ?? "-"}|${x.call ?? "-"}`);
   got.facts = emitted.filter(x => x.event === "facts").map(x => x.facts ?? {});
   got.reject = emitted.filter(x => x.event === "reject").map(x => x.reason ?? "");
   const currentJournal = journalPath(home, writerKeyOf(actorName));
   const persisted = readJournal(currentJournal);
   const snapshot = [...persisted].reverse().find((entry) => {
    const data = entry.data;
    return entry.customType === FLOW_TYPE && (!r.root || (data !== null && typeof data === "object" && "key" in data && data.key === r.root));
   })?.data as FlowSnapshot | undefined;
   got.disposition = snapshot?.stack?.disposition;
   got.stack = snapshot?.stack?.frames.map((frame) => frame.key);
   got.yieldOwner = snapshot?.stack?.yieldOwner ?? null;
   got.forceStage = snapshot?.stack?.force?.stage;
   got.forceAttempts = snapshot?.stack?.force?.attempts;
   got.nativeRequests = [];
   got.flowstuck = persisted.slice(persistedBefore).filter((entry) => entry.customType === FLOW_STUCK_TYPE).map((entry) => entry.data as Record<string, unknown>);
   if (snapshot?.stack) expect(snapshot.stack.frames[0]).toEqual({ key: snapshot.key, run: snapshot.run });
   // Latest persisted snapshot per root; a Director snapshot holds pending jobs on whichever frame admitted them.
   const latest = new Map<string, FlowSnapshot>();
   for (const entry of persisted) if (entry.customType === FLOW_TYPE) latest.set((entry.data as FlowSnapshot).key, entry.data as FlowSnapshot);
   got.pending = [...latest.values()].flatMap(s => (s.stack?.frames.map(frame => frame.run) ?? [s.run]).flatMap(run => (run.pendingJobs ?? []).map(p => p.job))).sort();
   if (r.replay) {
    const { flows: loadedFlows, ...durable } = live;
    got.state = readable(home, durable, loadedFlows);
    const journal = existsSync(currentJournal) ? readFileSync(currentJournal, "utf8") : "";
    const logCount = logRows(home).length;
    await hook(actorName, "SessionStart", {}, true);
    const { flows: _loaded, ...rebuilt } = live;
    expect({ row: id, step: i, actor: actorName, prefix: selected, state: durable }).toEqual({ row: id, step: i, actor: actorName, prefix: selected, state: rebuilt });
    expect(existsSync(currentJournal) ? readFileSync(currentJournal, "utf8") : "").toBe(journal);
    expect(logRows(home).length).toBe(logCount);
   }
   assertStep(r, i, got);
   if (step.label) prefixes.set(step.label, { before: structuredClone(beforeJournal), after: structuredClone(readJournal(currentJournal)) });
  }
  } finally { if (previousPause === undefined) delete process.env.REFLEX_PAUSED; else process.env.REFLEX_PAUSED = previousPause; }
 }, 30_000);
});

describe("claude-code conformance: work correlation", () => {
 // SPEC §9 work correlation through the hook runtime: every writer event is its own hook process,
 // so a binding survives from prompt to tool to result only through the session journal.
 type Event = { prompt?: string; pad?: number; padAfter?: number; tool?: string; result?: string; switch?: true; bind?: [string, string | null] | null };
 type Row = { id: string; kind: "bind" | "config" | "row"; pattern?: string; events?: Event[] };
 const corpus = rows<Row>("work.jsonl").filter((r) => r.kind === "bind");
 test("corpus is not empty", () => expect(corpus.length).toBeGreaterThan(0));
 test.each(corpus.map((r) => [r.id, r] as const))("%s", async (id, r) => {
  const home = temp("work-home");
  const root = temp("work-root");
  if (r.pattern !== undefined) writeFileSync(join(home, "config.json"), JSON.stringify({ workPattern: r.pattern }));
  let session = 1;
  let call = 0;
  for (const [i, event] of r.events!.entries()) {
   if (event.switch) { session++; continue; } // a new Claude Code session id: a new writer
   const writer = `work-${id}-${session}`;
   const hook = async (name: string, extra: Record<string, unknown>) => await runHook(name, JSON.stringify({ session_id: writer, cwd: root, hook_event_name: name, ...extra }), { home, git: noGit });
   const before = logRows(home).length;
   let kind: "prompt" | "tool" | "result";
   if (event.prompt !== undefined) {
    kind = "prompt";
    await hook("UserPromptSubmit", { prompt: ".".repeat(event.pad ?? 0) + event.prompt + ".".repeat(event.padAfter ?? 0) });
   } else if (event.tool !== undefined) {
    kind = "tool";
    await hook("PreToolUse", { tool_name: CC_TOOL[event.tool] ?? event.tool, tool_input: { command: "true" }, tool_use_id: `c${++call}` });
   } else {
    kind = "result";
    await hook("PostToolUse", { tool_name: CC_TOOL[event.result!] ?? event.result, tool_input: { command: "true" }, tool_use_id: `c${call}`, tool_response: { stdout: "", stderr: "" } });
   }
   const written = logRows(home).slice(before).filter((x) => x.kind === kind && (x as { session?: string }).session === writer);
   expect({ event: i, rows: written.length }).toEqual({ event: i, rows: 1 });
   const stamped = written[0] as { thread?: string; task?: string };
   const got = stamped.thread === undefined ? null : [stamped.thread, stamped.task ?? null];
   expect({ event: i, bind: got }).toEqual({ event: i, bind: event.bind === null || event.bind === undefined ? null : [event.bind[0], event.bind[1] ?? null] });
   expect(() => checkRow(written[0]!)).not.toThrow();
  }
 }, 30_000);
});

test("claude-code conformance: prediction", async () => {
 expect(await runPredictionCases()).toBe(rows("prediction.jsonl").length);
 expect(runPredictionParseCases()).toBe(rows("prediction-parse.jsonl").length);
 expect(runForecastCases()).toBe(rows("forecast.jsonl").length);
});
